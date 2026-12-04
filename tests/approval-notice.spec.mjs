import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DISABLE_ENV,
  NOTICE_TEXT,
  createNotice,
  isApproval,
  isNestedExitCall,
  mergeDecision,
  noticeDisabled,
} from '../lib/approval-notice.js'

const nestedApproved = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
const approvedResult = { isError: false, value: { approved: true }, content: [{ type: 'text', text: 'x' }] }

test('isNestedExitCall: only nested exit_plan_mode', () => {
  assert.equal(isNestedExitCall(nestedApproved), true)
  assert.equal(isNestedExitCall({ name: 'exit_plan_mode' }), false, 'native call has no parent')
  assert.equal(isNestedExitCall({ name: 'other', parent: Symbol('p') }), false)
  assert.equal(isNestedExitCall(null), false)
  assert.equal(isNestedExitCall(undefined), false)
})

test('isApproval: approved===true and not an error', () => {
  assert.equal(isApproval(approvedResult), true)
  assert.equal(isApproval({ isError: true, value: { approved: true } }), false, 'error wins')
  assert.equal(isApproval({ isError: false, value: { approved: false } }), false, 'keep planning')
  assert.equal(isApproval({ isError: false, value: {} }), false, 'no approved field')
  assert.equal(isApproval({ isError: false }), false, 'no value at all')
  assert.equal(isApproval({ isError: false, value: { approved: 'true' } }), false, 'string is not boolean')
  assert.equal(isApproval(null), false)
})

test('createNotice: user-sourced notice (rc.5-compatible)', () => {
  const message = createNotice()
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.deepEqual(message.content, [{ type: 'text', text: NOTICE_TEXT }])
  // rc.5 只接受宿主已声明的 source kind；'plugin' 属 alpha 线扩展。
  assert.deepEqual(message.source, { kind: 'user' })
})

test('createNotice: ids are unique per call', () => {
  assert.notEqual(createNotice().id, createNotice().id)
})

test('mergeDecision: preserves downstream kind and appends context', () => {
  const notice = createNotice()
  const merged = mergeDecision({ kind: 'accept' }, notice)
  assert.equal(merged.kind, 'accept')
  assert.deepEqual(merged.additionalContexts, [notice])
})

test('mergeDecision: keeps a downstream block decision', () => {
  const notice = createNotice()
  const block = { kind: 'block', feedback: [{ type: 'text', text: 'downstream block' }] }
  const merged = mergeDecision(block, notice)
  assert.equal(merged.kind, 'block')
  assert.deepEqual(merged.feedback, block.feedback)
  assert.deepEqual(merged.additionalContexts, [notice])
})

test('mergeDecision: carries context the tool body already deferred', () => {
  const prior = { id: 'prior', role: 'user', content: [], source: { kind: 'plugin', plugin: 'x' } }
  const notice = createNotice()
  const merged = mergeDecision({ kind: 'accept', additionalContexts: [prior] }, notice)
  assert.equal(merged.additionalContexts.length, 2)
  assert.equal(merged.additionalContexts[0], prior)
  assert.equal(merged.additionalContexts[1], notice)
})

test('mergeDecision: tolerates a non-object additionalContexts value', () => {
  const notice = createNotice()
  const merged = mergeDecision({ kind: 'accept', additionalContexts: 'not-an-array' }, notice)
  assert.deepEqual(merged.additionalContexts, [notice])
})

test('noticeDisabled: only the exact switch value disables it', () => {
  assert.equal(noticeDisabled({ [DISABLE_ENV]: '1' }), true)
  assert.equal(noticeDisabled({ [DISABLE_ENV]: '0' }), false)
  assert.equal(noticeDisabled({ [DISABLE_ENV]: 'true' }), false)
  assert.equal(noticeDisabled({}), false)
  assert.equal(noticeDisabled(null), false)
})
