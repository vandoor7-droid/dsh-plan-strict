// Actual PlanStrict service, isolated package copy and fake host surfaces.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PAIRS, targetFiles } from "../lib/snapshots.js";

test("missing prerequisite exposes diagnostics, denies writes, refresh activates hooks once", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-precondition-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = { DSH_HOME: process.env.DSH_HOME, PLAN_STRICT_AIBASE: process.env.PLAN_STRICT_AIBASE };
  t.after(() => { for (const [k,v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const pkg = path.join(dir, "plugin");
  fs.mkdirSync(pkg);
  fs.cpSync(new URL("../lib", import.meta.url), path.join(pkg, "lib"), { recursive: true });
  fs.copyFileSync(new URL("../package.json", import.meta.url), path.join(pkg, "package.json"));
  const cordis = path.join(pkg, "node_modules/@deepseek-ai/cordis");
  fs.mkdirSync(cordis, { recursive: true });
  fs.writeFileSync(path.join(cordis, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  fs.writeFileSync(path.join(cordis, "index.js"), "export class Service { constructor(ctx) { this.ctx = ctx; } }");
  const { default: PlanStrict } = await import(pathToFileURL(path.join(pkg, "lib/index.js")));
  process.env.DSH_HOME = path.join(dir, "home");
  const aiBase = process.env.PLAN_STRICT_AIBASE = path.join(dir, "ai");
  const files = targetFiles(aiBase);
  const strict = PAIRS.map(p => p.official).join("\n");
  const soft = PAIRS.map(p => p.soft).join("\n");
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, strict);
  }
  const events = [], sections = [], routes = [], errors = [];
  const ctx = {
    on(event, handler) { events.push({ event, handler }); return () => {}; },
    effect(fn) { return fn(); },
    inject(names, fn) { return fn(ctx); },
    get() { return undefined; },
    logger: { warn() {}, error(e) { errors.push(e); }, info() {} },
    systemPrompt: { getSectionOrder() { return 500; }, section(spec) { sections.push(spec); return () => {}; } },
    connection: { fetch: { register(spec) { routes.push(spec); return () => {}; } } },
    webServer: { register(spec) { routes.push(spec); return () => {}; } },
  };
  const service = new PlanStrict(ctx);
  assert.equal(errors.length, 0);
  assert.equal(service.status().purgeInstalled, false);
  assert.equal(service.status().writable, false);
  assert.equal(service.status().reason, "patch-63-not-applied");
  assert.equal(events.length, 0, "no runtime listeners registered");
  assert.equal(sections.length, 0, "no guard section registered");
  assert.ok(routes.some(r => r.path === "/dsh-plan-strict/status"));
  assert.equal((await service.set(true)).ok, false);
  assert.equal(service.setFeatures({ planReminder: false }).ok, false);
  assert.ok(files.every(f => fs.readFileSync(f, "utf8") === strict));
  assert.equal(fs.existsSync(path.join(process.env.DSH_HOME, "dsh-plan-strict/state.json")), false);

  // A complete valid synthetic installed state is detected on explicit refresh.
  for (const f of files) fs.writeFileSync(f, soft);
  assert.equal(service.status().purgeInstalled, true);
  assert.equal(service.status().writable, true);
  assert.ok(events.length > 0);
  assert.ok(sections.length > 0);
  const counts = [events.length, sections.length];
  service.status();
  assert.deepEqual([events.length, sections.length], counts, "refresh cannot duplicate hooks");
  assert.equal((await service.set(true)).ok, true);
  assert.ok(files.every(f => fs.readFileSync(f, "utf8") === strict));
  assert.equal(service.setFeatures({ planReminder: true }).ok, true);

  // A coherent read-only group is still structurally valid for existing
  // notifications/guard, but not for any disk mutation.
  fs.chmodSync(files[1], 0o444);
  assert.equal(service.status().writable, false);
  assert.equal(service.runtimeEnabled(), true);
  // Mixed + read-only is not a valid runtime group. Its mixed status must
  // survive the simultaneous access error.
  fs.writeFileSync(files[0], soft);
  assert.equal(service.status().reason, "group_mixed");
  assert.equal(service.runtimeEnabled(), false);
  assert.equal(service.status().files[1].reason, "not_writable");
  assert.equal(service.status().files[1].groupMixed, true);
  fs.writeFileSync(files[0], strict);
  fs.chmodSync(files[1], 0o644);

  fs.unlinkSync(files[0]);
  assert.equal(service.status().purgeInstalled, false);
  assert.equal(service.status().writable, false);
  assert.equal(service.runtimeEnabled(), false);
  // Persisted expected state remains, but the environment is unavailable.
  // Make a new service to exercise constructor/startup self-heal.
  const stateFile = path.join(process.env.DSH_HOME, "dsh-plan-strict/state.json");
  const priorState = fs.readFileSync(stateFile);
  const eventCount = events.length, sectionCount = sections.length;
  const absent = new PlanStrict(ctx);
  await absent.selfHeal();
  assert.equal(absent.status().lastHeal.skipped, "targets-missing");
  assert.deepEqual(fs.readFileSync(stateFile), priorState);
  assert.equal(events.length, eventCount);
  assert.equal(sections.length, sectionCount);
  assert.equal((await service.set(true)).ok, false);
  assert.equal(service.setFeatures({ planReminder: true }).ok, false);
  assert.equal(sections[0].text({ agent: { session: {} } }), "");
  assert.ok(files.slice(1).every(f => fs.readFileSync(f, "utf8") === strict));
});
