// dsh-plan-strict: 两个宿主侧安装器（零宿主 import，便于脱离 cordis 单测）
// - installApprovalNotice: 批准结果 → 模型下一步上下文
// - installPlanStatus:     计划模式已退出的状态行
import { createNotice, isApproval, isNestedExitCall, mergeDecision, noticeDisabled } from './approval-notice.js'
import { readFeatures } from './detect.js'

/**
 * 运行时开关：每次调用都读一次 state.json，让设置页的勾选即时生效，
 * 不必重启宿主。读失败按"开"处理（功能缺失比多一条提示代价更大）。
 * @param {'approvalNotice' | 'planStatus'} name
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

/** 计划模式已退出的状态行：仅在「曾进入 + 当前非激活」时输出。 */
export const PLAN_STATUS_TEXT
  = 'Plan mode is inactive for this session. If exit_plan_mode returned approved=true, execute the plan now; '
  + 'if you never saw an approval result, the plan is still unapproved.'

/** 状态行在 system prompt 里的位置：紧跟在 plan 政策段之后。 */
export const PLAN_STATUS_OFFSET = 1

/** @param {unknown} error */
function message(error) {
  if (error === null || typeof error !== 'object') return String(error)
  const e = /** @type {{ message?: unknown }} */ (error)
  return typeof e.message === 'string' ? e.message : String(error)
}

/**
 * 宿主侧强制：run_code 内嵌套的 exit_plan_mode 返回 approved=true 时，
 * 把「已批准，立即执行」作为 plugin-sourced notice 送到模型下一步。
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
      try {
        return mergeDecision(downstream, createNotice())
      } catch (error) {
        ctx.logger.warn('plan-strict: approval notice failed: ' + message(error))
        return downstream
      }
    })
  } catch (error) {
    ctx.logger.warn('plan-strict: approval notice listener not installed: ' + message(error))
  }
}

/**
 * 计划状态行：折叠 plan/mode 记住「本会话曾进入计划模式」，
 * 当投影显示当前非激活时，在 plan 政策段之后补一行状态提示。
 * 不读 ctx.planMode（它在 isolate 组里，组外解析到另一 realm）。
 * @param {Record<string, unknown>} ctx
 */
export function installPlanStatus(ctx) {
  const entered = new WeakSet()
  try {
    ctx.on('session/event', (session, event) => {
      if (event === null || typeof event !== 'object') return
      const e = /** @type {{ type?: unknown, data?: unknown }} */ (event)
      if (e.type !== 'plan/mode') return
      const data = /** @type {{ active?: unknown }} */ (e.data)
      if (data && data.active === true && session !== null && typeof session === 'object') entered.add(/** @type {object} */ (session))
    }, { global: true })
  } catch (error) {
    ctx.logger.warn('plan-strict: plan/mode observer not installed: ' + message(error))
    return
  }
  try {
    ctx.inject(['systemPrompt'], (scope) => scope.systemPrompt.section({
      name: 'plan-strict:status',
      order: scope.systemPrompt.getSectionOrder('PLAN_POLICY') + PLAN_STATUS_OFFSET,
      text: (context) => {
        try {
          if (!isFeatureOn('planStatus')) return ''
          const agent = context === null || typeof context !== 'object' ? undefined : /** @type {{ agent?: unknown }} */ (context).agent
          if (agent === undefined || agent === null || typeof agent !== 'object') return ''
          const session = /** @type {{ session?: unknown }} */ (agent).session
          if (session === undefined || session === null || typeof session !== 'object') return ''
          if (!entered.has(/** @type {object} */ (session))) return ''
          const projections = ctx.get('sessionProjections')
          if (projections === undefined || projections === null) return ''
          const snapshot = /** @type {{ snapshot: (s: unknown, keys?: string[]) => unknown }} */ (projections).snapshot(session, ['plan'])
          const values = snapshot !== null && typeof snapshot === 'object' ? /** @type {{ values?: Record<string, unknown> }} */ (snapshot).values : undefined
          const plan = values === undefined ? undefined : values.plan
          if (plan === undefined || plan === null || typeof plan !== 'object') return ''
          const active = /** @type {{ active?: unknown }} */ (plan).active
          return active === true ? '' : PLAN_STATUS_TEXT
        } catch (error) {
          ctx.logger.warn('plan-strict: plan status section failed: ' + message(error))
          return ''
        }
      },
    }))
  } catch (error) {
    ctx.logger.warn('plan-strict: plan status section not installed: ' + message(error))
  }
}
