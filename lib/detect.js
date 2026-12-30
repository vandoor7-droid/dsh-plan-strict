// 环境探测（无 cordis 依赖，可独立烟测）
import fs from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { targetFiles } from "./snapshots.js";
import { detectState } from "./strict-core.js";

export function findDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

function aiBaseCacheFile() {
  return path.join(findDshHome(), "dsh-plan-strict", "ai-base.json");
}

export function writeAiBaseCache(aiBase) {
  try {
    fs.mkdirSync(path.dirname(aiBaseCacheFile()), { recursive: true });
    fs.writeFileSync(aiBaseCacheFile(), JSON.stringify({ aiBase, updatedAt: new Date().toISOString() }), "utf8");
  } catch { /* best-effort */ }
}

function looksLikeAiBase(c) {
  try { return fs.statSync(path.join(c, "dsh-base", "cordis.patch.yml")).isFile(); } catch { return false; }
}

/** 宿主 @deepseek-ai 根探测：env 显式覆盖 > 宿主缓存 > execPath 推导(Electron) > DSH_APP > DSH_BASE(两种形态) > 常见安装位 */
export function detectAiBase() {
  if (process.env.PLAN_STRICT_AIBASE) return process.env.PLAN_STRICT_AIBASE;
  try {
    const cached = JSON.parse(fs.readFileSync(aiBaseCacheFile(), "utf8"));
    if (cached && typeof cached.aiBase === "string" && looksLikeAiBase(cached.aiBase)) return cached.aiBase;
  } catch { /* no cache */ }
  const candidates = [];
  try { candidates.push(path.join(path.dirname(process.execPath), "resources", "app", "dsh", "node_modules", "@deepseek-ai")); } catch { /* ignore */ }
  if (process.env.DSH_APP) candidates.push(path.join(process.env.DSH_APP, "resources", "app", "dsh", "node_modules", "@deepseek-ai"));
  if (process.env.DSH_BASE) {
    candidates.push(path.join(process.env.DSH_BASE, "node_modules", "@deepseek-ai"));
    candidates.push(path.join(process.env.DSH_BASE, "..", "node_modules", "@deepseek-ai"));
  }
  for (const root of ["C:\\Program Files\\DeepSeek Harness", "C:\\Program Files (x86)\\DeepSeek Harness", path.join(process.env.LOCALAPPDATA || "", "Programs", "DeepSeek Harness")]) {
    candidates.push(path.join(root, "resources", "app", "dsh", "node_modules", "@deepseek-ai"));
  }
  for (const c of candidates) {
    if (looksLikeAiBase(c)) return c;
  }
  return null;
}

/** 破甲前置检测：
 *  installed = #63 已打（软化标记在）或本组件已操作过（期望态存在）。
 *  纯净官方态（#63 未打且无期望态）→ 惰性（patch-63-not-applied）。 */
export function detectPurgeEnvironment(aiBase) {
  if (!aiBase) return { installed: false, reason: "host-not-located" };
  const files = targetFiles(aiBase);
  let soft = 0;
  let official = 0;
  let present = 0;
  for (const f of files) {
    let text = "";
    try { text = fs.readFileSync(f, "utf8"); present++; } catch { continue; }
    const st = detectState(text);
    soft += st.soft;
    official += st.official;
  }
  if (present !== files.length) return { installed: false, reason: "targets-missing", present, soft, official };
  const operated = typeof readStateFile()?.strict === "boolean";
  const installed = soft > 0 || operated;
  return { installed, present, soft, official, reason: installed ? undefined : "patch-63-not-applied" };
}

export function readStateFile() {
  try {
    const raw = fs.readFileSync(path.join(findDshHome(), "dsh-plan-strict", "state.json"), "utf8");
    // 外部编辑器（如 PowerShell Set-Content -Encoding UTF8）会写 BOM，JSON.parse 会直接失败。
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch { return null; }
}

export function writeStateFile(state) {
  const dir = path.join(findDshHome(), "dsh-plan-strict");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "state.json");
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, file);
}

// Stage the expected state before touching host targets; compare the old state at
// commit to avoid overwriting an unrelated feature write made during the transaction.
export function prepareExpectedStrict(strict) {
  const dir = path.join(findDshHome(), "dsh-plan-strict");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "state.json");
  const old = () => {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o222)) throw new Error("state file is not a writable regular file");
      fs.accessSync(file, fs.constants.W_OK);
      return { bytes: fs.readFileSync(file), stat };
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  const prior = old();
  if (!(fs.statSync(dir).mode & 0o222)) throw new Error("state directory is read-only");
  let previous = {};
  if (prior) previous = JSON.parse(prior.bytes.toString("utf8").replace(/^\uFEFF/, ""));
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) throw new Error("state.json is not an object");
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...previous, strict, updatedAt: new Date().toISOString() }), { encoding: "utf8", flag: "wx", mode: prior ? prior.stat.mode & 0o777 : 0o600 });
    if (prior) fs.chmodSync(temp, prior.stat.mode & 0o777);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch {}
    throw e;
  }
  return {
    commit() {
      const current = old();
      if (!!current !== !!prior || (prior && (!prior.bytes.equals(current.bytes) || prior.stat.ino !== current.stat.ino || prior.stat.dev !== current.stat.dev || prior.stat.mtimeMs !== current.stat.mtimeMs || prior.stat.ctimeMs !== current.stat.ctimeMs))) throw new Error("state.json changed after preflight");
      fs.renameSync(temp, file);
    },
    abort() { try { fs.unlinkSync(temp); } catch {} },
  };
}

// Persist the strict/soft selection without resetting independent live feature switches.
export function writeExpectedStrict(strict) {
  writeStateFile({ ...(readStateFile() || {}), strict, updatedAt: new Date().toISOString() });
}

/** 三个运行时功能的默认值：都开。 */
export const DEFAULT_FEATURES = { approvalNotice: true, planGuard: true, planReminder: true };

/**
 * 读取功能开关，缺字段一律按默认值补齐（老 state.json 里没有这些键）。
 * 注意：v0.1.3 把 planStatus 改名 planGuard——老键会被忽略，回落到默认值「开」。
 * @returns {{ approvalNotice: boolean, planGuard: boolean, planReminder: boolean }}
 */
export function readFeatures() {
  const state = readStateFile();
  const src = state && typeof state === "object" && state.features && typeof state.features === "object" ? state.features : {};
  return {
    approvalNotice: typeof src.approvalNotice === "boolean" ? src.approvalNotice : DEFAULT_FEATURES.approvalNotice,
    planGuard: typeof src.planGuard === "boolean" ? src.planGuard : DEFAULT_FEATURES.planGuard,
    planReminder: typeof src.planReminder === "boolean" ? src.planReminder : DEFAULT_FEATURES.planReminder,
  };
}

/**
 * 只更新功能开关，保留 state.json 里其它字段（strict / updatedAt）。
 * @param {{ approvalNotice?: boolean, planGuard?: boolean, planReminder?: boolean }} patch
 * @returns 合并后的功能开关
 */
export function writeFeatures(patch) {
  const state = readStateFile() || {};
  const current = readFeatures();
  const next = {
    approvalNotice: typeof patch.approvalNotice === "boolean" ? patch.approvalNotice : current.approvalNotice,
    planGuard: typeof patch.planGuard === "boolean" ? patch.planGuard : current.planGuard,
    planReminder: typeof patch.planReminder === "boolean" ? patch.planReminder : current.planReminder,
  };
  writeStateFile({ ...state, features: next, featuresUpdatedAt: new Date().toISOString() });
  return next;
}
