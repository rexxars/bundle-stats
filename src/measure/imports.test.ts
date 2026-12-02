import assert from 'node:assert/strict'
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {measureImportTime} from './imports.ts'

async function measureFixture(source: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-stats-import-')))
  try {
    const entry = join(root, 'index.mjs')
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({name: 'bundle-stats-import-fixture', type: 'module', exports: './index.mjs'}),
    )
    writeFileSync(entry, source)
    return await measureImportTime('bundle-stats-import-fixture', {
      cwd: root,
      runs: 1,
      delayMs: 0,
      trimCount: 0,
    })
  } finally {
    rmSync(root, {recursive: true})
  }
}

test('allows WSL and container detection during import', async () => {
  const result = await measureFixture(`
    import {existsSync} from 'node:fs'
    for (const marker of [
      '/proc/version',
      '/proc/sys/fs/binfmt_misc/WSLInterop',
      '/run/WSL',
      '/run/.containerenv',
      '/.dockerenv',
      '/proc/self/cgroup',
    ]) {
      existsSync(marker)
    }
  `)

  assert.equal(result.failed, false, result.error ?? undefined)
  assert.equal(result.error, null)
  assert.equal(result.runs.length, 1)
  assert.equal(Number.isFinite(result.medianMs), true)
})

test('keeps unrelated filesystem reads and child processes restricted', async () => {
  const result = await measureFixture(`
    import assert from 'node:assert/strict'
    import {spawnSync} from 'node:child_process'
    import {readFileSync} from 'node:fs'
    for (const file of ['/proc/bundle-stats-private', '/run/bundle-stats-private', '/etc/shadow']) {
      assert.throws(() => readFileSync(file), {code: 'ERR_ACCESS_DENIED'})
    }
    assert.throws(() => spawnSync(process.execPath, ['--version']), {code: 'ERR_ACCESS_DENIED'})
  `)

  assert.equal(result.failed, false, result.error ?? undefined)
})
