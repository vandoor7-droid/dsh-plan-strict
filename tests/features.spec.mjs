import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_FEATURES, readFeatures, writeFeatures } from '../lib/detect.js'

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

test('readFeatures: no state file -> both defaults on', () => {
  withHome(() => {
    assert.deepEqual(readFeatures(), DEFAULT_FEATURES)
  })
})

test('readFeatures: legacy state without features -> defaults on', () => {
  withHome((home) => {
    writeState(home, { strict: true, updatedAt: '2026-12-04T00:00:00Z' })
    assert.deepEqual(readFeatures(), { approvalNotice: true, planStatus: true })
  })
})

test('readFeatures: explicit false survives, missing key falls back to default', () => {
  withHome((home) => {
    writeState(home, { strict: false, features: { approvalNotice: false } })
    assert.deepEqual(readFeatures(), { approvalNotice: false, planStatus: true })
  })
})

test('writeFeatures: patches one key and preserves strict/updatedAt', () => {
  withHome((home) => {
    writeState(home, { strict: true, updatedAt: '2026-12-04T00:00:00Z' })
    const next = writeFeatures({ planStatus: false })
    assert.deepEqual(next, { approvalNotice: true, planStatus: false })
    const state = readState(home)
    assert.equal(state.strict, true, 'strict untouched')
    assert.equal(state.updatedAt, '2026-12-04T00:00:00Z', 'updatedAt untouched')
    assert.ok(typeof state.featuresUpdatedAt === 'string')
  })
})

test('writeFeatures: two calls accumulate independently', () => {
  withHome((home) => {
    writeFeatures({ approvalNotice: false })
    const next = writeFeatures({ planStatus: false })
    assert.deepEqual(next, { approvalNotice: false, planStatus: false })
    assert.deepEqual(readFeatures(), { approvalNotice: false, planStatus: false })
  })
})

test('writeFeatures: non-boolean values are ignored rather than coerced', () => {
  withHome((home) => {
    writeFeatures({ approvalNotice: 'false', planStatus: 0 })
    assert.deepEqual(readFeatures(), { approvalNotice: true, planStatus: true })
  })
})

test('readFeatures: tolerates a UTF-8 BOM written by external editors', () => {
  withHome((home) => {
    const dir = path.join(home, 'dsh-plan-strict')
    fs.mkdirSync(dir, { recursive: true })
    const body = JSON.stringify({ strict: true, features: { approvalNotice: false, planStatus: true } })
    fs.writeFileSync(path.join(dir, 'state.json'), '\uFEFF' + body, 'utf8')
    assert.deepEqual(readFeatures(), { approvalNotice: false, planStatus: true })
  })
})
