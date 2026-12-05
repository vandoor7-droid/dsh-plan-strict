// 集成夹具：用最小假 ctx 驱动插件真实的 installApprovalNotice / installPlanGuard，
// 证明「监听器确实注册在 tools/post-execute 上、且命中时把 notice 并入决策」。
// v0.1.3 起通道 B（退出态状态行）已删除，改由通道 C（激活态守卫）承担系统提示段。
// 不依赖宿主；宿主侧链路（pipeline.complete → executor.deferContext → loop inbox）
// 由源码行号在 README 中记录，属另一证据等级。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installApprovalNotice, installPlanGuard } from '../lib/hooks.js'
import { NOTICE_TEXT, DISABLE_ENV } from '../lib/approval-notice.js'
import { PLAN_GUARD_TEXT } from '../lib/hooks.js'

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

/** 只跑两个安装器（不构造 PlanStrict，避免它去探测真实宿主）。 */
function mount(host) {
  installApprovalNotice(host.ctx)
  installPlanGuard(host.ctx)
  return host.ctx
}

function fire(host, event, ...args) {
  const entries = host.listeners.get(event) ?? []
  assert.ok(entries.length > 0, `no listener for ${event}`)
  return entries[0].handler(...args)
}

/** 在临时 DSH_HOME 下跑一段，用完即清。 */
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

// ---------------------------------------------------------------- 通道 A（保留）

test('approval notice: registered on tools/post-execute and merges a notice', async () => {
  const host = fakeCtx()
  mount(host)
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
  const result = { isError: false, value: { approved: true }, content: [] }
  let nextCalls = 0
  const decision = await fire(host, 'tools/post-execute', exec, result, async () => {
    nextCalls += 1
    return { kind: 'accept' }
  })
  assert.equal(nextCalls, 1, 'delegates first')
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.additionalContexts.length, 1)
  assert.equal(decision.additionalContexts[0].content[0].text, NOTICE_TEXT)
  assert.equal(decision.additionalContexts[0].source.kind, 'user')
})

test('approval notice: not approved -> pure delegate, no context', async () => {
  const host = fakeCtx()
  mount(host)
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
  const result = { isError: false, value: { approved: false }, content: [] }
  const decision = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
  assert.equal(decision.additionalContexts, undefined)
})

test('approval notice: native call (no parent) is left alone', async () => {
  const host = fakeCtx()
  mount(host)
  const exec = { name: 'exit_plan_mode', arguments: {} }
  const result = { isError: false, value: { approved: true }, content: [] }
  const decision = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
  assert.equal(decision.additionalContexts, undefined)
})

test('approval notice: error result is left alone', async () => {
  const host = fakeCtx()
  mount(host)
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
  const result = { isError: true, value: { approved: true }, content: [] }
  const decision = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
  assert.equal(decision.additionalContexts, undefined)
})

test('approval notice: env switch disables injection', async () => {
  const host = fakeCtx()
  mount(host)
  process.env[DISABLE_ENV] = '1'
  try {
    const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
    const result = { isError: false, value: { approved: true }, content: [] }
    const decision = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
    assert.equal(decision.additionalContexts, undefined)
  } finally {
    delete process.env[DISABLE_ENV]
  }
})

test('approval notice: same execution injected once', async () => {
  const host = fakeCtx()
  mount(host)
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
  const result = { isError: false, value: { approved: true }, content: [] }
  const first = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
  const second = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
  assert.equal(first.additionalContexts.length, 1)
  assert.equal(second.additionalContexts, undefined, 'second pass is a plain delegate')
})

test('approval notice: feature flag off stays silent', async () => {
  const host = fakeCtx()
  mount(host)
  withHome({ approvalNotice: false }, async () => {
    const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
    const result = { isError: false, value: { approved: true }, content: [] }
    const decision = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
    assert.equal(decision.additionalContexts, undefined, 'flag off -> pure delegate')
  })
})

// ---------------------------------------------------------------- 通道 C（v0.1.3 新增）

test('plan guard: section registered right after PLAN_POLICY, named plan-guard', () => {
  const host = fakeCtx()
  mount(host)
  assert.equal(host.sections.length, 1)
  assert.equal(host.sections[0].name, 'plan-strict:plan-guard')
  assert.equal(host.sections[0].order, 501, 'PLAN_POLICY(500) + 1')
})

test('plan guard: active -> exact guard text, on every assembly', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const section = host.sections[0]
  const session = { id: 's1' }
  assert.equal(section.text({ agent: { session } }), PLAN_GUARD_TEXT)
  // 同一 section 连续求值（模拟每次请求重组）都应给出同一行
  assert.equal(section.text({ agent: { session } }), PLAN_GUARD_TEXT)
  assert.equal(section.text({ agent: { session } }), PLAN_GUARD_TEXT)
})

test('plan guard: guard text covers read-only exploration and boost precedence', () => {
  assert.match(PLAN_GUARD_TEXT, /Plan mode is active for this session/)
  assert.match(PLAN_GUARD_TEXT, /explore and plan only/)
  assert.match(PLAN_GUARD_TEXT, /do not start executing/)
  assert.match(PLAN_GUARD_TEXT, /execute now or not to ask for authorization/)
  assert.match(PLAN_GUARD_TEXT, /plan-mode rules still apply/)
  assert.doesNotMatch(PLAN_GUARD_TEXT, /exit_plan_mode is unavailable|never call exit_plan_mode/,
    'guard must not block leaving plan mode')
})

test('plan guard: inactive -> empty, no stale status line', () => {
  const host = fakeCtx({ planActive: false })
  mount(host)
  const session = { id: 's1' }
  assert.equal(host.sections[0].text({ agent: { session } }), '')
})

test('plan guard: falls back to the projection when no event has been seen', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const section = host.sections[0]
  // 插件加载时会话已在计划模式里 -> WeakMap 为空，必须靠投影取初值
  assert.equal(section.text({ agent: { session: { id: 'fresh' } } }), PLAN_GUARD_TEXT)
})

test('plan guard: plan/mode event overrides a stale projection immediately', () => {
  // 投影说还激活，但事件说已退出 —— 以事件为准（修投影 13ms 延迟导致的
  // 「守卫行 + 批准通知同请求对撞」）
  const host = fakeCtx({ planActive: true })
  mount(host)
  const session = { id: 's1' }
  assert.equal(host.sections[0].text({ agent: { session } }), PLAN_GUARD_TEXT, 'before the event')
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: false } })
  assert.equal(host.sections[0].text({ agent: { session } }), '',
    'event wins over the stale projection -> no guard next to the approval notice')
})

test('plan guard: event can also turn the guard on before the projection catches up', () => {
  const host = fakeCtx({ planActive: false })
  mount(host)
  const session = { id: 's1' }
  assert.equal(host.sections[0].text({ agent: { session } }), '', 'projection says inactive')
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: true } })
  assert.equal(host.sections[0].text({ agent: { session } }), PLAN_GUARD_TEXT, 'event turns it on')
})

test('plan guard: unrelated session events are ignored', () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const session = { id: 's1' }
  fire(host, 'session/event', session, { type: 'something/else', data: { active: false } })
  assert.equal(host.sections[0].text({ agent: { session } }), PLAN_GUARD_TEXT,
    'only plan/mode changes the mirror')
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

test('plan guard: approving silences the guard in the SAME request (projection lag fix)', async () => {
  // 投影仍报告 active=true（模拟 13ms 滞后），但批准钩子已把实时镜像置为 false。
  // 这是本插件最关键的时序：否则那一次请求会同时收到守卫行的
  // 「do not start executing」和批准通知的「execute step 1 now」。
  const host = fakeCtx({ planActive: true })
  mount(host)
  const session = { id: 's1' }
  const agent = { session }
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {}, agent }

  assert.equal(host.sections[0].text({ agent }), PLAN_GUARD_TEXT, 'still active before approval')

  const decision = await fire(host, 'tools/post-execute', exec,
    { isError: false, value: { approved: true }, content: [] },
    async () => ({ kind: 'accept' }))
  assert.equal(decision.additionalContexts.length, 1, 'approval notice still injected')

  assert.equal(host.sections[0].text({ agent }), '',
    'guard must vanish even though the projection still says active')
})

test('plan guard: a rejected plan leaves the guard in place', async () => {
  const host = fakeCtx({ planActive: true })
  mount(host)
  const session = { id: 's1' }
  const agent = { session }
  const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {}, agent }
  await fire(host, 'tools/post-execute', exec,
    { isError: false, value: { approved: false }, content: [] },
    async () => ({ kind: 'accept' }))
  assert.equal(host.sections[0].text({ agent }), PLAN_GUARD_TEXT, 'rejection keeps plan mode')
})
