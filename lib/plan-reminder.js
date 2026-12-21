// dsh-plan-strict: 计划模式动态提醒（0.1.11 新增）
// 纯函数、零宿主 import，便于脱离 cordis 单测。
//
// 两种形式（都只在 agent/pre-step 边界生效，没有后台定时器）：
//  A. 用户消息后即时：claimed 里每条 source.kind==='user' 的消息后紧跟一条提醒；
//  B. 运行中定时：按轮计时，首条 90s，之后每 180s 一条，不限次数。
//
// 频率依据（2026-12-21 实测）：
//   b679 turn147 用户消息→首次写盘 157.189s
//   f443 turn12 用户消息→首次写盘 655.920s
//   首条取移动端 dsh-mobile-plugin narration 的 90s，后续凑整 180s。

import { randomUUID } from 'node:crypto'

/** timed 首条门槛（同移动端 narration 的 NARRATION_FIRST_MS）。 */
export const PLAN_TIMED_FIRST_MS = 90_000

/** timed 第二条起的间隔（用户凑整：180 秒）。 */
export const PLAN_TIMED_INTERVAL_MS = 180_000

/** 宿主 v4 扁平 plugin:<name>，与 dsh-prime-memory 的 plugin:memory 同款。 */
export const REMINDER_SOURCE_KIND = 'plugin:plan-strict'

/** sections 名：与宿主 ContextFormed.sections[].name 一致。 */
export const REMINDER_SECTION_NAME = 'plan-strict:plan-reminder'

/**
 * 提醒正文：绑定 turn/step 快照、明确 live 非静态、退出/批准语义。
 * @param {unknown} turn
 * @param {unknown} step
 */
export function PLAN_REMINDER_TEXT(turn, step) {
  const t = String(turn)
  const s = String(step)
  return 'Plan mode is ACTIVE at turn ' + t + ', step ' + s + ' '
    + '(live host state, not a static leftover; this reminder is sent while plan mode is active '
    + 'and a later approval or mode switch supersedes it). '
    + 'Until exit_plan_mode returns approved=true: only read-only exploration and planning. '
    + 'Do not edit or write files, change configuration, run mutating commands or formatters, commit, or implement. '
    + "A user's conversational agreement or the availability of tools is not approval. "
    + 'If you are about to modify anything, stop and call exit_plan_mode with your plan instead.'
}

/**
 * 构造一条 plugin-sourced user 消息；form:'snapshot' + sections（ContextFormed）。
 * @param {unknown} turn
 * @param {unknown} step
 */
export function createPlanReminder(turn, step) {
  const inner = PLAN_REMINDER_TEXT(turn, step)
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>\n' + inner + '\n</system-reminder>' }],
    source: {
      kind: REMINDER_SOURCE_KIND,
      form: 'snapshot',
      sections: [{ name: REMINDER_SECTION_NAME, text: inner }],
    },
  }
}

/**
 * 从 claimed 里取用户发送的消息（source.kind === 'user'）。
 * 不认 plugin:memory / time-context / runtime-context / 其他插件注入。
 * @param {unknown} messages
 */
export function claimedUserMessages(messages) {
  if (!Array.isArray(messages)) return []
  return messages.filter((m) => {
    if (m === null || typeof m !== 'object') return false
    const src = /** @type {{ source?: { kind?: unknown } }} */ (m).source
    return src !== null && typeof src === 'object' && src.kind === 'user'
  })
}

/**
 * 在 messages 中，对每一条属于 claimedUserMessages 的消息，紧跟其后插一条 makeReminder()。
 * 按对象身份与 id 双重匹配；返回新数组，其它消息顺序不变；找不到匹配不插。
 * @param {unknown} messages
 * @param {Array<Record<string, unknown>>} claimedUser
 * @param {() => Record<string, unknown>} makeReminder
 */
export function insertAfterUserMessages(messages, claimedUser, makeReminder) {
  if (!Array.isArray(messages)) return []
  const byRef = new Set(claimedUser)
  const byId = new Set(claimedUser.map((m) => (m && typeof m.id === 'string' ? m.id : undefined)).filter((id) => id !== undefined))
  const out = []
  for (const m of messages) {
    out.push(m)
    if (byRef.has(m) || (m !== null && typeof m === 'object' && typeof m.id === 'string' && byId.has(m.id))) {
      out.push(makeReminder())
    }
  }
  return out
}

/**
 * 初始化 timed 状态：新 session / 新轮 / 重新激活。
 * @param {unknown} turn
 * @param {number} now
 */
export function initialTimedState(turn, now) {
  return { turn, lastAt: now, timedCount: 0 }
}

/**
 * timed 门槛：首条 90s，之后每 180s。
 * @param {number} timedCount
 */
export function timedThresholdMs(timedCount) {
  return timedCount === 0 ? PLAN_TIMED_FIRST_MS : PLAN_TIMED_INTERVAL_MS
}

/**
 * timed 是否到期：距 lastAt ≥ 当前门槛。
 * @param {{ lastAt: number, timedCount: number }} state
 * @param {number} now
 */
export function isTimedDue(state, now) {
  if (state === null || typeof state !== 'object') return false
  return now - state.lastAt >= timedThresholdMs(state.timedCount)
}

/**
 * 发一条 timed 后：lastAt = now，timedCount+1（无上限）。
 * @param {{ turn: unknown, lastAt: number, timedCount: number }} state
 * @param {number} now
 */
export function afterTimed(state, now) {
  return { ...state, lastAt: now, timedCount: state.timedCount + 1 }
}

/**
 * 即时提醒或新轮后的重置：回到首条 90s 阶段。
 * @param {unknown} turn
 * @param {number} now
 */
export function resetTimed(turn, now) {
  return { turn, lastAt: now, timedCount: 0 }
}