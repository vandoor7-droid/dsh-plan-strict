#!/usr/bin/env node
// CLI: node scripts/plan-strict.mjs [status|strict|soft]
// 直接做磁盘手术并写期望态；宿主下次启动时 selfHeal 会核对。
import { detectAiBase, detectPurgeEnvironment, readStateFile, prepareExpectedStrict } from "../lib/detect.js";
import { targetFiles } from "../lib/snapshots.js";
import { inspectTargets, executeSurgery } from "../lib/strict-core.js";
import path from "node:path";

const cmd = process.argv[2] || "status";
const aiBase = detectAiBase();
const env = detectPurgeEnvironment(aiBase);

if (cmd === "status") {
  const state = readStateFile();
  const diagnosis = inspectTargets(aiBase ? targetFiles(aiBase) : []);
  console.log(JSON.stringify({ aiBase, env, expected: state, writable: env.installed && diagnosis.ok, reason: env.reason || diagnosis.reason, files: diagnosis.rows.map(r => ({ ...r, file: path.basename(r.file) })) }, null, 2));
  process.exit(0);
}

if (cmd !== "strict" && cmd !== "soft") {
  console.error("usage: plan-strict.mjs [status|strict|soft]");
  process.exit(2);
}
if (!env.installed) {
  console.error("dsh-purge environment not detected: " + (env.reason || "unknown"));
  process.exit(1);
}
const transaction = executeSurgery(targetFiles(aiBase), cmd, { prepare: () => prepareExpectedStrict(cmd === "strict") });
console.log(JSON.stringify(transaction, null, 2));
console.log(transaction.ok ? "done; restart DSH to load" : "failed; inspect transaction reason and recovery before any retry");
process.exit(transaction.ok ? 0 : 1);
