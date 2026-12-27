import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PAIRS } from "../lib/snapshots.js";
import { applyStrict, applySoft, detectState } from "../lib/strict-core.js";
import { detectPurgeEnvironment, readStateFile, writeStateFile, writeFeatures } from "../lib/detect.js";
import { selfHeal } from "../lib/heal.js";

const official = ["head", PAIRS[0].official, "m", PAIRS[1].official, "t", PAIRS[2].official, "end"].join("\n");
const softText = ["head", PAIRS[0].soft, "m", PAIRS[1].soft, "t", PAIRS[2].soft, "end"].join("\n");

function fakeEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ps-home-"));
  const aiBase = fs.mkdtempSync(path.join(os.tmpdir(), "ps-aibase-"));
  const targets = [
    path.join(aiBase, "dsh-base", "cordis.patch.yml"),
    path.join(aiBase, "dsh-web-app", "presets", "ptc.patch.yml"),
    path.join(aiBase, "dsh-web-app", "presets", "standard.patch.yml"),
    path.join(aiBase, "dsh-web-app", "presets", "cordis.patch.yml"),
  ];
  for (const f of targets) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, official, "utf8");
  }
  process.env.DSH_HOME = home;
  process.env.PLAN_STRICT_AIBASE = aiBase;
  return { home, aiBase, targets };
}

test("V1: pristine host (official text, no expectation) -> inert", () => {
  const { aiBase } = fakeEnv();
  const env = detectPurgeEnvironment(aiBase);
  assert.equal(env.installed, false);
  assert.equal(env.reason, "patch-63-not-applied");
  assert.equal(env.official, 12);
  assert.equal(env.soft, 0);
});

test("jailbroken host (soft text) -> installed", () => {
  const { aiBase, targets } = fakeEnv();
  for (const f of targets) fs.writeFileSync(f, softText, "utf8");
  const env = detectPurgeEnvironment(aiBase);
  assert.equal(env.installed, true);
  assert.equal(env.soft, 12);
});

test("operated marker alone enables (strict state after our own toggle)", () => {
  const { aiBase } = fakeEnv(); // files stay official
  writeStateFile({ strict: true, updatedAt: "2026-11-24T00:00:00Z" });
  const env = detectPurgeEnvironment(aiBase);
  assert.equal(env.installed, true);
  assert.equal(readStateFile().strict, true);
});

test("V4: self-heal restores strict after re-soft (simulated purge re-apply)", () => {
  const { aiBase, targets } = fakeEnv();
  for (const f of targets) fs.writeFileSync(f, softText, "utf8");
  writeStateFile({ strict: true, updatedAt: "2026-11-24T00:00:00Z" });
  const r1 = selfHeal(aiBase);
  assert.equal(r1.healed.length, 4);
  for (const f of targets) assert.equal(detectState(fs.readFileSync(f, "utf8")).state, "strict");
  // purge re-applied #63 (soft again) — selfHeal must restore strict
  for (const f of targets) fs.writeFileSync(f, softText, "utf8");
  const r2 = selfHeal(aiBase);
  assert.equal(r2.healed.length, 4);
  for (const f of targets) assert.equal(detectState(fs.readFileSync(f, "utf8")).state, "strict");
});

test("self-heal no-op when aligned and skipped when no expectation", () => {
  const { aiBase, targets } = fakeEnv();
  assert.equal(selfHeal(aiBase).skipped, "no-expected-state");
  for (const f of targets) fs.writeFileSync(f, softText, "utf8");
  writeStateFile({ strict: false, updatedAt: "2026-11-24T00:00:00Z" });
  const r = selfHeal(aiBase);
  assert.equal(r.healed.length, 0);
  for (const f of targets) assert.equal(detectState(fs.readFileSync(f, "utf8")).state, "soft");
});

test("V5: self-heal 遇单句漂移不改写，记进 refused", () => {
  const { aiBase, targets } = fakeEnv();
  const driftSoft = softText.replace(PAIRS[2].soft, "REWRITTEN BY HOST UPGRADE");
  // 三个文件完整软化，一个漂移
  for (const f of targets.slice(0, 3)) fs.writeFileSync(f, softText, "utf8");
  fs.writeFileSync(targets[3], driftSoft, "utf8");
  writeStateFile({ strict: true, updatedAt: "2026-11-24T00:00:00Z" });
  const r = selfHeal(aiBase);
  assert.equal(r.healed.length, 3);
  assert.equal(r.refused.length, 1);
  assert.equal(r.refused[0].file, "cordis.patch.yml");
  assert.equal(r.refused[0].reason, "anchor_mismatch");
  // 漂移文件逐字节未变
  assert.equal(fs.readFileSync(targets[3], "utf8"), driftSoft);
  for (const f of targets.slice(0, 3)) assert.equal(detectState(fs.readFileSync(f, "utf8")).state, "strict");
  // 再跑一次：三个已对齐（healed 0），漂移的那个仍记在 refused
  const r2 = selfHeal(aiBase);
  assert.equal(r2.healed.length, 0);
  assert.equal(r2.refused.length, 1);
});

test("selfHeal 返回值始终带 refused 数组", () => {
  const { aiBase } = fakeEnv();
  assert.deepEqual(selfHeal(aiBase).refused, []);
  assert.equal(selfHeal(null).skipped, "no-expected-state");
  assert.deepEqual(selfHeal(null).refused, []);
});

test("V1: feature-only state does not forge evidence that Purge #63 was applied", () => {
  const { aiBase } = fakeEnv();
  writeFeatures({ planReminder: false });
  assert.equal(detectPurgeEnvironment(aiBase).installed, false);
  assert.equal(detectPurgeEnvironment(aiBase).reason, "patch-63-not-applied");
});