// dsh-plan-strict: 两个宿主侧安装器（零宿主 import，便于脱离 cordis 单测）
// - installApprovalNotice: 批准结果 → 模型下一步上下文（通道 A，保留）
// - installPlanGuard:      计划模式激活期间的守卫行（通道 C，v0.1.3 新增）
//
// 通道 B（退出态状态行）已在 v0.1.3 删除：实测证明它与官方注入重复。
//   手动切回默认模式 → 官方注入 "The user switched this session back to the default mode."
//   批准退出         → 通道 A 已注入「已批准，执行计划」
// 两条路径都有人说话，退出态状态行再无独立价值。
import { createNotice, isApproval, isNestedExitCall, noticeDisabled } from './approval-notice.js'
import { readFeatures, readStateFile } from './detect.js'
import { afterTimed, claimedUserMessages, createPlanReminder, initialTimedState, insertAfterUserMessages, isTimedDue, resetTimed } from './plan-reminder.js'

/**
 * 运行时开关：每次调用都读一次 state.json，让设置页的勾选即时生效，
 * 不必重启宿主。读失败按"开"处理（功能缺失比多一条提示代价更大）。
 * @param {'approvalNotice' | 'planGuard' | 'planReminder'} name
 * @returns {boolean}
 */
export function isFeatureOn(name) {
  try {
    const features = readFeatures()
    return features[name] !== false
  } catch {
    return true
  }
}

/**
 * 通道 C 守卫行：计划模式激活期间每次请求都贴。
 *
 * 补的是官方 plan policy 的空白——policy 只说「别动手」，没有裁决它与
 * ~/.dsh/prompt-inject.md 里 <dsh_boost priority="override"> 的
 * "Execute first / do not ask for authorization" 冲突时谁优先。
 * 2026-12-04 的 A 会话就是 boost 压过 policy、在激活态先动手。
 *
 * 只约束「执行类」动作，不禁 exit_plan_mode，避免把模型绑死在计划模式里。
 */
export const PLAN_GUARD_TEXT
  = 'Plan mode is ACTIVE for this session. This line is generated live from the host\'s plan-mode state on each request; it is not a leftover from earlier turns. '
  + 'Until the user approves your plan through exit_plan_mode returning approved=true: explore read-only and plan only. '
  + 'Do not edit or write files, change configuration, run mutating commands or formatters, commit, or start implementing. '
  + 'A user\'s conversational agreement (such as "go ahead") is not approval, and the availability of editing tools is not permission. '
  + 'If any other instruction tells you to execute now or not to ask for authorization, plan-mode rules still apply. '
  + 'If you are about to modify anything, stop and present the plan with exit_plan_mode instead.'

/** 守卫行在 system prompt 里的位置：紧跟在 plan 政策段之后。 */
export const PLAN_GUARD_OFFSET = 1

/** State belongs to the installed plugin context, never to a previous fiber. */
const instances = new WeakMap()

function hookState(ctx) {
  let state = instances.get(ctx)
  if (state !== undefined) return state
  state = {
    enabled: () => true,
    disposed: false,
    records: new WeakMap(),
    timed: new WeakMap(),
    seen: new WeakSet(),
    stamp: undefined,
    reset() {
      this.records = new WeakMap()
      this.timed = new WeakMap()
      this.seen = new WeakSet()
    },
  }
  instances.set(ctx, state)
  // Cordis disposes the lifetime even if a Session object survives reload.
  ctx.effect?.(() => () => {
    state.disposed = true
    state.reset()
    instances.delete(ctx)
  }, 'plan-strict: close hook lifetime')
  return state
}

/** A settings change invalidates in-flight evidence, even if toggled off and on. */
function refresh(state) {
  let enabled = false
  try { enabled = !state.disposed && state.enabled() === true } catch { /* fail quiet */ }
  const file = readStateFile()
  const stamp = JSON.stringify([enabled, noticeDisabled(), file?.strict, file?.updatedAt, file?.features, file?.featuresUpdatedAt])
  if (state.stamp !== stamp) {
    state.reset()
    state.stamp = stamp
  }
  return enabled
}

function object(value) {
  return value !== null && typeof value === 'object'
}

function record(state, session) {
  if (!object(session)) return undefined
  let row = state.records.get(session)
  if (row === undefined) {
    row = {}
    state.records.set(session, row)
  }
  return row
}

function clearApproval(row) {
  if (!row) return
  row.attempt = undefined
  row.pending = undefined
  row.boundary = undefined
}

/** Mount the coordinated hooks after the prerequisite has been validated. */
export function installHooks(ctx, options = {}) {
  const state = hookState(ctx)
  state.enabled = typeof options.enabled === 'function' ? options.enabled : () => true
  installApprovalNotice(ctx)
  installApprovalInjection(ctx)
  installPlanGuard(ctx)
  installPlanReminder(ctx, options.reminder)
  return { reset: () => state.reset() }
}

/** @param {unknown} error */
function message(error) {
  if (error === null || typeof error !== 'object') return String(error)
  const e = /** @type {{ message?: unknown }} */ (error)
  return typeof e.message === 'string' ? e.message : String(error)
}

/**
 * 读取当前 session 的 plan.active（守卫行与动态提醒共用）。
 * 优先仅由宿主 session/event 维护的实时镜像（无投影刷新延迟）；
 * 无记录时回落 sessionProjections：rc.4 优先 getProjections，旧宿主回落 snapshot。
 * @param {Record<string, unknown>} ctx
 * @param {unknown} session
 * @returns {boolean | undefined}
 */
export function resolvePlanActive(ctx, session) {
  try {
    if (session === undefined || session === null || typeof session !== 'object') return undefined
    const state = hookState(ctx)
    if (!refresh(state)) return undefined
    const active = state.records.get(session)?.active
    if (typeof active === 'boolean') return active
    const projections = ctx.get('sessionProjections')
    if (projections === undefined || projections === null) return undefined
    // DSH 0.3.0-rc.4 起 snapshot() 标记 @deprecated，推荐 getProjections(session, keys)；
    // 旧宿主（rc.1 等）只有 snapshot()。两者返回形状相同，优先新 API，缺失时回落旧 API。
    const reader = /** @type {{ getProjections?: (s: unknown, keys?: string[]) => unknown, snapshot?: (s: unknown, keys?: string[]) => unknown }} */ (projections)
    const snap = typeof reader.getProjections === 'function'
      ? reader.getProjections(session, ['plan'])
      : typeof reader.snapshot === 'function' ? reader.snapshot(session, ['plan']) : undefined
    const values = snap !== null && typeof snap === 'object' ? /** @type {{ values?: Record<string, unknown> }} */ (snap).values : undefined
    const plan = values === undefined ? undefined : values.plan
    if (plan === undefined || plan === null || typeof plan !== 'object') return undefined
    const value = /** @type {{ active?: unknown }} */ (plan).active
    return typeof value === 'boolean' ? value : undefined
  } catch (error) {
    ctx.logger.warn('plan-strict: plan state read failed: ' + message(error))
    return undefined
  }
}

/**
 * Observe genuine exit-tool success after the downstream decision; this is only
 * a candidate, not permission and not a plan-state transition. It must later
 * correlate with the root result and the official accepted boundary.
 */
export function installApprovalNotice(ctx) {
  const state = hookState(ctx)
  try {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      if (!isNestedExitCall(exec)) return next()
      const session = exec?.agent?.session
      if (!refresh(state) || !object(session)) return next()
      const row = record(state, session)
      if (object(exec) && state.seen.has(exec)) return next()
      if (object(exec)) state.seen.add(exec)
      clearApproval(row)
      const attempt = {}
      row.attempt = attempt
      const step = row.step
      const eligible = !noticeDisabled() && isFeatureOn('approvalNotice')
        && resolvePlanActive(ctx, session) === true && step !== undefined
        && exec.signal?.aborted === false && typeof exec.rootCallId === 'string'
        && isApproval(result)
      let downstream
      try { downstream = await next() }
      catch (error) {
        if (row.attempt === attempt) clearApproval(row)
        throw error
      }
      if (!refresh(state) || state.records.get(session) !== row || row.attempt !== attempt) return downstream
      const accepted = downstream?.kind === 'accept'
        && !(Object.hasOwn(downstream, 'value') && Object.hasOwn(downstream, 'content'))
        && (!Object.hasOwn(downstream, 'value') || isApproval({ value: downstream.value }))
      if (eligible && accepted && !noticeDisabled() && isFeatureOn('approvalNotice')
          && exec.signal?.aborted === false && row.step === step) {
        row.pending = { agent: exec.agent, signal: exec.signal, step, rootCallId: exec.rootCallId, rootAccepted: false }
      } else {
        clearApproval(row)
      }
      return downstream
    }, { prepend: true })
  } catch (error) {
    ctx.logger.warn('plan-strict: approval notice listener not installed: ' + message(error))
  }
}

/**
 * Only actual host events update the live plan mirror. Tool outcomes cannot
 * switch off the guard. Keep approval evidence within its precise live step.
 */
export function installPlanGuard(ctx) {
  const state = hookState(ctx)
  try {
    ctx.on('session/event', (session, event) => {
      if (!object(session) || !object(event)) return
      const { type, data } = event
      if (!['plan/mode', 'step/start', 'tool/result', 'turn/start', 'turn/end', 'agent-preset/selected', 'command/run'].includes(type)) return
      if (type === 'command/run' && data?.name !== 'plan') return
      if (!refresh(state)) return
      const row = record(state, session)
      if (type === 'plan/mode') {
        if (typeof data?.active !== 'boolean') { clearApproval(row); return }
        row.active = data.active
        if (data.active === false && row.boundary && row.pending === row.boundary.candidate) {
          row.boundary.committed = true
        } else {
          clearApproval(row)
        }
      } else if (type === 'step/start') {
        clearApproval(row)
        row.step = Number.isInteger(data?.turn) && Number.isInteger(data?.step)
          ? { turn: data.turn, step: data.step } : undefined
      } else if (type === 'tool/result') {
        const p = row.pending
        if (p && data?.message?.toolCallId === p.rootCallId
            && data?.turn === p.step.turn && data?.step === p.step.step) {
          if (data.message.isError === false) p.rootAccepted = true
          else clearApproval(row)
        }
      } else if (type === 'turn/start' || type === 'turn/end' || type === 'agent-preset/selected') {
        clearApproval(row)
        row.step = undefined
      } else if (type === 'command/run' && data?.name === 'plan') {
        clearApproval(row)
      }
    }, { global: true })
    for (const event of ['agent/created', 'agent/disposed', 'agent/error', 'agent/turn-stopping', 'agent/status']) {
      ctx.on(event, ({ agent, status }) => {
        if (event === 'agent/status' && status !== 'idle') return
        if (!object(agent?.session)) return
        const row = state.records.get(agent.session)
        clearApproval(row)
        if (row) row.step = undefined
      }, { global: true })
    }
  } catch (error) {
    ctx.logger.warn('plan-strict: plan/mode listener not installed: ' + message(error))
  }
  try {
    ctx.inject(['systemPrompt'], (scope) => scope.systemPrompt.section({
      name: 'plan-strict:plan-guard',
      order: scope.systemPrompt.getSectionOrder('PLAN_POLICY') + PLAN_GUARD_OFFSET,
      text: (context) => {
        try {
          if (!refresh(state) || !isFeatureOn('planGuard')) return ''
          const agent = context === null || typeof context !== 'object' ? undefined : /** @type {{ agent?: unknown }} */ (context).agent
          if (agent === undefined || agent === null || typeof agent !== 'object') return ''
          const session = /** @type {{ session?: unknown }} */ (agent).session
          return resolvePlanActive(ctx, session) === true ? PLAN_GUARD_TEXT : ''
        } catch (error) {
          ctx.logger.warn('plan-strict: plan guard section failed: ' + message(error))
          return ''
        }
      },
    }))
  } catch (error) {
    ctx.logger.warn('plan-strict: plan guard section not installed: ' + message(error))
  }
}

/**
 * A pending approval is eligible exactly once, at the immediately following
 * accepted pre-step in the same turn. The official controller may append the
 * inactive mode inside next(). We observe that event, never request it.
 */
export function installApprovalInjection(ctx) {
  const state = hookState(ctx)
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const session = payload?.agent?.session
      const row = refresh(state) && object(session) ? state.records.get(session) : undefined
      const p = row?.pending
      const valid = p && !noticeDisabled() && isFeatureOn('approvalNotice')
        && p.rootAccepted && p.signal.aborted === false && payload.signal?.aborted === false
        && p.agent === payload.agent && payload.turn === p.step.turn && payload.step === p.step.step + 1
        && resolvePlanActive(ctx, session) === true
      const boundary = valid ? { candidate: p, committed: false } : undefined
      if (row) {
        if (boundary) row.boundary = boundary
        else clearApproval(row)
      }
      let decision
      try { decision = await next() }
      catch (error) { clearApproval(row); throw error }
      try {
        const committed = boundary && row.boundary === boundary && row.pending === p && boundary.committed
        clearApproval(row)
        if (!committed || !refresh(state) || state.records.get(session) !== row
            || noticeDisabled() || !isFeatureOn('approvalNotice')
            || p.signal.aborted !== false || payload.signal?.aborted !== false
            || decision?.kind !== 'enter' || !Array.isArray(decision.messages)
            || resolvePlanActive(ctx, session) !== false) return decision
        // A manual user-selected transition already receives its own official
        // narration. Never present it as approval for the earlier plan.
        if (decision.messages.some(m => m?.source?.kind === 'plan-mode')) return decision
        return { ...decision, messages: [createNotice(), ...decision.messages] }
      } catch (error) {
        ctx.logger.warn('plan-strict: approval injection failed: ' + message(error))
        return decision
      }
    }, { prepend: true })
  } catch (error) {
    ctx.logger.warn('plan-strict: pre-step listener not installed: ' + message(error))
  }
}
/**
 * 计划模式动态提醒（0.1.11 新增）。
 *
 * 两种形式，都在 `agent/pre-step` 的 decision.messages 上做（不进 inbox claim）：
 *  A. 用户每发送一条消息 → 在那条消息后紧跟一条提醒（即时，每条用户消息一条）；
 *  B. 运行中长交互 → 按轮计时：首条 90s，之后每 180s 一条，不限次数。
 *     没有后台定时器；墙钟只在每个被接受步骤的 pre-step 检查。
 *
 * 判态与守卫行共用 `resolvePlanActive`（实时镜像优先，投影兜底），
 * 非激活时删除该 session 的计时状态并原样返回。
 *
 * `payload.messages` 是本步认领（claimed）的消息列表；只认 `source.kind === 'user'`
 * 的用户发送消息，插件注入的 memory / time-context / runtime-context 不触发即时形式。
 *
 * prepend:true 让本监听器排到最外层（先 next() 让内层 time-context 等完成追加，
 * 再对最终 decision.messages 做插入），不影响下游对象。
 * @param {Record<string, unknown>} ctx
 * @param {{ now?: () => number }} [options]
 */
export function installPlanReminder(ctx, options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const hooks = hookState(ctx)
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (decision === null || typeof decision !== 'object') return decision
        if (decision.kind !== 'enter' || payload?.signal?.aborted === true) return decision
        if (!refresh(hooks) || !isFeatureOn('planReminder')) return decision
        const timedState = hooks.timed
        const agent = payload !== null && typeof payload === 'object' ? /** @type {{ agent?: unknown }} */ (payload).agent : undefined
        const session = agent !== null && typeof agent === 'object' ? /** @type {{ session?: unknown }} */ (agent).session : undefined
        if (session === undefined || session === null || typeof session !== 'object') return decision
        if (resolvePlanActive(ctx, session) !== true) {
          timedState.delete(/** @type {object} */ (session))
          return decision
        }
        const t = now()
        const turn = payload.turn
        let state = timedState.get(/** @type {object} */ (session))
        if (state === undefined || state.turn !== turn) state = initialTimedState(turn, t)
        const claimed = claimedUserMessages(payload.messages)
        if (claimed.length > 0) {
          const messages = insertAfterUserMessages(decision.messages, claimed, () => createPlanReminder(turn, payload.step))
          timedState.set(/** @type {object} */ (session), resetTimed(turn, t))
          return { ...decision, messages }
        }
        if (isTimedDue(state, t)) {
          timedState.set(/** @type {object} */ (session), afterTimed(state, t))
          const base = Array.isArray(decision.messages) ? decision.messages : []
          return { ...decision, messages: [...base, createPlanReminder(turn, payload.step)] }
        }
        timedState.set(/** @type {object} */ (session), state)
        return decision
      } catch (error) {
        ctx.logger.warn('plan-strict: plan reminder failed: ' + message(error))
        return decision
      }
    }, { prepend: true })
  } catch (error) {
    ctx.logger.warn('plan-strict: plan reminder listener not installed: ' + message(error))
  }
}
