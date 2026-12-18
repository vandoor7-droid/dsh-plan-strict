// 集成夹具：用最小假 ctx 驱动插件真实的安装器。
// v0.1.4 起通道 A 改成两段式：
//   tools/post-execute  只标记「刚批准」并把守卫行熄掉
//   agent/pre-step      下一次请求组装时 prepend 通知（prime-memory 同款路径）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installApprovalInjection, installApprovalNotice, installPlanGuard, PLAN_GUARD_TEXT } from '../lib/hooks.js'
import { NOTICE_TEXT, DISABLE_ENV } from '../lib/approval-notice.js'

/** 最小 ctx：记录监听器，模拟 cordis 的 on/inject/get/logger。 */
function fakeCtx({ planActive = false, hasProjections = true } = {}) {
  const listeners = new Map()
  const sections = []
  const logs = []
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
      listeners.get(event).push({ handler, opts })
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
    effect: (fn) => fn(),
  }
  return { ctx, listeners, sections, logs }
}

function mount(host) {
  installApprovalNotice(host.ctx)
  installApprovalInjection(host.ctx)
  installPlanGuard(host.ctx)
  return host.ctx
}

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
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/** 跑一次批准：post-execute 标记，然后 pre-step 取注入结果。 */
async function approve(host, session) {
  const agent = { session }
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {}, agent }
  const decision = await fire(host, 'tools/post-execute', exec,
    { isError: false, value: { approved: true }, content: [] },
    async () => ({ kind: 'accept' }))
  const injected = await fire(host, 'agent/pre-step', { agent },
    async () => ({ kind: 'enter', messages: [{ id: 'existing' }] }))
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
  const agent = { session: { id: 's1' } }
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {}, agent }
  await fire(host, 'tools/post-execute', exec,
    { isError: false, value: { approved: false }, content: [] },
    async () => ({ kind: 'accept' }))
  const injected = await fire(host, 'agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(injected.messages.length, 0)
})

test('approval: standard-preset direct call (no parent) also injects', async () => {
  // standard 预设下 exit_plan_mode 是模型直调，没有 parent；v0.1.3 漏了这条路径。
  const host = fakeCtx()
  mount(host)
  const agent = { session: { id: 's1' } }
  await fire(host, 'tools/post-execute',
    { name: 'exit_plan_mode', arguments: {}, agent },
    { isError: false, value: { approved: true }, content: [] },
    async () => ({ kind: 'accept' }))
  const injected = await fire(host, 'agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(injected.messages.length, 1, 'direct call gets the notice too')
})

test('approval: error result is left alone', async () => {
  const host = fakeCtx()
  mount(host)
  const agent = { session: { id: 's1' } }
  await fire(host, 'tools/post-execute',
    { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {}, agent },
    { isError: true, value: { approved: true }, content: [] },
    async () => ({ kind: 'accept' }))
  const injected = await fire(host, 'agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [] }))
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
  const session = { id: 's1' }
  const agent = { session }
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {}, agent }
  for (let i = 0; i < 3; i += 1) {
    await fire(host, 'tools/post-execute', exec,
      { isError: false, value: { approved: true }, content: [] },
      async () => ({ kind: 'accept' }))
  }
  const first = await fire(host, 'agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(first.messages.length, 1, 'one notice')
  const second = await fire(host, 'agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(second.messages.length, 0, 'consumed once')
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

test('plan guard: guard text covers read-only exploration and boost precedence', () => {
  assert.match(PLAN_GUARD_TEXT, /Plan mode is active for this session/)
  assert.match(PLAN_GUARD_TEXT, /explore and plan only/)
  assert.match(PLAN_GUARD_TEXT, /do not start executing/)
  assert.match(PLAN_GUARD_TEXT, /execute now or not to ask for authorization/)
  assert.match(PLAN_GUARD_TEXT, /plan-mode rules still apply/)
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
  const { injected } = await approve(host, session)
  assert.equal(injected.messages.length, 2, 'notice injected')
  assert.equal(host.sections[0].text({ agent }), '', 'guard gone, no contradictory pair')
})
