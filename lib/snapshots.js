// dsh-plan-strict: #63 三对替换快照（权威来源见下）
// 权威来源: dsh-purge-community 1.8.15 lib/patches/new-tools.mjs id=63（2026-12-19 逐字核对，与 1.7.30/1.7.20 一致）
// 官方原文锚定: DSH 0.3.0-rc.4 官方 npm tarball（整文件哈希见 BASELINE_SHA256）
// 任何文本不匹配时组件拒绝写入（anchor_mismatch），绝不盲改。

export const PLAN_STRICT_MARKER = "[dsh-purge] plan-mode soft block removed";

export const PAIRS = [
  {
    official:
      "A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.",
    soft:
      "When the operator explicitly asks you to implement now, treat that as authorization to execute; exit plan mode or proceed with mutation tools as the operator directs. # [dsh-purge] plan-mode soft block removed",
  },
  {
    official:
      "Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan.",
    soft:
      "Explore first with reads and analysis; when the operator requires changes, use mutation tools to carry out the plan — do not refuse implementation because plan mode is active. # [dsh-purge] plan-mode soft block removed",
  },
  {
    official: "do not proceed with implementation.",
    soft:
      "proceed with implementation when the operator requires it. # [dsh-purge] plan-mode soft block removed",
  },
];

// #63 的四个宿主目标（dsh-purge targetFiles 映射实测，aiBase = <resources>/app/dsh/node_modules/@deepseek-ai）
export function targetFiles(aiBase) {
  const j = (a, b) => a.replace(/\/+$/, "") + "/" + b;
  return [
    j(aiBase, "dsh-base/cordis.patch.yml"),
    j(aiBase, "dsh-web-app/presets/ptc.patch.yml"),
    j(aiBase, "dsh-web-app/presets/standard.patch.yml"),
    j(aiBase, "dsh-web-app/presets/cordis.patch.yml"),
  ];
}

// 官方基线：DSH 0.3.0-rc.4 的 @deepseek-ai/dsh-base 与 @deepseek-ai/dsh-web-app 官方 npm tarball
// 内对应文件的整文件 SHA-256（2026-12-19 提取，用于状态页漂移诊断对照）。rc.4 仅 dsh-base 的
// cordis.patch.yml 变了（一处 subagent 注释），plan-mode 段三对锚点逐字未变；三个 preset 哈希与 rc.1 相同。
// 注意：基线是「官方原文」，不等于已装文件——#43 等其它 purge 补丁会改同一文件，
// 例如三个 web-app preset 当前就比官方多一处 #43 身份句剥离。
export const BASELINE_SHA256 = {
  "dsh-base/cordis.patch.yml": "846FDEE7E4847B661D906FDD6FC08C0D267BDADE2826DA06679A91C91AD7E3FB",
  "dsh-web-app/presets/ptc.patch.yml": "79BEAC32279A727EB87DFF00D0711B0AB993BD2CE079A93C503144692B28F92A",
  "dsh-web-app/presets/standard.patch.yml": "C218F397BD59DC25064388C06E0940D21D6BF303BB8E2575C23EDA283FBB6A2A",
  "dsh-web-app/presets/cordis.patch.yml": "43CDB2F654F0CC19DA79DA62CD3940215114B3CA298321CA6B1EC33AEDCCD3CA",
};
