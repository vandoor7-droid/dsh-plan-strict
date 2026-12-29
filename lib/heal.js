// 启动自愈：期望态 vs 磁盘态对齐（无 cordis 依赖）
import fs from "node:fs";
import { targetFiles } from "./snapshots.js";
import { detectState, isComplete, surgery } from "./strict-core.js";
import { readStateFile } from "./detect.js";

/**
 * 对齐所有目标文件到期望态；返回实际修复清单。
 * refused 收集被 surgery() 拒绝的文件（如单句漂移），便于状态页/日志暴露问题。
 */
export function selfHeal(aiBase) {
  const state = readStateFile();
  if (!state || typeof state.strict !== "boolean" || !aiBase) return { healed: [], refused: [], skipped: "no-expected-state" };
  const target = state.strict ? "strict" : "soft";
  const targetKey = state.strict ? "official" : "soft";
  const healed = [];
  const refused = [];
  const files = targetFiles(aiBase);
  // Preflight required paths before any surgery. Missing/invalid active targets
  // are not an approved retirement and must not leave a partially rewritten set.
  for (const f of files) {
    try { fs.readFileSync(f, "utf8"); }
    catch { refused.push({ file: f.split(/[\\/]/).pop(), reason: "io_error", state: "missing" }); }
  }
  if (refused.length) return { healed, refused };
  for (const f of files) {
    try {
      const cur = detectState(fs.readFileSync(f, "utf8"));
      if (cur.state === target) {
        // 已是对期望态但缺锚点：不改写，但要暴露出来
        if (!isComplete(cur, targetKey)) refused.push({ file: f.split(/[\\/]/).pop(), reason: "anchor_mismatch", state: cur.state });
        continue;
      }
      if (cur.state === "unknown" || cur.state === "mixed") continue;
      const r = surgery(f, target);
      if (r.ok && r.changed) healed.push({ file: f.split(/[\\/]/).pop(), from: cur.state, to: target });
      else if (!r.ok) refused.push({ file: f.split(/[\\/]/).pop(), reason: r.reason, state: cur.state });
    } catch { refused.push({ file: f.split(/[\\/]/).pop(), reason: "io_error", state: "missing" }); }
  }
  return { healed, refused };
}
