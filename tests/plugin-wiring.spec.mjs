// 集成夹具：用最小假 ctx 驱动插件真实的 installApprovalNotice / installPlanStatus，
// 证明「监听器确实注册在 tools/post-execute 上、且命中时把 notice 并入决策」。
// 不依赖宿主；宿主侧链路（pipeline.complete → executor.deferContext → loop inbox）
// 由源码行号在 README 中记录，属另一证据等级。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installApprovalNotice, installPlanStatus } from '../lib/hooks.js'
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

/** 只跑两个安装器（不构造 PlanStrict，避免它去探测真实宿主）。 */
function mount(host) {
  installApprovalNotice(host.ctx)
  installPlanStatus(host.ctx)
  return host.ctx
}

function fire(host, event, ...args) {
  const entries = host.listeners.get(event) ?? []
  assert.ok(entries.length > 0, `no listener for ${event}`)
  return entries[0].handler(...args)
}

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

test('plan status: section registered after PLAN_POLICY and silent before any entry', () => {
  const host = fakeCtx({ planActive: false })
  mount(host)
  assert.equal(host.sections.length, 1)
  const section = host.sections[0]
  assert.equal(section.name, 'plan-strict:status')
  assert.equal(section.order, 501)
  const session = { id: 's1' }
  assert.equal(section.text({ agent: { session } }), '', 'never entered -> silent')
})

test('plan status: speaks only while inactive after an entry', () => {
  const active = fakeCtx({ planActive: true })
  mount(active)
  const session = { id: 's1' }
  // 先模拟一次进入
  fire(active, 'session/event', session, { type: 'plan/mode', data: { active: true } })
  const section = active.sections[0]
  assert.equal(section.text({ agent: { session } }), '', 'still active -> silent')

  const inactive = fakeCtx({ planActive: false })
  mount(inactive)
  fire(inactive, 'session/event', session, { type: 'plan/mode', data: { active: true } })
  const text = inactive.sections[0].text({ agent: { session } })
  assert.match(text, /Plan mode is inactive for this session/)
  assert.match(text, /approved=true/)
})

test('plan status: missing projection service or agent stays silent', () => {
  const host = fakeCtx({ hasProjections: false })
  mount(host)
  const session = { id: 's1' }
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: true } })
  assert.equal(host.sections[0].text({ agent: { session } }), '')
  assert.equal(host.sections[0].text({}), '')
})

test('plan status: a throwing projection read never breaks assembly', () => {
  const host = fakeCtx()
  mount(host)
  const session = { id: 's1' }
  fire(host, 'session/event', session, { type: 'plan/mode', data: { active: true } })
  const original = host.ctx.get
  host.ctx.get = (name) => {
    if (name !== 'sessionProjections') return original(name)
    return { snapshot: () => { throw new Error('boom') } }
  }
  assert.equal(host.sections[0].text({ agent: { session } }), '')
  assert.ok(host.logs.some(([level]) => level === 'warn'))
})

test('feature flag off: approval notice stays silent', async () => {
  const host = fakeCtx()
  mount(host)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-feat-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-plan-strict'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-plan-strict', 'state.json'), JSON.stringify({ features: { approvalNotice: false } }), 'utf8')
  try {
    const exec = { name: 'exit_plan_mode', parent: Symbol('outer'), arguments: {} }
    const result = { isError: false, value: { approved: true }, content: [] }
    const decision = await fire(host, 'tools/post-execute', exec, result, async () => ({ kind: 'accept' }))
    assert.equal(decision.additionalContexts, undefined, 'flag off -> pure delegate')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('feature flag off: plan status section stays empty even after an entry', async () => {
  const host = fakeCtx({ planActive: false })
  mount(host)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-feat2-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-plan-strict'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-plan-strict', 'state.json'), JSON.stringify({ features: { planStatus: false } }), 'utf8')
  try {
    const session = { id: 's1' }
    fire(host, 'session/event', session, { type: 'plan/mode', data: { active: true } })
    assert.equal(host.sections[0].text({ agent: { session } }), '', 'flag off -> silent')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
})
