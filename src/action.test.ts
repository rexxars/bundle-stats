import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const workspaceScript = fileURLToPath(new URL('../action/workspace.sh', import.meta.url))

test('checks out exact revisions after builds rewrite tracked files', () => {
  const root = mkdtempSync(join(tmpdir(), 'bundle-stats-checkout-'))
  const git = (...args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8'})
  const checkout = (ref: string) =>
    execFileSync('bash', ['-c', 'source "$1"; checkout_ref "$2"', 'bash', workspaceScript, ref], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    })

  try {
    git('init', '--quiet')
    git('config', 'user.name', 'Bundle Stats Test')
    git('config', 'user.email', 'bundle-stats@example.com')
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n.bundle-stats/\n')
    const baselineManifest = JSON.stringify({
      name: 'fixture',
      version: '1.0.0',
      sideEffects: ['./dist/setup.js'],
    })
    const currentManifest = JSON.stringify({
      name: 'fixture',
      version: '1.0.1',
      sideEffects: ['./dist/setup.js'],
    })
    writeFileSync(join(root, 'package.json'), baselineManifest)
    writeFileSync(join(root, 'tracked.js'), 'export const value = 1\n')
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline fixture')
    const baseline = git('rev-parse', 'HEAD').trim()
    writeFileSync(join(root, 'package.json'), currentManifest)
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'current fixture')
    const current = git('rev-parse', 'HEAD').trim()

    mkdirSync(join(root, 'node_modules'))
    writeFileSync(join(root, 'node_modules/dependency.js'), 'installed dependency')
    mkdirSync(join(root, '.bundle-stats'))
    writeFileSync(join(root, '.bundle-stats/report.html'), 'generated report')
    writeFileSync(join(root, 'untracked.txt'), 'untracked input')

    for (const [ref, manifest] of [
      [baseline, baselineManifest],
      [current, currentManifest],
    ]) {
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({name: 'fixture', sideEffects: false}),
      )
      writeFileSync(join(root, 'tracked.js'), 'generated build output\n')
      checkout(ref)
      assert.equal(git('rev-parse', 'HEAD').trim(), ref)
      assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), manifest)
      assert.equal(readFileSync(join(root, 'tracked.js'), 'utf8'), 'export const value = 1\n')
      assert.equal(
        readFileSync(join(root, 'node_modules/dependency.js'), 'utf8'),
        'installed dependency',
      )
      assert.equal(
        readFileSync(join(root, '.bundle-stats/report.html'), 'utf8'),
        'generated report',
      )
      assert.equal(readFileSync(join(root, 'untracked.txt'), 'utf8'), 'untracked input')
    }
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
})
