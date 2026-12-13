// 手术内核：判态 + 三处句子替换 + 原子写 + 回读校验
import fs from "node:fs";
import { PAIRS } from "./snapshots.js";

function countOf(text, needle) {
  let n = 0;
  let i = text.indexOf(needle);
  while (i !== -1) { n++; i = text.indexOf(needle, i + needle.length); }
  return n;
}

/**
 * 判态: strict(全官方) / soft(全软化) / mixed(部分) / unknown(锚点都不在)。
 *
 * 注意：state 只回答「文本偏向哪一侧」，不保证三对锚点都在。
 * 单句漂移（宿主升级只改了三句中的一句）时，剩下两对仍会让 state 落在
 * strict/soft——完整性要另看 isComplete()，surgery() 据此拒绝。
 */
export function detectState(text) {
  const rows = PAIRS.map((p) => ({ official: countOf(text, p.official), soft: countOf(text, p.soft) }));
  const official = rows.reduce((n, r) => n + r.official, 0);
  const soft = rows.reduce((n, r) => n + r.soft, 0);
  let state = "unknown";
  if (soft > 0 && official > 0) state = "mixed";
  else if (soft > 0) state = "soft";
  else if (official > 0) state = "strict";
  return { state, official, soft, rows };
}

/**
 * 完整性：每一对锚点在指定一侧都至少命中一次。
 * 用 >= 1 而不是 === 1——同一句在宿主文件里出现多次仍属合法。
 * @param {{ rows: Array<{ official: number, soft: number }> }} state - detectState() 的结果
 * @param {"official" | "soft"} key - 检查哪一侧
 */
export function isComplete(state, key) {
  return state.rows.length > 0 && state.rows.every((r) => r[key] >= 1);
}

function rewrite(text, fromKey, toKey) {
  let out = text;
  const changes = [];
  for (const p of PAIRS) {
    const from = p[fromKey];
    const to = p[toKey];
    let n = 0;
    for (;;) {
      const i = out.indexOf(from);
      if (i === -1) break;
      out = out.slice(0, i) + to + out.slice(i + from.length);
      n++;
    }
    changes.push(n);
  }
  return { text: out, changes };
}

export function applyStrict(text) { return rewrite(text, "soft", "official"); }
export function applySoft(text) { return rewrite(text, "official", "soft"); }

/** 原子写: tmp -> 回读校验 -> rename */
export function writeFileAtomic(file, text) {
  const tmp = file + ".plan-strict.tmp";
  fs.writeFileSync(tmp, text, "utf8");
  const back = fs.readFileSync(tmp, "utf8");
  if (back !== text) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error("tmp roundtrip mismatch: " + tmp);
  }
  fs.renameSync(tmp, file);
}

/**
 * 单文件手术。target: "strict" | "soft"。锚点异常一律拒绝不改。
 *
 * 0.1.8 起要求三对锚点每对都命中，缺任何一对都报 anchor_mismatch——
 * 此前单句漂移会被放行（改写剩下两句后报成功，漂移那句原样留下）。
 */
export function surgery(file, target) {
  const before = fs.readFileSync(file, "utf8");
  const beforeState = detectState(before);
  if (beforeState.state === "unknown" || beforeState.state === "mixed") {
    return { ok: false, file, state: beforeState.state, reason: "anchor_mismatch" };
  }
  // 文件当前所处那一侧必须完整：三句都得在，缺一对就是漂移
  // （无论接下来是要改写还是本来就对齐，都不碰不完整的文件）
  const currentKey = beforeState.state === "strict" ? "official" : "soft";
  if (!isComplete(beforeState, currentKey)) {
    return { ok: false, file, state: beforeState.state, reason: "anchor_mismatch", incomplete: true };
  }
  if (beforeState.state === target) {
    return { ok: true, file, changed: false, state: beforeState.state };
  }
  const res = target === "strict" ? applyStrict(before) : applySoft(before);
  const afterState = detectState(res.text);
  // 目标侧必须完整，且锚点总数守恒
  if (afterState.state !== target || !isComplete(afterState, target === "strict" ? "official" : "soft") || afterState.soft + afterState.official !== beforeState.soft + beforeState.official) {
    return { ok: false, file, state: beforeState.state, after: afterState.state, reason: "post_rewrite_mismatch" };
  }
  if (res.text.charCodeAt(0) === 0xfeff) {
    return { ok: false, file, reason: "bom_introduced" };
  }
  writeFileAtomic(file, res.text);
  return { ok: true, file, changed: true, changes: res.changes, before: beforeState.state, after: afterState.state };
}
