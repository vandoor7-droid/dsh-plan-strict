// 手术内核：判态 + 三处句子替换 + 原子写 + 回读校验
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
function planSurgery(file, before, target) {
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
  return { ok: true, file, changed: true, changes: res.changes, before: beforeState.state, after: afterState.state, text: res.text };
}


export function surgery(file, target) {
  return executeSurgery([file], target).results[0];
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function snapshot(file, io) {
  const stat = io.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("target is not a regular single-link file");
  const bytes = io.readFileSync(file);
  const after = io.lstatSync(file, { bigint: true });
  if (!sameIdentity(stat, after)) throw new Error("target changed during read");
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("invalid UTF-8");
  return { file, stat, bytes, text };
}

function writable(file, stat, io) {
  const dir = path.dirname(file);
  // Access checks alone can report true for elevated users even on a read-only file.
  if ((stat.mode & 0o222n) === 0n || (io.statSync(dir, { bigint: true }).mode & 0o222n) === 0n) throw new Error("target or parent is read-only");
  io.accessSync(file, fs.constants.W_OK);
  io.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
}

function unchanged(saved, io) {
  const current = snapshot(saved.file, io);
  return sameIdentity(saved.stat, current.stat) && saved.bytes.equals(current.bytes);
}

/** Read-only complete group diagnosis; no target or state writes. */
export function inspectTargets(files, { io = fs } = {}) {
  const entries = [];
  for (const file of files) {
    let saved;
    try { saved = snapshot(file, io); }
    catch (e) { entries.push({ row: { file, state: e.code === "ENOENT" ? "missing" : "unreadable", reason: "io_error", message: e.message } }); continue; }
    const state = detectState(saved.text);
    const row = { file, ...state };
    if (!["strict", "soft"].includes(state.state) || !isComplete(state, state.state === "strict" ? "official" : "soft")) {
      row.reason = "anchor_mismatch";
    } else {
      try { writable(file, saved.stat, io); }
      catch (e) { row.reason = "not_writable"; row.message = e.message; }
    }
    entries.push({ saved, row });
  }
  const rows = entries.map(e => e.row);
  if (rows.length === 0) return { ok: false, runtimeValid: false, reason: "targets-missing", rows, entries };
  // Writable access is independent of anchor integrity: a coherent read-only
  // group may still support the existing runtime notifications/guard. A mixed
  // group is invalid even when an individual file also has a write error.
  const anchorsValid = rows.every(r => !r.reason || r.reason === "not_writable");
  const mixed = anchorsValid && new Set(rows.map(r => r.state)).size > 1;
  if (mixed) return {
    ok: false, runtimeValid: false, reason: "group_mixed",
    rows: rows.map(r => ({ ...r, reason: r.reason || "group_mixed", groupMixed: true })), entries,
  };
  if (rows.some(r => r.reason)) return { ok: false, runtimeValid: anchorsValid, reason: "target-invalid", rows, entries };
  return { ok: true, runtimeValid: true, rows, entries };
}

function stage(file, bytes, mode, io, stages) {
  const temp = file + ".plan-strict-" + randomUUID() + ".tmp";
  const fd = io.openSync(temp, "wx", Number(mode & 0o777n));
  stages.add(temp);
  try { io.writeFileSync(fd, bytes); io.fchmodSync(fd, Number(mode & 0o777n)); io.fsyncSync(fd); }
  finally { io.closeSync(fd); }
  const staged = snapshot(temp, io);
  if (!staged.bytes.equals(bytes)) throw new Error("tmp roundtrip mismatch: " + temp);
  return staged;
}

/**
 * Preflight every target before touching any, stage all replacements, then commit.
 * On failure restore only files still matching the content and identity written by this operation.
 * Portable rename has no compare-and-swap: a non-cooperating writer can race the final check.
 * No claim of crash-durable or cross-process atomicity is made.
 */
export function executeSurgery(files, target, { io = fs, persist, prepare } = {}) {
  if (!["strict", "soft"].includes(target)) return { ok: false, reason: "invalid_target", results: [] };
  const check = inspectTargets(files, { io });
  if (!check.ok) return { ok: false, reason: check.reason, results: check.rows.map(r => ({ ...r, ok: false, reason: r.reason || "group_refused", incomplete: ["strict", "soft"].includes(r.state) && !isComplete(r, r.state === "strict" ? "official" : "soft") || undefined })) };
  const plans = check.entries.map(({ saved }) => ({ saved, result: planSurgery(saved.file, saved.text, target) }));
  if (plans.some(p => !p.result.ok)) return { ok: false, reason: "group_refused", results: plans.map(({ result: { text, ...r } }) => ({ ...r, ok: false, changed: false, reason: r.reason || "group_refused" })) };
  const stages = new Set();
  const committed = [];
  const recovery = [];
  let phase = "prepare";
  let prepared;
  let currentFile;
  try {
    if (prepare) prepared = prepare();
    phase = "stage";
    for (const p of plans) {
      currentFile = p.saved.file;
      if (p.result.changed) p.staged = stage(currentFile, Buffer.from(p.result.text, "utf8"), p.saved.stat.mode, io, stages);
    }
    phase = "precommit";
    for (const p of plans) {
      currentFile = p.saved.file;
      if (!unchanged(p.saved, io)) throw new Error("target changed after preflight");
    }
    phase = "commit";
    for (const p of plans) {
      currentFile = p.saved.file;
      if (!unchanged(p.saved, io)) throw new Error("target changed before commit");
      if (!p.staged) continue;
      io.renameSync(p.staged.file, currentFile);
      stages.delete(p.staged.file);
      // The rename may alter ctime; use the original staged inode and bytes to pin our own result.
      committed.push(p);
      p.written = snapshot(currentFile, io);
      if (p.written.stat.dev !== p.staged.stat.dev || p.written.stat.ino !== p.staged.stat.ino || !p.written.bytes.equals(p.staged.bytes)) {
        p.written = undefined;
        throw new Error("target changed immediately after commit");
      }
    }
    phase = "verify";
    for (const p of plans) {
      currentFile = p.saved.file;
      if (!unchanged(p.written || p.saved, io)) throw new Error("target changed before verification");
    }
    phase = "persist";
    currentFile = undefined;
    if (prepared) prepared.commit();
    if (persist) persist();
    return { ok: true, results: plans.map(({ result: { text, ...r } }) => r) };
  } catch (e) {
    for (const p of committed.reverse()) {
      const file = p.saved.file;
      try {
        if (!p.written || !unchanged(p.written, io)) { recovery.push({ file, status: "external_change_preserved" }); continue; }
        const restored = stage(file, p.saved.bytes, p.saved.stat.mode, io, stages);
        if (!unchanged(p.written, io)) { recovery.push({ file, status: "external_change_preserved" }); continue; }
        io.renameSync(restored.file, file);
        stages.delete(restored.file);
        const back = snapshot(file, io);
        if (!back.bytes.equals(p.saved.bytes)) { recovery.push({ file, status: "rollback_failed", message: "restored bytes no longer match" }); continue; }
        recovery.push({ file, status: "rolled_back" });
      } catch (error) { recovery.push({ file, status: "rollback_failed", message: error.message }); }
    }
    return { ok: false, reason: "transaction_failed", phase, file: currentFile, message: e.message, recovery,
      results: plans.map(({ saved, result }) => ({ ok: false, file: saved.file, state: result.before || result.state, reason: saved.file === currentFile ? "io_error" : "group_refused" })) };
  } finally {
    prepared?.abort();
    for (const temp of stages) { try { io.unlinkSync(temp); } catch { /* best-effort cleanup */ } }
  }
}
