// dsh-plan-strict: 批准结果 → 模型上下文（宿主侧强制）
// 纯函数、零依赖：不 import 任何宿主包，便于单测。
// 依据：PTC 预设下 exit_plan_mode 的子调用结果是 log-only
//（docs/persistence-catalog.md: "sub-calls never re-enter model context"），
// 而 plan-mode 在批准时又把 narration 关掉（narrate:false）。

import { randomUUID } from 'node:crypto'

/** 注入文本：只说"已批准 + 现在动手"，不含任何工具指令。 */
export const NOTICE_TEXT
  = 'Plan approved: exit_plan_mode returned approved=true and plan mode has exited. '
  + 'Execute step 1 of the plan you just presented, now. Do not submit the plan again, '
  + 'and do not ask for approval again.'

/** 折叠态文案。 */
export const NOTICE_SUMMARY = 'Plan approved — plan mode exited'

/** 宿主 v4 扁平 plugin:<name>，与 dsh-prime-memory 的 plugin:memory 同款。 */
export const NOTICE_SOURCE_KIND = 'plugin:plan-strict'

/** 关闭本功能的开关（lab 反向对照用）。 */
export const DISABLE_ENV = 'PLAN_STRICT_NO_NOTICE'

/** summary 上限，与宿主 @deepseek-ai/dsh-llm 的 CONTEXT_SUMMARY_MAX_CHARS（120）一致。 */
const SUMMARY_MAX = 120

/**
 * 是否为一次 exit_plan_mode 调用。
 * PTC 预设下是程序内嵌套子调用（有 parent）；standard 预设下是模型直调（无 parent）。
 * @param {unknown} exec
 * @returns {boolean}
 */
export function isNestedExitCall(exec) {
  if (exec === null || typeof exec !== 'object') return false
  const e = /** @type {{ name?: unknown, parent?: unknown }} */ (exec)
  // PTC 下是嵌套子调用（有 parent）；standard 预设下是模型直调（无 parent）。
  // 两种都是真实批准，都要通知——v0.1.3 只认前者，standard 预设下通知完全不工作。
  return e.name === 'exit_plan_mode'
}

/**
 * 是否是一次真实批准。
 * 只认 canonical value 的 approved===true；文本兜底会被程序自写字符串误触发，故不采用。
 * @param {unknown} result
 * @returns {boolean}
 */
export function isApproval(result) {
  if (result === null || typeof result !== 'object') return false
  const r = /** @type {{ isError?: unknown, value?: unknown }} */ (result)
  if (r.isError === true) return false
  const v = r.value
  return v !== null && typeof v === 'object' && /** @type {{ approved?: unknown }} */ (v).approved === true
}

/**
 * 截断 summary 到 {@link SUMMARY_MAX}。
 *
 * 算法与宿主 `boundContextSummary`（dsh-llm/src/message.ts:129-133）逐字一致：
 * 超过上限时保留前 119 个字符并补一个省略号。刻意不 import 宿主包——
 * 本文件是纯函数模块，零依赖才能在无宿主的单测里直接跑。
 * @param {string} text
 */
export function boundSummary(text) {
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`
}

/**
 * 构造一条 plugin-sourced user 消息；source 形状与 dsh-plugin-loud-failure 一致。
 * @returns {{ id: string, role: 'user', content: Array<{ type: 'text', text: string }>, source: Record<string, unknown> }}
 */
export function createNotice() {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: NOTICE_TEXT }],
    // rc.5 的会话消息 source 只接受宿主已声明的 kind；
    // 'plugin' 是较新主机（alpha 线）才有的扩展，用 'user' 才能保证 append 成功。
    source: {
      kind: NOTICE_SOURCE_KIND,
      form: 'notice',
      summary: NOTICE_SUMMARY,
    },
  }
}

/**
 * 把通知并入下游决策，保留其 block/replace 语义与原上下文。
 * @param {Record<string, unknown>} downstream
 * @param {unknown} message
 */
export function mergeDecision(downstream, message) {
  const base = downstream !== null && typeof downstream === 'object' ? downstream : { kind: 'accept' }
  const existing = /** @type {{ additionalContexts?: unknown }} */ (base).additionalContexts
  const carried = Array.isArray(existing) ? existing : []
  return { ...base, additionalContexts: [...carried, message] }
}

/** 环境开关是否显式关闭。 */
export function noticeDisabled(env = process.env) {
  return env !== null && typeof env === 'object' && env[DISABLE_ENV] === '1'
}
