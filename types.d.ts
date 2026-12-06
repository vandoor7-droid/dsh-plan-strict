/**
 * dsh-plan-strict 的 producer-owned source kind 登记。
 *
 * 会话格式 v4 的 `MessageSourceMap` 是封闭联合（无 index signature、无 catch-all
 * `plugin` kind），每个生产者须在自己的模块里用 declaration merging 登记自有 kind，
 * 否则 `createUserMessage({ source })` 在类型层报 TS2345。本文件让
 * `plugin:plan-strict` + `form: 'notice'` 在类型层合法。
 *
 * 运行期不受影响：宿主 `createUserMessage` 不校验 source，`
 * `contextProducer` 的 default 分支把未知 kind 原样作为 producer label 显示。
 *
 * 渲染链（dsh-client-ui-chat）：
 *   message.ts:96        source.kind !== 'user' → context 节点（无 kind 白名单）
 *   event-projection.ts  contextForm: KNOWN_FORMS 含 'notice'
 *                        contextProducer: default → { role:'inject', label: kind }
 *   message.ts:144-157   waking ? 'turn-trigger' : 'context'
 *   ContextInjectionRow  标题 t('message.contextInjection')，折叠态显示 label + summary
 *
 * 注意 `agent.inject()` / `followup()` 会让消息进 inbox next-turn claim（waking=true）
 * 从而渲染成 `turn-trigger`；本插件走 `agent/pre-step` 的 `decision.messages`，
 * 不进 claim，因此落到 `context` 折叠行。
 */

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:plan-strict': {
      kind: 'plugin:plan-strict';
    } & import('@deepseek-ai/dsh-llm').ContextFormed;
  }
}

export {};
