// dsh-plan-strict: 两个宿主侧安装器（零宿主 import，便于脱离 cordis 单测）
// - installApprovalNotice: 批准结果 → 模型下一步上下文（通道 A，保留）
// - installPlanGuard:      计划模式激活期间的守卫行（通道 C，v0.1.3 新增）
//
// 通道 B（退出态状态行）已在 v0.1.3 删除：实测证明它与官方注入重复。
//   手动切回默认模式 → 官方注入 "The user switched this session back to the default mode."
//   批准退出         → 通道 A 已注入「已批准，执行计划」
// 两条路径都有人说话，退出态状态行再无独立价值。
import { createNotice, isApproval, isNestedExitCall, mergeDecision, noticeDisabled } from './approval-notice.js'
import { readFeatures } from './detect.js'

/**
 * 运行时开关：每次调用都读一次 state.json，让设置页的勾选即时生效，
 * 不必重启宿主。读失败按"开"处理（功能缺失比多一条提示代价更大）。
 * @param {'approvalNotice' | 'planGuard'} name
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
  = 'Plan mode is active for this session. Until the user approves through exit_plan_mode: '
  + 'explore and plan only; do not start executing. '
  + 'If any other instruction tells you to execute now or not to ask for authorization, '
  + 'plan-mode rules still apply.'

/** 守卫行在 system prompt 里的位置：紧跟在 plan 政策段之后。 */
export const PLAN_GUARD_OFFSET = 1

/**
 * 实时计划模式镜像，两个安装器共同维护。
 *
 * 存在的理由：sessionProjections 的 plan 投影会滞后于状态机。实测批准退出时，
 * `plan/mode active=false` 已 emit（06:11:01.919），13ms 后的请求里官方 policy
 * 已消失，我们的守卫行却还在（投影尚未重算）——那一次请求同时带着
 * 「do not start executing」和批准通知的「execute step 1 now」，
 * system prompt 权重更高，正好复现本插件要修的 bug。
 *
 * 两个写入口互为冗余：
 * - `session/event` 的 plan/mode（覆盖用户手动切换）—— 事件路由不保证一定送达
 * - `tools/post-execute` 的批准结果（覆盖 exit_plan_mode）—— 已实测必定送达
 */
const livePlanActive = new WeakMap()

/** 待注入的批准通知（按 session 记一次）；post-execute 标记，pre-step 注入。 */
const pendingApproval = new WeakMap()

/** @param {unknown} session @param {boolean} active */
function markPlanActive(session, active) {
  if (session === null || typeof session !== 'object') return
  livePlanActive.set(/** @type {object} */ (session), active === true)
}

/**
 * 从一次 execution 里取会话对象（用于把「刚批准」写进实时镜像）。
 * @param {unknown} exec
 * @returns {unknown}
 */
function agentSessionOf(exec) {
  if (exec === null || typeof exec !== 'object') return undefined
  const agent = /** @type {{ agent?: unknown }} */ (exec).agent
  if (agent === null || typeof agent !== 'object') return undefined
  return /** @type {{ session?: unknown }} */ (agent).session
}

/** @param {unknown} error */
function message(error) {
  if (error === null || typeof error !== 'object') return String(error)
  const e = /** @type {{ message?: unknown }} */ (error)
  return typeof e.message === 'string' ? e.message : String(error)
}

/**
 * 宿主侧强制：run_code 内嵌套的 exit_plan_mode 返回 approved=true 时，
 * 把「已批准，执行计划」作为 notice 送到模型下一步。
 * 只监听不拦截：非目标调用一律 next()；命中时先 next() 再并入上下文，
 * 从而保留下游 block/replace 语义。
 * @param {Record<string, unknown>} ctx
 */
export function installApprovalNotice(ctx) {
  const seen = new WeakSet()
  try {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      if (noticeDisabled()) return next()
      if (!isFeatureOn('approvalNotice')) return next()
      if (!isNestedExitCall(exec) || !isApproval(result)) return next()
      const downstream = await next()
      if (exec !== null && typeof exec === 'object') {
        if (seen.has(/** @type {object} */ (exec))) return downstream
        seen.add(/** @type {object} */ (exec))
      }
      // 批准即退出：立刻标记为不激活，免得守卫行拖到投影刷新才消失。
      // exec.agent.session 取不到也无妨——session/event 那条路会兜住。
      const session = agentSessionOf(exec)
      markPlanActive(session, false)
      if (session !== null && typeof session === 'object') pendingApproval.set(/** @type {object} */ (session), true)
      return downstream
    })
  } catch (error) {
    ctx.logger.warn('plan-strict: approval notice listener not installed: ' + message(error))
  }
}

/**
 * 通道 C：计划模式激活时，在 plan 政策段之后补一行优先级裁决。
 *
 * 只看当前投影的 plan.active，不需要历史追踪——这是与已删除的通道 B 最大的区别：
 * B 要记住「曾进入过」才说话，C 只关心「此刻在不在」。
 * 不读 ctx.planMode（它在 isolate 组里，组外解析到另一 realm）。
 * @param {Record<string, unknown>} ctx
 */
export function installPlanGuard(ctx) {
  /**
   * 实时镜像：plan/mode 事件一到就更新，优先于投影读取。
   *
   * 为什么需要它：实测发现 sessionProjections 的 plan 投影有刷新延迟。
   * 批准退出时 `plan/mode active=false` 在 06:11:01.919 发出，13ms 后的请求里
   * 官方 policy 已消失（官方读实时状态机），我们的守卫行却还在（投影还没重算）。
   * 后果极严重：那一次请求同时带着「do not start executing」和批准通知的
   * 「execute step 1 now」，system prompt 权重更高，正好复现本插件要修的 bug。
   *
   * 投影仍是必要的兜底：插件加载时会话可能已经在计划模式里，
   * 那时 WeakMap 为空，只能靠投影取初值。
   */
  try {
    ctx.on('session/event', (session, event) => {
      if (event === null || typeof event !== 'object') return
      const e = /** @type {{ type?: unknown, data?: unknown }} */ (event)
      if (e.type !== 'plan/mode') return
      const data = /** @type {{ active?: unknown }} */ (e.data)
      if (data === null || typeof data !== 'object') return
      markPlanActive(session, data.active === true)
    }, { global: true })
  } catch (error) {
    ctx.logger.warn('plan-strict: plan/mode listener not installed: ' + message(error))
  }
  try {
    ctx.inject(['systemPrompt'], (scope) => scope.systemPrompt.section({
      name: 'plan-strict:plan-guard',
      order: scope.systemPrompt.getSectionOrder('PLAN_POLICY') + PLAN_GUARD_OFFSET,
      text: (context) => {
        try {
          if (!isFeatureOn('planGuard')) return ''
          const agent = context === null || typeof context !== 'object' ? undefined : /** @type {{ agent?: unknown }} */ (context).agent
          if (agent === undefined || agent === null || typeof agent !== 'object') return ''
          const session = /** @type {{ session?: unknown }} */ (agent).session
          if (session === undefined || session === null || typeof session !== 'object') return ''
          // 优先实时镜像（无延迟）；没有再回落投影（插件加载时已在计划模式的场景）
          if (livePlanActive.has(/** @type {object} */ (session))) {
            return livePlanActive.get(/** @type {object} */ (session)) === true ? PLAN_GUARD_TEXT : ''
          }
          const projections = ctx.get('sessionProjections')
          if (projections === undefined || projections === null) return ''
          // DSH 0.3.0-rc.4 起 snapshot() 标记 @deprecated，推荐 getProjections(session, keys)；
          // 旧宿主（rc.1 等）只有 snapshot()。两者返回形状相同，优先新 API，缺失时回落旧 API。
          const reader = /** @type {{ getProjections?: (s: unknown, keys?: string[]) => unknown, snapshot?: (s: unknown, keys?: string[]) => unknown }} */ (projections)
          const snap = typeof reader.getProjections === 'function'
            ? reader.getProjections(session, ['plan'])
            : typeof reader.snapshot === 'function' ? reader.snapshot(session, ['plan']) : undefined
          const values = snap !== null && typeof snap === 'object' ? /** @type {{ values?: Record<string, unknown> }} */ (snap).values : undefined
          const plan = values === undefined ? undefined : values.plan
          if (plan === undefined || plan === null || typeof plan !== 'object') return ''
          const active = /** @type {{ active?: unknown }} */ (plan).active
          return active === true ? PLAN_GUARD_TEXT : ''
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
 * 通道 A 的投递口：下一次 pre-step 把批准通知 prepend 进请求。
 * dsh-prime-memory@0.31.0 的做法（dist/hooks/skill-recall.js:90-94）。
 *
 * 为什么走 `decision.messages` 而不是 `agent.inject()` / `followup()`：
 * 宿主按「是否被 inbox next-turn claim」决定这条消息的呈现（dsh-client-ui-chat
 * message.ts:108-111,144-157）——
 *   agent.inject / followup → 进 claim → waking=true  → 'turn-trigger' 节点
 *   pre-step messages      → 不进 claim → waking=false → 'context' 折叠行
 * 我们要的是后者：标题「上下文注入」，折叠态显示 `plugin:plan-strict` + summary，
 * 展开才是通知全文。实测 lab2 UI 证实（run/ui-verified.json）。
 *
 * prepend 而非 append（官方 plan-mode 用 append）：让通知排在 runtime-context /
 * skill-catalog 等快照之前，模型先读到「计划已批准、现在执行」。
 * @param {Record<string, unknown>} ctx
 */
export function installApprovalInjection(ctx) {
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (noticeDisabled()) return decision
        if (!isFeatureOn('approvalNotice')) return decision
        const agent = payload !== null && typeof payload === 'object' ? /** @type {{ agent?: unknown }} */ (payload).agent : undefined
        const session = agent !== null && typeof agent === 'object' ? /** @type {{ session?: unknown }} */ (agent).session : undefined
        if (session === undefined || session === null || typeof session !== 'object') return decision
        const key = /** @type {object} */ (session)
        if (!pendingApproval.has(key)) return decision
        pendingApproval.delete(key)
        const messages = Array.isArray(/** @type {{messages?: unknown}} */ (decision).messages)
          ? /** @type {{messages: unknown[]}} */ (decision).messages
          : []
        return { ...decision, kind: 'enter', messages: [createNotice(), ...messages] }
      } catch (error) {
        ctx.logger.warn('plan-strict: approval injection failed: ' + message(error))
        return decision
      }
    })
  } catch (error) {
    ctx.logger.warn('plan-strict: pre-step listener not installed: ' + message(error))
  }
}
