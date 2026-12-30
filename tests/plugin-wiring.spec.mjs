// 集成夹具：用最小假 ctx 驱动插件真实的安装器。
// v0.1.4 起通道 A 改成两段式：
//   tools/post-execute  仅登记候选；宿主提交真实退出事件后才可提示
//   agent/pre-step      保持宿主决定与取消语义，并在真实退出后 prepend 一次通知
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installApprovalInjection, installApprovalNotice, installPlanGuard, installPlanReminder, installHooks, PLAN_GUARD_TEXT } from '../lib/hooks.js'
import { NOTICE_TEXT, DISABLE_ENV } from '../lib/approval-notice.js'
import { PLAN_REMINDER_TEXT } from '../lib/plan-reminder.js'

/** 最小 ctx：记录监听器，模拟 cordis 的 on/inject/get/logger。 */
function fakeCtx({ planActive = false, hasProjections = true } = {}) {
  const listeners = new Map()
  const sections = []
  const logs = []
  const cleanups = []
  const projections = {
    snapshot: () => ({ asOfSeq: 0, values: { plan: { active: planActive, pending: false } } }),
  }
  const ctx = {
    logger: {
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m]),
      info: () => {},
    },
    on(event, handler, opts) {
      if (!listeners.has(event)) listeners.set(event, [])
      // cordis prepend:true unshift——数组顺序即瀑布从外到内的执行顺序。
      if (opts && opts.prepend) listeners.get(event).unshift({ handler, opts })
      else listeners.get(event).push({ handler, opts })
    },
    inject(names, fn) {
      const services = {}
      for (const n of names) {
        if (n === 'systemPrompt') {
          services.systemPrompt = {
            section: (spec) => sections.push(spec),
            getSectionOrder: (name) => (name === 'PLAN_POLICY' ? 500 : 0),
          }
        }
      }
      fn({ ...services, ...ctx })
    },
    get(name) {
      if (name === 'sessionProjections') return hasProjections ? projections : undefined
      return undefined
    },
    effect: (fn) => { const cleanup = fn(); cleanups.push(cleanup); return cleanup },
  }
  return { ctx, listeners, sections, logs, cleanups }
}

function mount(host, options = {}) {
  installApprovalNotice(host.ctx)
  installApprovalInjection(host.ctx)
  installPlanGuard(host.ctx)
  installPlanReminder(host.ctx, options.reminder)
  return host.ctx
}

/** 瀑布执行：数组顺序 = 外层到内层；最后一个 next 是调用方给的基线。 */
async function fireWaterfall(host, event, payload, base) {
  const entries = host.listeners.get(event) ?? []
  assert.ok(entries.length > 0, `no listener for ${event}`)
  let next = typeof base === 'function' ? base : async () => base
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const handler = entries[i].handler
    const downstream = next
    next = async () => handler(payload, downstream)
  }
  return next()
}

/** 兼容旧签名：单监听事件（tools/post-execute、session/event）直接跑。 */
function fire(host, event, ...args) {
  const entries = host.listeners.get(event) ?? []
  assert.ok(entries.length > 0, `no listener for ${event}`)
  return entries[0].handler(...args)
}

function withHome(features, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-plan-strict'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-plan-strict', 'state.json'), JSON.stringify({ features }), 'utf8')
  const restore = () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
  let result
  try {
    result = fn()
  } catch (error) {
    restore()
    throw error
  }
  // 异步回调：等它真正完成后再还原 DSH_HOME，否则 await 期间 flag 已被恢复。
  if (result !== null && typeof result === 'object' && typeof result.then === 'function') return result.finally(restore)
  restore()
  return result
}

/** Simulate only public, ordinary host lifecycle events. */
function reviewFixture(host, session = { id: 's1' }, { nested = true } = {}) {
  const agent = { session }
  const controller = new AbortController()
  const exec = { name: 'exit_plan_mode', arguments: {}, agent, signal: controller.signal, rootCallId: 'root' }
  if (nested) exec.parent = Symbol('outer')
  fire(host, 'session/event', session, { type: 'turn/start', data: { turn: 1 } })
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: true } })
  fire(host, 'session/event', session, { type: 'step/start', data: { turn: 1, step: 1 } })
  const post = async (result = { isError: false, value: { approved: true }, content: [] }, downstream = { kind: 'accept' }) =>
    fire(host, 'tools/post-execute', exec, result, async () => downstream)
  const root = (isError = false) => fire(host, 'session/event', session, {
    type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: exec.rootCallId, isError } },
  })
  const emitMode = active => fire(host, 'session/event', session, { type: 'plan/mode', data: { active } })
  const step = (opts = {}) => fireWaterfall(host, 'agent/pre-step', {
    agent, signal: controller.signal, turn: 1, step: 2, ...opts.payload,
  }, opts.base ?? (async () => {
    if (opts.commit !== false && !controller.signal.aborted) emitMode(false)
    return { kind: 'enter', messages: opts.messages ?? [] }
  }))
  return { agent, controller, exec, post, root, step, emitMode }
}

async function approve(host, session, options) {
  const review = reviewFixture(host, session, options)
  const decision = await review.post()
  review.root()
  const injected = await review.step({ messages: [{ id: 'existing' }] })
  return { decision, injected }
}

// ---------------------------------------------------------------- 通道 A

test('approval: post-execute marks only, pre-step prepends the notice', async () => {
  const host = fakeCtx()
  mount(host)
  const { decision, injected } = await approve(host, { id: 's1' })
  assert.equal(decision.additionalContexts, undefined, 'no mergeDecision any more')
  assert.equal(injected.kind, 'enter')
  assert.equal(injected.messages.length, 2)
  assert.equal(injected.messages[0].content[0].text, NOTICE_TEXT)
  assert.equal(injected.messages[0].role, 'user', 'model-facing role stays user')
  assert.equal(injected.messages[1].id, 'existing', 'existing messages preserved')
})

test('approval: notice source is a flat plugin kind with a notice form', async () => {
  const host = fakeCtx()
  mount(host)
  const { injected } = await approve(host, { id: 's1' })
  const source = injected.messages[0].source
  assert.equal(source.kind, 'plugin:plan-strict', 'flat plugin:<name>, not kind=plugin')
  assert.equal(source.form, 'notice')
  assert.equal(typeof source.summary, 'string')
  assert.ok(source.summary.length > 0)
  assert.ok(source.summary.length <= 120, 'fits CONTEXT_SUMMARY_MAX_CHARS')
})

test('approval: not approved -> nothing injected', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  await review.post({ isError: false, value: { approved: false }, content: [] })
  review.root()
  const injected = await review.step({ commit: false })
  assert.equal(injected.messages.length, 0)
})

test('approval: standard-preset direct call (no parent) also injects', async () => {
  // standard 预设下 exit_plan_mode 是模型直调，没有 parent；v0.1.3 漏了这条路径。
  const host = fakeCtx()
  mount(host)
  const { injected } = await approve(host, { id: 's1' }, { nested: false })
  assert.equal(injected.messages.length, 2, 'direct call gets the notice too')
})

test('approval: error result is left alone', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  await review.post({ isError: true, value: { approved: true }, content: [] })
  review.root()
  const injected = await review.step({ commit: false })
  assert.equal(injected.messages.length, 0)
})

test('approval: env switch disables injection', async () => {
  const host = fakeCtx()
  mount(host)
  process.env[DISABLE_ENV] = '1'
  try {
    const { injected } = await approve(host, { id: 's1' })
    assert.equal(injected.messages.length, 1, 'only the pre-existing message')
  } finally {
    delete process.env[DISABLE_ENV]
  }
})

test('approval: feature flag off stays silent', async () => {
  const host = fakeCtx()
  mount(host)
  await withHome({ approvalNotice: false }, async () => {
    const { injected } = await approve(host, { id: 's1' })
    assert.equal(injected.messages.length, 1, 'only the pre-existing message')
  })
})

test('approval: repeated post-execute never injects twice', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  for (let i = 0; i < 3; i += 1) await review.post()
  review.root()
  const first = await review.step()
  assert.equal(first.messages.length, 1, 'one notice')
  const second = await review.step({ commit: false })
  assert.equal(second.messages.length, 0, 'consumed once')
})

// ---------------------------------------------------------------- approval boundary regression
test('approval: official block or replacement retains original decision and no notice', async () => {
  for (const downstream of [
    { kind: 'block', feedback: [] }, { kind: 'accept', value: { approved: false } },
    { kind: 'unknown' },
  ]) {
    const host = fakeCtx()
    mount(host)
    const review = reviewFixture(host)
    assert.equal(await review.post(undefined, downstream), downstream)
    review.root()
    const out = await review.step()
    assert.deepEqual(out.messages, [])
  }
})

test('approval: failed root does not emit notice even after a committed inactive event', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  await review.post()
  review.root(true)
  assert.deepEqual((await review.step()).messages, [])
})

test('approval: rejected or failed boundary cannot emit now or on a later step', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  await review.post()
  review.root()
  const rejected = { kind: 'reject', reason: 'not accepted' }
  assert.equal(await review.step({ base: rejected }), rejected)
  assert.deepEqual((await review.step()).messages, [])
  const review2 = reviewFixture(host, { id: 's2' })
  await review2.post()
  review2.root()
  const enter = { kind: 'enter', messages: [] }
  assert.equal(await review2.step({ base: enter }), enter)
  assert.deepEqual((await review2.step()).messages, [], 'a later successful append cannot reuse failed evidence')
})

test('approval: cancellation and manual reselection cannot leave a stale notice', async () => {
  const host = fakeCtx()
  mount(host)
  const cancelled = reviewFixture(host)
  await cancelled.post()
  cancelled.root()
  cancelled.controller.abort()
  assert.deepEqual((await cancelled.step()).messages, [])
  const chosen = reviewFixture(host, { id: 's2' })
  await chosen.post()
  chosen.root()
  const narration = { source: { kind: 'plan-mode' }, content: [] }
  assert.deepEqual((await chosen.step({ messages: [narration] })).messages, [narration])
  const reselected = reviewFixture(host, { id: 's3' })
  await reselected.post()
  reselected.root()
  fire(host, 'session/event', reselected.agent.session, { type: 'command/run', data: { name: 'plan' } })
  assert.deepEqual((await reselected.step()).messages, [])
})

test('approval: different turn, agent or session cannot inherit approval evidence', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  await review.post()
  review.root()
  assert.deepEqual((await review.step({ payload: { turn: 2 } })).messages, [])
  const another = reviewFixture(host, { id: 's2' })
  await another.post()
  another.root()
  assert.deepEqual((await another.step({ payload: { agent: { session: another.agent.session } } })).messages, [])
  const third = reviewFixture(host, { id: 's3' })
  await third.post()
  third.root()
  const other = await third.step({ payload: { agent: { session: { id: 's3' } } }, commit: false })
  assert.deepEqual(other.messages, [])
  assert.equal((await third.step()).messages.length, 1, 'origin retains its own evidence')
})

test('approval: changing feature generation invalidates in-flight approval', async () => {
  await withHome({ approvalNotice: true }, async () => {
    const host = fakeCtx()
    mount(host)
    const review = reviewFixture(host)
    await review.post()
    review.root()
    const file = path.join(process.env.DSH_HOME, 'dsh-plan-strict', 'state.json')
    fs.writeFileSync(file, JSON.stringify({ features: { approvalNotice: false }, featuresUpdatedAt: '1' }))
    fs.writeFileSync(file, JSON.stringify({ features: { approvalNotice: true }, featuresUpdatedAt: '2' }))
    assert.deepEqual((await review.step()).messages, [])
  })
})

test('approval: reset and separate hook lifetimes never inherit earlier pending evidence', async () => {
  const host = fakeCtx()
  let enabled = true
  const hooks = installHooks(host.ctx, { enabled: () => enabled })
  const review = reviewFixture(host)
  await review.post()
  review.root()
  hooks.reset()
  assert.deepEqual((await review.step()).messages, [])
  const second = reviewFixture(host)
  await second.post()
  second.root()
  enabled = false
  assert.deepEqual((await second.step()).messages, [])
  enabled = true
  assert.deepEqual((await second.step()).messages, [])
  const another = fakeCtx()
  mount(another)
  const newStep = await fireWaterfall(another, 'agent/pre-step', {
    agent: second.agent, turn: 1, step: 2, signal: second.controller.signal,
  }, { kind: 'enter', messages: [] })
  assert.deepEqual(newStep.messages, [])
})

test('approval: no root completion or interrupted next cannot produce a notice', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  await review.post()
  assert.deepEqual((await review.step()).messages, [])
  const interrupted = reviewFixture(host, { id: 's2' })
  await interrupted.post()
  interrupted.root()
  const decision = { kind: 'enter', messages: [] }
  const out = await interrupted.step({ base: async () => {
    interrupted.emitMode(false)
    interrupted.controller.abort()
    return decision
  } })
  assert.equal(out, decision)
  assert.deepEqual((await interrupted.step()).messages, [])
})

test('approval: unload resets pending evidence even when old callback is still running', async () => {
  const host = fakeCtx()
  mount(host)
  const review = reviewFixture(host)
  await review.post()
  review.root()
  const decision = { kind: 'enter', messages: [] }
  const out = await review.step({ base: async () => {
    host.cleanups.forEach(fn => fn())
    review.emitMode(false)
    return decision
  } })
  assert.equal(out, decision)
  assert.deepEqual((await review.step()).messages, [])
})

// ---------------------------------------------------------------- 通道 C

test('plan guard: section registered right after PLAN_POLICY, named plan-guard', () => {
  const host = fakeCtx()
  mount(host)
  assert.equal(host.sections.length, 1)
  assert.equal(host.sections[0].name, 'plan-strict:plan-guard')
  assert.equal(host.sections[0].order, 501)
})

test('plan guard: active -> exact guard text, on every assembly', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const section = host.sections[0]
  const session = { id: 's1' }
  assert.equal(section.text({ agent: { session } }), PLAN_GUARD_TEXT)
  assert.equal(section.text({ agent: { session } }), PLAN_GUARD_TEXT)
})

test('plan guard: guard text covers live state, read-only scope, boost precedence and conversational-agreement boundary', () => {
  assert.match(PLAN_GUARD_TEXT, /Plan mode is ACTIVE for this session/)
  assert.match(PLAN_GUARD_TEXT, /generated live from the host's plan-mode state on each request/)
  assert.match(PLAN_GUARD_TEXT, /not a leftover from earlier turns/)
  assert.match(PLAN_GUARD_TEXT, /explore read-only and plan only/)
  assert.match(PLAN_GUARD_TEXT, /Do not edit or write files/)
  assert.match(PLAN_GUARD_TEXT, /change configuration, run mutating commands or formatters, commit, or start implementing/)
  assert.match(PLAN_GUARD_TEXT, /conversational agreement/)
  assert.match(PLAN_GUARD_TEXT, /go ahead/)
  assert.match(PLAN_GUARD_TEXT, /is not approval/)
  assert.match(PLAN_GUARD_TEXT, /availability of editing tools is not permission/)
  assert.match(PLAN_GUARD_TEXT, /execute now or not to ask for authorization/)
  assert.match(PLAN_GUARD_TEXT, /plan-mode rules still apply/)
  assert.match(PLAN_GUARD_TEXT, /stop and present the plan with exit_plan_mode instead/)
  assert.doesNotMatch(PLAN_GUARD_TEXT, /never call exit_plan_mode/)
})

test('plan guard: inactive -> empty', () => {
  const host = fakeCtx({ planActive: false })
  mount(host)
  assert.equal(host.sections[0].text({ agent: { session: { id: 's1' } } }), '')
})

test('plan guard: falls back to the projection when no event has been seen', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  assert.equal(host.sections[0].text({ agent: { session: { id: 'fresh' } } }), PLAN_GUARD_TEXT)
})

test('plan guard: plan/mode event overrides a stale projection immediately', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const session = { id: 's1' }
  assert.equal(host.sections[0].text({ agent: { session } }), PLAN_GUARD_TEXT)
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: false } })
  assert.equal(host.sections[0].text({ agent: { session } }), '')
})

test('plan guard: event can also turn the guard on before the projection catches up', () => {
  const host = fakeCtx({ planActive: false })
  mount(host)
  const session = { id: 's1' }
  assert.equal(host.sections[0].text({ agent: { session } }), '')
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: true } })
  assert.equal(host.sections[0].text({ agent: { session } }), PLAN_GUARD_TEXT)
})

test('plan guard: unrelated session events are ignored', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const session = { id: 's1' }
  fire(host, 'session/event', session, { type: 'something/else', data: { active: false } })
  assert.equal(host.sections[0].text({ agent: { session } }), PLAN_GUARD_TEXT)
})

test('plan guard: feature flag off -> empty even while active', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  withHome({ planGuard: false }, () => {
    assert.equal(host.sections[0].text({ agent: { session: { id: 's1' } } }), '')
  })
})

test('plan guard: missing projection service or agent stays silent', () => {
  const host = fakeCtx({ planActive: true, hasProjections: false })
  mount(host)
  assert.equal(host.sections[0].text({ agent: { session: { id: 's1' } } }), '')
  assert.equal(host.sections[0].text({}), '')
})

test('plan guard: prefers getProjections over deprecated snapshot (DSH 0.3.0-rc.4)', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  let snapshotCalls = 0
  host.ctx.get = (name) => {
    if (name !== 'sessionProjections') return undefined
    return {
      getProjections: () => ({ asOfSeq: 0, values: { plan: { active: true } } }),
      snapshot: () => { snapshotCalls += 1; return { asOfSeq: 0, values: { plan: { active: false } } } },
    }
  }
  assert.equal(host.sections[0].text({ agent: { session: { id: 's1' } } }), PLAN_GUARD_TEXT)
  assert.equal(snapshotCalls, 0, 'deprecated snapshot() is not called when getProjections exists')
})

test('plan guard: falls back to snapshot when getProjections is absent (old hosts)', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  host.ctx.get = (name) => {
    if (name !== 'sessionProjections') return undefined
    return { snapshot: () => ({ asOfSeq: 0, values: { plan: { active: true } } }) }
  }
  assert.equal(host.sections[0].text({ agent: { session: { id: 's1' } } }), PLAN_GUARD_TEXT)
})

test('plan guard: a throwing projection read never breaks assembly', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const original = host.ctx.get
  host.ctx.get = (name) => {
    if (name !== 'sessionProjections') return original(name)
    return { snapshot: () => { throw new Error('boom') } }
  }
  assert.equal(host.sections[0].text({ agent: { session: { id: 's1' } } }), '')
  assert.ok(host.logs.some(([level]) => level === 'warn'))
})

test('approval silences the guard, so the same request never says both', async () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const session = { id: 's1' }
  const agent = { session }
  assert.equal(host.sections[0].text({ agent }), PLAN_GUARD_TEXT, 'active before approval')
  const review = reviewFixture(host, session)
  await review.post()
  review.root()
  assert.equal(host.sections[0].text({ agent }), PLAN_GUARD_TEXT, 'tool approval alone does not silence guard')
  const injected = await review.step()
  assert.equal(injected.messages.length, 1, 'notice injected only after host commits exit')
  assert.equal(host.sections[0].text({ agent }), '', 'guard gone, no contradictory pair')
})
// ---------------------------------------------------------------- 动态提醒（0.1.11）

/** 一步 pre-step：payload 携带 claimed 消息，base 是下游 decision。 */
async function reminderStep(host, session, { turn = 1, stepNo = 1, claimed = [], base } = {}) {
  return fireWaterfall(host, 'agent/pre-step',
    { agent: { session }, turn, step: stepNo, messages: claimed },
    base ?? { kind: 'enter', messages: [...claimed] })
}

function msg(id, kind, text) {
  return { id, role: 'user', content: [{ type: 'text', text: text || '' }], source: { kind } }
}

function remindersOf(decision) {
  return (decision.messages || []).filter((m) => m.source && m.source.kind === 'plugin:plan-strict' && m.source.form === 'snapshot')
}

test('reminder: immediate form follows the user message, before runtime/time snapshots', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  const out = await reminderStep(host, session, {
    turn: 3, stepNo: 1,
    claimed: [msg('m', 'plugin:memory'), msg('u', 'user', '按这个做'), msg('r', 'runtime-context'), msg('t', 'time-context')],
  })
  assert.equal(out.messages.length, 5, 'one reminder inserted')
  const rem = out.messages[2]
  assert.equal(rem.source.kind, 'plugin:plan-strict')
  assert.equal(rem.role, 'user')
  assert.equal(rem.content[0].text, '<system-reminder>\n' + PLAN_REMINDER_TEXT(3, 1) + '\n</system-reminder>')
  assert.equal(out.messages[1].id, 'u', 'user message stays in place')
  assert.equal(out.messages[3].id, 'r', 'runtime-context stays after the reminder')
  assert.equal(out.messages[4].id, 't', 'time reminder stays last')
})

test('reminder: each claimed user message gets exactly one reminder, order preserved', async () => {
  const host = fakeCtx({ planActive: true })
  mount(host, { reminder: { now: () => 0 } })
  const session = { id: 's1' }
  const out = await reminderStep(host, session, {
    turn: 2, stepNo: 4,
    claimed: [msg('u1', 'user'), msg('x', 'plugin:memory'), msg('u2', 'user')],
  })
  const ids = out.messages.map((m) => (m.source && m.source.kind === 'plugin:plan-strict' ? 'REM' : m.id))
  assert.deepEqual(ids, ['u1', 'REM', 'x', 'u2', 'REM'])
})

test('reminder: no timed reminder on the same step as an immediate one, even past the threshold', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 500_000
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  const out = await reminderStep(host, session, { turn: 1, stepNo: 1, claimed: [msg('u', 'user')] })
  assert.equal(remindersOf(out).length, 1, 'exactly the immediate one')
})

test('reminder: timed first fires at 90s, not before', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  const before = await reminderStep(host, session, { turn: 1, stepNo: 2 })
  assert.equal(remindersOf(before).length, 0, 'no timed reminder before 90s')
  clock = 89_999
  const still = await reminderStep(host, session, { turn: 1, stepNo: 3 })
  assert.equal(remindersOf(still).length, 0, 'one ms short of 90s')
  clock = 90_000
  const due = await reminderStep(host, session, { turn: 1, stepNo: 4 })
  assert.equal(remindersOf(due).length, 1, 'first timed reminder at exactly 90s')
  const rem = remindersOf(due)[0]
  assert.equal(rem.source.sections[0].text, PLAN_REMINDER_TEXT(1, 4), 'bound to this turn/step')
  assert.equal(due.messages.at(-1).source.kind, 'plugin:plan-strict', 'appended at the end')
})

test('reminder: second timed at +180s, then unlimited further timed reminders', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  await reminderStep(host, session, { turn: 1, stepNo: 1 }) // t=0: initializes lastAt=0, timedCount=0
  clock = 90_000
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 1, stepNo: 2 })).length, 1, 'first timed at 90s')
  clock = 90_000 + 179_999
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 1, stepNo: 3 })).length, 0, 'not yet 180s')
  clock = 90_000 + 180_000
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 1, stepNo: 4 })).length, 1, 'second timed at +180s')
  let stepNo = 5
  let at = 90_000 + 180_000
  for (let i = 0; i < 3; i += 1) {
    at += 180_000
    clock = at
    const out = await reminderStep(host, session, { turn: 1, stepNo: stepNo++ })
    assert.equal(remindersOf(out).length, 1, 'timed reminder #' + (i + 3) + ' with no cap')
  }
})

test('reminder: a long-lived single step overdue by several intervals injects only one and resets', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  await reminderStep(host, session, { turn: 1, stepNo: 1 }) // t=0 initialize
  clock = 90_000 + 5 * 180_000
  const out = await reminderStep(host, session, { turn: 1, stepNo: 2 })
  assert.equal(remindersOf(out).length, 1, 'only one catch-up reminder')
  clock += 89_999
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 1, stepNo: 3 })).length, 0, 'timer restarted from the injection time')
})

test('reminder: a new user message resets the timer back to the 90s first-timed stage', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  clock = 90_000
  await reminderStep(host, session, { turn: 1, stepNo: 2 })
  clock = 270_000
  await reminderStep(host, session, { turn: 1, stepNo: 3 })
  clock = 300_000
  const out = await reminderStep(host, session, { turn: 1, stepNo: 4, claimed: [msg('u2', 'user')] })
  assert.equal(remindersOf(out).length, 1, 'immediate reminder after the new message')
  clock = 300_000 + 89_999
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 1, stepNo: 5 })).length, 0, '90s stage again')
  clock = 300_000 + 90_000
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 1, stepNo: 6 })).length, 1, 'first timed at +90s after the reset')
})

test('reminder: a new turn without user input restarts at the 90s stage', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  clock = 90_000
  await reminderStep(host, session, { turn: 1, stepNo: 2 })
  clock = 270_000
  await reminderStep(host, session, { turn: 1, stepNo: 3 })
  clock = 280_000
  await reminderStep(host, session, { turn: 2, stepNo: 1 })
  clock = 280_000 + 89_999
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 2, stepNo: 2 })).length, 0)
  clock = 280_000 + 90_000
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 2, stepNo: 3 })).length, 1, 'new turn -> first timed at 90s, not 180s')
})

test('reminder: inactive session never injects and drops its timer state', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  clock = 90_000
  await reminderStep(host, session, { turn: 1, stepNo: 2 })
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: false } })
  clock = 90_000 + 10 * 180_000
  const out = await reminderStep(host, session, { turn: 1, stepNo: 3 })
  assert.equal(remindersOf(out).length, 0, 'inactive -> silent')
})

test('reminder: feature flag off stops reminders while the guard keeps working', async () => {
  const host = fakeCtx({ planActive: true })
  mount(host, { reminder: { now: () => 0 } })
  await withHome({ planReminder: false }, async () => {
    const session = { id: 's1' }
    const out = await reminderStep(host, session, { turn: 1, stepNo: 1, claimed: [msg('u', 'user')] })
    assert.equal(remindersOf(out).length, 0, 'reminder off -> no injection')
    assert.equal(host.sections[0].text({ agent: { session } }), PLAN_GUARD_TEXT, 'guard unaffected')
  })
})

test('reminder: reject decisions pass through untouched', async () => {
  const host = fakeCtx({ planActive: true })
  mount(host, { reminder: { now: () => 0 } })
  const session = { id: 's1' }
  const out = await reminderStep(host, session, {
    turn: 1, stepNo: 1, claimed: [msg('u', 'user')],
    base: { kind: 'reject', reason: 'x' },
  })
  assert.equal(out.kind, 'reject')
  assert.equal(out.messages, undefined)
})

test('reminder: missing agent or session never throws', async () => {
  const host = fakeCtx({ planActive: true })
  mount(host, { reminder: { now: () => 0 } })
  const out = await fireWaterfall(host, 'agent/pre-step', { turn: 1, step: 1, messages: [] }, { kind: 'enter', messages: [] })
  assert.deepEqual(out, { kind: 'enter', messages: [] })
})

test('reminder: a throwing projection read warns and returns the original decision', async () => {
  const host = fakeCtx({ planActive: true })
  mount(host, { reminder: { now: () => 0 } })
  host.ctx.get = (name) => {
    if (name !== 'sessionProjections') return undefined
    return { snapshot: () => { throw new Error('boom') } }
  }
  const session = { id: 's1' }
  const base = { kind: 'enter', messages: [msg('u', 'user')] }
  const out = await reminderStep(host, session, { turn: 1, stepNo: 1, base })
  assert.deepEqual(out, base, 'original decision on state-read failure')
  assert.ok(host.logs.some(([level]) => level === 'warn'))
})

test('reminder: cold start drives off getProjections (rc.4) and snapshot (old hosts)', async () => {
  for (const flavor of ['getProjections', 'snapshot']) {
    const host = fakeCtx({ planActive: true })
    mount(host, { reminder: { now: () => 0 } })
    host.ctx.get = (name) => {
      if (name !== 'sessionProjections') return undefined
      return flavor === 'getProjections'
        ? { getProjections: () => ({ values: { plan: { active: true } } }), snapshot: () => { throw new Error('must not be called') } }
        : { snapshot: () => ({ values: { plan: { active: true } } }) }
    }
    const session = { id: 'fresh-' + flavor }
    const out = await reminderStep(host, session, { turn: 1, stepNo: 1, claimed: [msg('u', 'user')] })
    assert.equal(remindersOf(out).length, 1, flavor + ' cold start injects the immediate reminder')
  }
})

test('reminder: approval silences the reminder from the next step on', async () => {
  const host = fakeCtx({ planActive: true })
  let clock = 0
  mount(host, { reminder: { now: () => clock } })
  const session = { id: 's1' }
  await reminderStep(host, session, { turn: 1, stepNo: 1 }) // t=0 initialize
  clock = 90_000
  assert.equal(remindersOf(await reminderStep(host, session, { turn: 1, stepNo: 2 })).length, 1, 'active: first timed at 90s')
  // The host, not post-execute, commits inactive mode at the accepted boundary.
  const review = reviewFixture(host, session)
  await review.post()
  review.root()
  clock = 90_000 + 10 * 180_000
  const u2 = msg('u2', 'user')
  const out = await review.step({ payload: { messages: [u2] }, messages: [u2] })
  assert.equal(remindersOf(out).length, 0, 'no plan reminder after official exit')
  assert.equal(out.messages.filter((m) => m.source && m.source.form === 'notice').length, 1, 'approval notice still delivered')
  assert.equal(host.sections[0].text({ agent: review.agent }), '', 'guard also silenced')
})
