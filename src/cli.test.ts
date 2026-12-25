import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {gzipSync} from 'node:zlib'

import {minifySync} from 'rolldown/utils'

import {readReport} from './report.ts'

const cli = fileURLToPath(new URL('../bin/bundle-stats.ts', import.meta.url))

test('measure skips treemaps via the CLI flag or a saved config and preserves v2 compatibility', () => {
  const root = mkdtempSync(join(tmpdir(), 'bundle-stats-cli-'))
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [cli, ...args], {cwd: root, stdio: 'pipe'})

  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({name: 'fixture', version: '1.0.0', exports: './index.mjs'}),
    )
    const source = 'console.log("æøå")'
    writeFileSync(join(root, 'index.mjs'), source)
    const packages = [{root: '.', importTime: false}]
    const config = join(root, 'bundle-stats.config.mjs')
    writeFileSync(config, `export default ${JSON.stringify({packages})}`)
    run('measure', '--no-treemaps', '--output', 'current.json')

    const current = readReport(join(root, 'current.json'))
    const {bundle} = current.packages[0].scenarios[0]
    assert.ok(bundle)
    const minified = minifySync('bundle.mjs', source, {module: true}).code
    assert.equal(bundle.minifiedBytes, Buffer.byteLength(minified))
    assert.equal(bundle.gzipBytes, gzipSync(minified).length)
    assert.equal(bundle.treemapPath, null)
    assert.equal(existsSync(join(root, '.bundle-stats')), false)

    writeFileSync(config, `export default ${JSON.stringify({packages, treemaps: false})}`)
    run('resolve-config', '--output', 'resolved.json')
    run('measure', '--resolved-config', 'resolved.json', '--output', 'saved.json')
    const saved = readReport(join(root, 'saved.json'))
    assert.deepEqual(saved.packages[0].scenarios[0].bundle, bundle)
    assert.equal(existsSync(join(root, '.bundle-stats')), false)

    delete bundle.minifiedBytes
    writeFileSync(join(root, 'old.json'), JSON.stringify(current))
    run('compare', '--baseline', 'old.json', '--current', 'current.json')
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
})
