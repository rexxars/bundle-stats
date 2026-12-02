import {execFileSync} from 'node:child_process'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import type {ImportResult} from '../types.ts'

// Packages such as is-wsl and is-inside-container probe these paths during
// import. Grant only the marker paths, not their parent directories. Even a
// missing marker needs permission: existsSync() otherwise throws before stat.
const PLATFORM_DETECTION_PATHS = [
  '/proc/version',
  '/proc/sys/fs/binfmt_misc/WSLInterop',
  '/run/WSL',
  '/run/.containerenv',
  '/.dockerenv',
  '/proc/self/cgroup',
]

/**
 * Walk up from `startDir` collecting directories the child process needs to read.
 *
 * For standalone projects this finds the package dir + its node_modules.
 * For monorepos, node_modules often contains symlinks to sibling packages
 * whose real paths live outside node_modules (e.g. packages/@sanity/util).
 * When we detect a workspace root we allow the entire root so that resolved
 * symlink targets are readable too.
 */
function findReadablePaths(startDir: string): string[] {
  const paths: string[] = [startDir + path.sep]
  let dir = path.resolve(startDir)
  while (dir !== path.dirname(dir)) {
    // Always allow node_modules at every ancestor level, even if it doesn't
    // exist yet. Node's module resolver tries to stat node_modules in every
    // parent directory, and the --permission sandbox blocks the check even
    // for non-existent directories. Allowing them is harmless.
    paths.push(path.join(dir, 'node_modules') + path.sep)
    if (isWorkspaceRoot(dir)) {
      // Allow the entire workspace root — this covers symlinked sibling
      // packages that live outside node_modules (e.g. packages/*).
      paths.push(dir + path.sep)
      break
    }
    dir = path.dirname(dir)
  }
  return paths
}

/** Check if a directory is a workspace/monorepo root. */
function isWorkspaceRoot(dir: string): boolean {
  // pnpm
  if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return true
  // npm / yarn — check for "workspaces" in package.json
  const pkgPath = path.join(dir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
      if (pkg.workspaces) return true
    } catch {
      // ignore parse errors
    }
  }
  return false
}

interface BenchmarkOptions {
  /** Number of runs per export */
  runs: number
  /** Delay between runs in ms */
  delayMs: number
  /** Number of outliers to trim from each end */
  trimCount: number
  /** Working directory for the child process (should be the package dir) */
  cwd: string
  /**
   * When true, allow unrestricted filesystem reads in the child process.
   * Used for bin entry benchmarks where the import specifier is an absolute
   * file path — Node's ESM resolver checks for workspace configs, package.json
   * files, and node_modules in ancestor directories that are hard to enumerate.
   * The sandbox still restricts writes to tmpdir.
   */
  unrestrictedReads: boolean
  /**
   * When true, allow the sandboxed child process to spawn child processes.
   * Only used for bin entries when explicitly opted in via --allow-bin-child-process.
   * This weakens the sandbox — spawned children do NOT inherit --permission
   * restrictions — so it should only be used in trusted contexts.
   */
  allowChildProcess: boolean
}

const DEFAULT_OPTIONS: BenchmarkOptions = {
  runs: 10,
  delayMs: 200,
  trimCount: 2,
  cwd: process.cwd(),
  unrestrictedReads: false,
  allowChildProcess: false,
}

export async function measureImportTime(
  specifier: string,
  options?: Partial<BenchmarkOptions>,
): Promise<ImportResult> {
  const opts = {...DEFAULT_OPTIONS, ...options}
  const times: number[] = []
  let lastError: string | null = null

  for (let i = 0; i < opts.runs; i++) {
    if (i > 0) {
      await sleep(opts.delayMs)
    }
    const result = runSingleImport(
      specifier,
      opts.cwd,
      opts.unrestrictedReads,
      opts.allowChildProcess,
    )
    if (typeof result === 'number') {
      times.push(result)
    } else {
      lastError = result.error
      // Bail early on permission denials — retrying won't help
      if (lastError.includes('ERR_ACCESS_DENIED')) {
        return {medianMs: 0, runs: [], failed: true, error: lastError}
      }
    }
  }

  if (times.length === 0) {
    return {medianMs: 0, runs: [], failed: true, error: lastError}
  }

  // Sort and trim outliers
  const sorted = [...times].sort((a, b) => a - b)
  const trimmed =
    sorted.length > opts.trimCount * 2
      ? sorted.slice(opts.trimCount, sorted.length - opts.trimCount)
      : sorted

  const medianMs = median(trimmed)

  return {medianMs, runs: trimmed, failed: false, error: null}
}

function runSingleImport(
  specifier: string,
  cwd: string,
  unrestrictedReads: boolean,
  allowChildProcess: boolean,
): number | {error: string} {
  // Write timing to a temp file instead of stdout so that bin entries
  // that produce stdout output on import don't corrupt the measurement.
  const timingFile = path.join(mkdtempSync(path.join(tmpdir(), 'bs-')), 'timing')

  const script = `
    import { writeFileSync } from 'node:fs';
    const s = performance.now();
    await import(${JSON.stringify(specifier)});
    writeFileSync(${JSON.stringify(timingFile)}, String(performance.now() - s));
  `
  // Resolve readable paths for --allow-fs-read scoping.
  // The child process needs to read:
  // 1. The package directory itself
  // 2. All node_modules/ directories found walking up from the package
  //    (covers both standalone and monorepo layouts)
  // Node v24 requires separate --allow-fs-read flags (comma-separated is deprecated).
  // Trailing slash grants recursive read access to directories.
  const absCwd = path.resolve(cwd)

  // For bin entries (unrestrictedReads), allow reading the entire filesystem.
  // Bin specifiers are absolute file paths, and Node's ESM resolver checks
  // workspace configs, package.json, and node_modules across all ancestor
  // directories — too many paths to enumerate individually.
  const readFlags = unrestrictedReads
    ? ['--allow-fs-read=*']
    : [
        ...findReadablePaths(absCwd).map((p) => `--allow-fs-read=${p}`),
        `--allow-fs-read=${tmpdir()}${path.sep}`,
        ...PLATFORM_DETECTION_PATHS.map((p) => `--allow-fs-read=${p}`),
      ]

  try {
    execFileSync(
      'node',
      [
        '--permission',
        ...readFlags,
        `--allow-fs-write=${tmpdir()}${path.sep}`,
        '--allow-addons',
        ...(allowChildProcess ? ['--allow-child-process'] : []),
        '--input-type=module',
        '-e',
        script,
      ],
      {
        cwd: absCwd,
        env: {...process.env, NODE_NO_WARNINGS: '1', NODE_OPTIONS: ''},
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    )
    return parseFloat(readFileSync(timingFile, 'utf-8').trim())
  } catch (err) {
    // stderr is captured via stdio: 'pipe' so it won't leak to the terminal.
    // Extract a short, meaningful error message from the child process stderr.
    const stderr =
      err && typeof err === 'object' && 'stderr' in err ? String(err.stderr).trim() : ''
    const message = summarizeError(stderr) || (err instanceof Error ? err.message : String(err))
    return {error: message}
  } finally {
    try {
      rmSync(path.dirname(timingFile), {recursive: true})
    } catch {}
  }
}

/**
 * Extract a short error summary from a (potentially long) stderr string.
 * Looks for common Node error patterns and returns just the message line.
 *
 * For permission errors (ERR_ACCESS_DENIED), Node prints the denied path
 * in a `resource: '/some/path'` property on the error object. We extract
 * that to produce a message like "FileSystemRead denied: /some/path".
 */
function summarizeError(stderr: string): string {
  if (!stderr) return ''

  // Permission denial — extract the resource path for a useful message
  const permMatch = stderr.match(/permission: '(\w+)'/)
  const resourceMatch = stderr.match(/resource: '([^']+)'/)
  if (permMatch && resourceMatch) {
    return `${permMatch[1]} denied: ${resourceMatch[1]}`
  }

  // Match "Error: <message>" or "TypeError: <message>" etc.
  const match = stderr.match(/^\w*Error:\s*(.+)$/m)
  if (match) return match[0]
  // Fallback: first non-empty line
  const first = stderr.split('\n').find((l) => l.trim())
  return first?.trim() ?? ''
}

function median(arr: number[]): number {
  const sorted = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
