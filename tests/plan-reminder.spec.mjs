// 计划模式动态提醒纯函数单测（0.1.11 新增）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PLAN_REMINDER_TEXT,
  PLAN_TIMED_FIRST_MS,
  PLAN_TIMED_INTERVAL_MS,
  REMINDER_SECTION_NAME,
  REMINDER_SOURCE_KIND,
  afterTimed,
  claimedUserMessages,
  createPlanReminder,
  initialTimedState,
  insertAfterUserMessages,
  isTimedDue,
  resetTimed,
  timedThresholdMs,
} from '../lib/plan-reminder.js'

test('constants: first 90s, subsequent every 180s, no max cap constant', () => {
  assert.equal(PLAN_TIMED_FIRST_MS, 90_000)
  assert.equal(PLAN_TIMED_INTERVAL_MS, 180_000)
})

test('reminder text: binds turn/step and states live state, approval conditions and prohibitions', () => {
  const text = PLAN_REMINDER_TEXT(12, 7)
  assert.match(text, /Plan mode is ACTIVE at turn 12, step 7/)
  assert.match(text, /live host state, not a static leftover/)
  assert.match(text, /later approval or mode switch supersedes it/)
  assert.match(text, /exit_plan_mode returns approved=true/)
  assert.match(text, /read-only exploration and planning/)
  assert.match(text, /Do not edit or write files/)
  assert.match(text, /change configuration/)
  assert.match(text, /mutating commands or formatters/)
  assert.match(text, /commit, or implement/)
  assert.match(text, /conversational agreement or the availability of tools is not approval/)
  assert.match(text, /stop and call exit_plan_mode with your plan instead/)
  assert.ok(text.length >= 300 && text.length <= 560, 'compact reminder, got ' + text.length)
})

test('reminder text: turn and step change the snapshot text', () => {
  assert.notEqual(PLAN_REMINDER_TEXT(1, 1), PLAN_REMINDER_TEXT(1, 2))
  assert.notEqual(PLAN_REMINDER_TEXT(1, 1), PLAN_REMINDER_TEXT(2, 1))
})

test('reminder message: user role, system-reminder wrapper, plugin:plan-strict snapshot source', () => {
  const m = createPlanReminder(3, 4)
  assert.equal(m.role, 'user')
  assert.equal(typeof m.id, 'string')
  const inner = PLAN_REMINDER_TEXT(3, 4)
  assert.equal(m.content[0].type, 'text')
  assert.equal(m.content[0].text, '<system-reminder>\n' + inner + '\n</system-reminder>')
  assert.equal(m.source.kind, REMINDER_SOURCE_KIND)
  assert.equal(m.source.kind, 'plugin:plan-strict')
  assert.equal(m.source.form, 'snapshot')
  assert.equal(m.source.sections.length, 1)
  assert.equal(m.source.sections[0].name, REMINDER_SECTION_NAME)
  assert.equal(m.source.sections[0].text, inner)
})

test('reminder message: fresh id and isolated arrays for every reminder', () => {
  const a = createPlanReminder(1, 1)
  const b = createPlanReminder(1, 1)
  assert.notEqual(a.id, b.id)
  assert.notEqual(a.content, b.content)
  assert.notEqual(a.source.sections, b.source.sections)
})

test('reminder message: weird turn/step never throw and are stringified', () => {
  assert.doesNotThrow(() => createPlanReminder(undefined, null))
  assert.doesNotThrow(() => createPlanReminder(Symbol('t') && 'x', {}))
  assert.match(PLAN_REMINDER_TEXT(NaN, undefined), /turn NaN, step undefined/)
})

test('claimedUserMessages: only source.kind === user', () => {
  const msg = (id, kind) => ({ id, role: 'user', source: kind === undefined ? undefined : { kind } })
  const claimed = [msg('mem', 'plugin:memory'), msg('u1', 'user'), msg('tc', 'time-context'), msg('rc', 'runtime-context'), msg('ps', 'plugin:plan-strict'), null, { id: 'plain' }, msg('u2', 'user')]
  assert.deepEqual(claimedUserMessages(claimed).map((m) => m.id), ['u1', 'u2'])
  assert.deepEqual(claimedUserMessages(undefined), [])
  assert.deepEqual(claimedUserMessages('x'), [])
})

test('insertAfterUserMessages: reminder follows the user message, before later reminders', () => {
  const memory = { id: 'memory', source: { kind: 'plugin:memory' } }
  const user = { id: 'user-1', source: { kind: 'user' } }
  const timeReminder = { id: 'time', source: { kind: 'time-context' } }
  const runtime = { id: 'runtime', source: { kind: 'runtime-context' } }
  let n = 0
  const messages = [memory, user, runtime, timeReminder]
  const out = insertAfterUserMessages(messages, claimedUserMessages([memory, user]), () => ({ id: 'rem-' + (++n) }))
  assert.deepEqual(out.map((m) => m.id), ['memory', 'user-1', 'rem-1', 'runtime', 'time'])
  assert.notEqual(out, messages, 'returns a new array')
  assert.deepEqual(messages.map((m) => m.id), ['memory', 'user-1', 'runtime', 'time'], 'input untouched')
})

test('insertAfterUserMessages: each claimed user message gets its own reminder', () => {
  const a = { id: 'a', source: { kind: 'user' } }
  const b = { id: 'b', source: { kind: 'user' } }
  const other = { id: 'x', source: { kind: 'time-context' } }
  const messages = [a, other, b]
  let n = 0
  const out = insertAfterUserMessages(messages, [a, b], () => ({ id: 'r' + (++n) }))
  assert.deepEqual(out.map((m) => m.id), ['a', 'r1', 'x', 'b', 'r2'])
})

test('insertAfterUserMessages: id matching works even when objects were cloned', () => {
  const msg = { id: 'user-uuid', source: { kind: 'user' } }
  const out = insertAfterUserMessages([{ id: 'mem' }, { ...msg }, { id: 'tail' }], [msg], () => ({ id: 'r' }))
  assert.deepEqual(out.map((m) => m.id), ['mem', 'user-uuid', 'r', 'tail'])
})

test('insertAfterUserMessages: non-matching claims or non-array messages change nothing', () => {
  const unrelated = { id: 'zzz', source: { kind: 'user' } }
  const messages = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(insertAfterUserMessages(messages, [unrelated], () => ({ id: 'r' })), messages)
  assert.deepEqual(insertAfterUserMessages(null, [unrelated], () => ({ id: 'r' })), [])
  assert.deepEqual(insertAfterUserMessages([], [unrelated], () => { throw new Error('must not be called') }), [])
})

test('timed state: initial state anchors at now with timedCount 0', () => {
  assert.deepEqual(initialTimedState(5, 1000), { turn: 5, lastAt: 1000, timedCount: 0 })
})

test('timed thresholds: 90s for the first timed reminder, 180s from the second onward', () => {
  assert.equal(timedThresholdMs(0), 90_000)
  assert.equal(timedThresholdMs(1), 180_000)
  assert.equal(timedThresholdMs(2), 180_000)
  assert.equal(timedThresholdMs(99), 180_000)
})

test('timed due: first reminder boundary is exact at 90_000ms', () => {
  const s = initialTimedState(1, 1_000_000)
  assert.equal(isTimedDue(s, 1_000_000 + 89_999), false)
  assert.equal(isTimedDue(s, 1_000_000 + 90_000), true)
  assert.equal(isTimedDue(null, 1), false)
})

test('afterTimed: advances lastAt and increments count; next boundary is 180_000ms', () => {
  const t0 = 1_000_000
  let s = initialTimedState(1, t0)
  const t1 = t0 + 90_000
  s = afterTimed(s, t1)
  assert.deepEqual(s, { turn: 1, lastAt: t1, timedCount: 1 })
  assert.equal(isTimedDue(s, t1 + 179_999), false)
  assert.equal(isTimedDue(s, t1 + 180_000), true)
})

test('timed reminders: unlimited count within a turn (third, fourth, fifth, tenth all allowed)', () => {
  let s = initialTimedState(9, 0)
  let now = 90_000
  const firedAt = []
  for (let i = 0; i < 10; i += 1) {
    // stay just below the threshold first
    assert.equal(isTimedDue(s, now - 1), false)
    assert.equal(isTimedDue(s, now), true, 'reminder #' + (i + 1) + ' should be due')
    s = afterTimed(s, now)
    firedAt.push(now)
    now += 180_000
  }
  assert.equal(s.timedCount, 10)
  assert.deepEqual(firedAt.slice(0, 5), [90_000, 270_000, 450_000, 630_000, 810_000], 't+90s then every 180s')
})

test('resetTimed: immediate reminder / new turn returns to the 90s first-timed stage', () => {
  let s = initialTimedState(1, 0)
  s = afterTimed(s, 90_000)
  s = afterTimed(s, 270_000)
  assert.equal(s.timedCount, 2)
  s = resetTimed(1, 500_000)
  assert.deepEqual(s, { turn: 1, lastAt: 500_000, timedCount: 0 })
  assert.equal(isTimedDue(s, 500_000 + 89_999), false)
  assert.equal(isTimedDue(s, 500_000 + 90_000), true)
  const nextTurn = initialTimedState(2, 600_000)
  assert.equal(isTimedDue(nextTurn, 600_000 + 180_000), true, 'new turn count 0 -> 90s threshold, 180s is past it')
})