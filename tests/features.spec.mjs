import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_FEATURES, readFeatures, writeFeatures, writeExpectedStrict } from '../lib/detect.js'

/** 每次用独立 DSH_HOME，避免碰到真实 state.json。 */
function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-strict-feat-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return fn(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
}

function writeState(home, state) {
  const dir = path.join(home, 'dsh-plan-strict')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state), 'utf8')
}

function readState(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'dsh-plan-strict', 'state.json'), 'utf8'))
}

const ALL_ON = { approvalNotice: true, planGuard: true, planReminder: true }

test('readFeatures: no state file -> three defaults on', () => {
  assert.deepEqual(DEFAULT_FEATURES, ALL_ON)
  withHome(() => {
    assert.deepEqual(readFeatures(), ALL_ON)
  })
})

test('readFeatures: legacy state without features -> defaults on', () => {
  withHome((home) => {
    writeState(home, { strict: true, updatedAt: '2026-12-04T00:00:00Z' })
    assert.deepEqual(readFeatures(), ALL_ON)
  })
})

test('readFeatures: explicit false survives, missing key falls back to default', () => {
  withHome((home) => {
    writeState(home, { strict: false, features: { approvalNotice: false } })
    assert.deepEqual(readFeatures(), { approvalNotice: false, planGuard: true, planReminder: true })
  })
})

test('readFeatures: planReminder explicit false survives, other missing keys fall back', () => {
  withHome((home) => {
    writeState(home, { strict: true, features: { planReminder: false } })
    assert.deepEqual(readFeatures(), { approvalNotice: true, planGuard: true, planReminder: false })
  })
})

test('writeFeatures: patches one key and preserves strict/updatedAt', () => {
  withHome((home) => {
    writeState(home, { strict: true, updatedAt: '2026-12-04T00:00:00Z' })
    const next = writeFeatures({ planGuard: false })
    assert.deepEqual(next, { approvalNotice: true, planGuard: false, planReminder: true })
    const state = readState(home)
    assert.equal(state.strict, true, 'strict untouched')
    assert.equal(state.updatedAt, '2026-12-04T00:00:00Z', 'updatedAt untouched')
    assert.ok(typeof state.featuresUpdatedAt === 'string')
  })
})

test('writeFeatures: two calls accumulate independently', () => {
  withHome((home) => {
    writeFeatures({ approvalNotice: false })
    const next = writeFeatures({ planGuard: false })
    assert.deepEqual(next, { approvalNotice: false, planGuard: false, planReminder: true })
    assert.deepEqual(readFeatures(), { approvalNotice: false, planGuard: false, planReminder: true })
  })
})

test('writeFeatures: planReminder can be toggled off and back on without touching siblings', () => {
  withHome((home) => {
    writeState(home, { strict: true, features: { approvalNotice: false, planGuard: true, planReminder: true } })
    const off = writeFeatures({ planReminder: false })
    assert.deepEqual(off, { approvalNotice: false, planGuard: true, planReminder: false })
    assert.equal(readState(home).strict, true)
    const on = writeFeatures({ planReminder: true })
    assert.deepEqual(on, { approvalNotice: false, planGuard: true, planReminder: true })
  })
})

test('writeFeatures: non-boolean values are ignored rather than coerced', () => {
  withHome((home) => {
    writeFeatures({ approvalNotice: 'false', planGuard: 0, planReminder: 'yes' })
    assert.deepEqual(readFeatures(), ALL_ON)
  })
})

test('readFeatures: tolerates a UTF-8 BOM written by external editors', () => {
  withHome((home) => {
    const dir = path.join(home, 'dsh-plan-strict')
    fs.mkdirSync(dir, { recursive: true })
    const body = JSON.stringify({ strict: true, features: { approvalNotice: false, planGuard: true, planReminder: false } })
    fs.writeFileSync(path.join(dir, 'state.json'), '\uFEFF' + body, 'utf8')
    assert.deepEqual(readFeatures(), { approvalNotice: false, planGuard: true, planReminder: false })
  })
})
test('writeExpectedStrict: CLI and RPC strict/soft toggles preserve independent features and metadata', () => {
  withHome(home => {
    const features = { approvalNotice: false, planGuard: true, planReminder: false };
    writeState(home, { strict: false, features, featuresUpdatedAt: 'sentinel', extra: 1 });
    for (const expected of [true, false]) {
      writeExpectedStrict(expected);
      const state = readState(home);
      assert.equal(state.strict, expected);
      assert.deepEqual(state.features, features);
      assert.equal(state.featuresUpdatedAt, 'sentinel');
      assert.equal(state.extra, 1);
      assert.ok(typeof state.updatedAt === 'string');
    }
  });
});