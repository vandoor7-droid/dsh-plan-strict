import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DISABLE_ENV,
  NOTICE_SOURCE_KIND,
  NOTICE_SUMMARY,
  NOTICE_TEXT,
  createNotice,
  isApproval,
  isNestedExitCall,
  mergeDecision,
  noticeDisabled,
} from '../lib/approval-notice.js'

const nestedApproved = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
const approvedResult = { isError: false, value: { approved: true }, content: [{ type: 'text', text: 'x' }] }

test('isNestedExitCall: exit_plan_mode in both presets', () => {
  // PTC 下是嵌套子调用（有 parent）；standard 预设下是模型直调（无 parent）。
  // v0.1.4 起两种都算真实批准——v0.1.3 只认前者，standard 下通知完全不工作。
  assert.equal(isNestedExitCall({ name: 'exit_plan_mode', parent: Symbol('outer') }), true, 'PTC nested call')
  assert.equal(isNestedExitCall({ name: 'exit_plan_mode' }), true, 'standard direct call')
  assert.equal(isNestedExitCall({ name: 'read', parent: Symbol('outer') }), false, 'other nested tool')
  assert.equal(isNestedExitCall({ name: 'read' }), false, 'other direct tool')
  assert.equal(isNestedExitCall(null), false)
  assert.equal(isNestedExitCall('exit_plan_mode'), false)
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
  assert.deepEqual(message.source, {
    kind: NOTICE_SOURCE_KIND,
    form: 'notice',
    summary: NOTICE_SUMMARY,
  })
  assert.equal(message.source.kind, 'plugin:plan-strict', '扁平 plugin:<name>，非 kind=plugin')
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

// ---------------------------------------------------------------- notice wording

test('NOTICE_TEXT: 0.1.9 文案（已批准 + 执行刚呈现的计划）', () => {
  assert.equal(
    NOTICE_TEXT,
    'Plan approved: exit_plan_mode returned approved=true and plan mode has exited. '
      + 'Execute the plan you just presented.',
  )
  assert.ok(NOTICE_TEXT.endsWith('Execute the plan you just presented.'), '以执行计划结尾')
  // 0.1.9 明确移除的两条禁令，防止回退时被重新带回
  assert.ok(!NOTICE_TEXT.includes('Do not submit the plan again'), '不再禁止重复提交计划')
  assert.ok(!NOTICE_TEXT.includes('do not ask for approval again'), '不再禁止再次请求批准')
  assert.ok(!NOTICE_TEXT.includes('Execute step 1'), '不再是 step 1 措辞')
})

// ---------------------------------------------------------------- summary clamp

test('boundSummary clamp: 与宿主 boundContextSummary 同算法', async () => {
  const { boundSummary } = await import('../lib/approval-notice.js')
  // 宿主 dsh-llm/src/message.ts:129-133：length <= 120 原样；否则前 119 字 + 省略号
  assert.equal(boundSummary('x'.repeat(120)), 'x'.repeat(120), '刚好 120 原样返回')
  const long = boundSummary('y'.repeat(121))
  assert.equal(long.length, 120, '截断后仍是 120')
  assert.equal(long.slice(0, 119), 'y'.repeat(119))
  assert.equal(long.slice(-1), '…', '末位是省略号')
  assert.equal(boundSummary(''), '', '空串原样')
})

test('createNotice: summary 在宿主上限内，不会被截断', async () => {
  const { createNotice, NOTICE_SUMMARY } = await import('../lib/approval-notice.js')
  const notice = createNotice()
  assert.ok(notice.source.summary.length <= 120, '实际 summary 未超上限')
  assert.equal(notice.source.summary, NOTICE_SUMMARY, '与声明的常量一致')
})
