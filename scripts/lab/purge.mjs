// Run in a dedicated child, with an empty home and a private copy of the host.
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PAIRS, targetFiles } from '../../lib/snapshots.js'
import { detectState } from '../../lib/strict-core.js'

const home = realpathSync(process.env.DSH_HOME)
const aiBase = realpathSync(process.env.PLAN_STRICT_AIBASE)
const directory = realpathSync(join(home, 'profiles', 'ps', 'node_modules', 'dsh-purge-community'))
assert.ok(home.endsWith(sep + 'home') && readFileSync(join(home, '..', '.plan-strict-lab'), 'utf8') === home)
assert.equal(aiBase, join(home, 'cli', 'node_modules', '@deepseek-ai'))
for (const file of targetFiles(aiBase)) assert.ok(realpathSync(file).startsWith(aiBase + sep))
assert.ok(directory.startsWith(home + sep))
const { ALL_PATCHES, applyPatches, findDshHome } = await import(pathToFileURL(join(directory, 'lib/core.js')))
assert.equal(realpathSync(findDshHome()), home)
const neutral = ALL_PATCHES.find(p => p.id === 63)
assert.equal(neutral.name, 'OFFICIAL_PLAN_MODE_NEUTRAL')
assert.deepEqual(neutral.replacements.map(p => ({ official: p.pattern, soft: p.replace })), PAIRS)
assert.deepEqual(neutral.file, ['base', 'preset-ptc', 'preset-standard', 'preset-cordis'])
const ids = process.argv.includes('--identity') ? [43, 63] : [63]
const reports = await applyPatches(aiBase, ids.map(id => ALL_PATCHES.find(p => p.id === id)), { surface: 'web' })
assert.equal(reports.length, ids.length)
for (const r of reports) {
  if (r.patch_id === 63) {
    const count = targetFiles(aiBase).length
    // Purge 1.9.3 still reports the retired cordis key as missing on 0.4.1-alpha.1.
    // Require every active, officially declared target to be applied, not a simulated success.
    assert.equal(r.missing, 4-count)
    assert.equal(r.applied + r.already, count, JSON.stringify(r))
  } else {
    assert.equal(r.missing, 0)
    assert.ok(r.applied + r.already >= 4, JSON.stringify(r))
  }
  assert.ok(['applied', 'already'].includes(r.status), JSON.stringify(r))
}
for (const f of targetFiles(aiBase)) {
  const { state, soft, official } = detectState(readFileSync(f, 'utf8'))
  assert.deepEqual({ state, soft, official }, { state: 'soft', soft: 3, official: 0 })
}
console.log(JSON.stringify(reports.map(({ patch_id, applied, already, status }) => ({ patch_id, applied, already, status }))))
