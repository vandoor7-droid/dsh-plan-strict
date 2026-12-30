// 启动自愈：期望态 vs 磁盘态对齐（无 cordis 依赖）
import path from "node:path";
import { targetFiles } from "./snapshots.js";
import { executeSurgery } from "./strict-core.js";
import { readStateFile } from "./detect.js";

export function selfHeal(aiBase) {
  const state = readStateFile();
  if (!state || typeof state.strict !== "boolean" || !aiBase) return { healed: [], refused: [], skipped: "no-expected-state" };
  const result = executeSurgery(targetFiles(aiBase), state.strict ? "strict" : "soft");
  if (!result.ok) {
    const failures = result.results.filter(r => r.reason !== "group_refused");
    return { healed: [], refused: failures.map(r => ({ ...r, file: path.basename(r.file) })), transaction: result };
  }
  return { healed: result.results.filter(r => r.changed).map(r => ({ file: path.basename(r.file), from: r.before, to: r.after })), refused: [], transaction: result };
}
