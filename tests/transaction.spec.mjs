import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PAIRS } from "../lib/snapshots.js";
import { executeSurgery, inspectTargets } from "../lib/strict-core.js";
import { prepareExpectedStrict, readStateFile, writeStateFile } from "../lib/detect.js";

const strict = PAIRS.map(p => p.official).join("\n") + "\nindependent fixture marker\n";
const soft = PAIRS.map(p => p.soft).join("\n") + "\nindependent fixture marker\n";
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-transaction-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["a.yml", "b.yml", "c.yml"].map(f => path.join(dir, f));
  for (const f of files) fs.writeFileSync(f, soft);
  return { dir, files };
}
for (const [name, mutate] of [
  ["unknown", f => fs.writeFileSync(f, "unknown")],
  ["anchor drift", f => fs.writeFileSync(f, soft.replace(PAIRS[0].soft, "drift"))],
  ["mixed within file", f => fs.writeFileSync(f, soft.replace(PAIRS[0].soft, PAIRS[0].official))],
  ["mixed between files", f => fs.writeFileSync(f, strict)],
  ["missing", f => fs.unlinkSync(f)],
  ["unwritable", f => fs.chmodSync(f, 0o444)],
]) test("group refusal: " + name, t => {
  const { files, dir } = fixture(t);
  mutate(files[2]);
  const before = files.map(f => fs.existsSync(f) ? fs.readFileSync(f) : null);
  let persist = 0, rename = 0;
  const io = { ...fs, renameSync(...args) { rename++; return fs.renameSync(...args); } };
  const r = executeSurgery(files, "strict", { io, persist: () => { persist++; } });
  assert.equal(r.ok, false);
  assert.equal(rename, 0);
  assert.equal(persist, 0);
  assert.deepEqual(files.map(f => fs.existsSync(f) ? fs.readFileSync(f) : null), before);
  assert.ok(r.results.some(row => row.file === files[2] && row.reason));
  assert.ok(fs.readdirSync(dir).every(f => !f.endsWith(".tmp")));
});
test("complete group strict commit preserves independent bytes and persists once", t => {
  const { files, dir } = fixture(t);
  let persisted = 0;
  assert.equal(executeSurgery(files, "strict", { persist: () => { persisted++; } }).ok, true);
  assert.equal(persisted, 1);
  assert.ok(files.every(f => fs.readFileSync(f, "utf8") === strict));
  assert.equal(inspectTargets(files).ok, true);
  assert.equal(fs.readdirSync(dir).length, 3);
});
test("staging failure before target commit leaves the group untouched", t => {
  const { files, dir } = fixture(t);
  let opens = 0, renames = 0;
  const io = { ...fs, openSync(...args) { if (++opens === 2) throw new Error("fixture stage failure"); return fs.openSync(...args); }, renameSync(...args) { renames++; return fs.renameSync(...args); } };
  const r = executeSurgery(files, "strict", { io, persist: () => assert.fail("must not persist") });
  assert.equal(r.phase, "stage");
  assert.equal(renames, 0);
  assert.ok(files.every(f => fs.readFileSync(f, "utf8") === soft));
  assert.equal(fs.readdirSync(dir).length, 3);
});
test("later rename failure rolls back only earlier committed files", t => {
  const { files, dir } = fixture(t);
  let n = 0;
  const io = { ...fs, renameSync(...args) { if (++n === 2) throw new Error("fixture commit failure"); return fs.renameSync(...args); } };
  const r = executeSurgery(files, "strict", { io, persist: () => assert.fail("must not persist") });
  assert.equal(r.phase, "commit");
  assert.deepEqual(r.recovery.map(x => x.status), ["rolled_back"]);
  assert.ok(files.every(f => fs.readFileSync(f, "utf8") === soft));
  assert.equal(fs.readdirSync(dir).length, 3);
});
test("external edit after commit is preserved during rollback", t => {
  const { files, dir } = fixture(t);
  let n = 0;
  const outside = strict + "externally edited\n";
  const io = { ...fs, renameSync(...args) { if (++n === 2) { fs.writeFileSync(files[0], outside); throw new Error("fixture commit failure"); } return fs.renameSync(...args); } };
  const r = executeSurgery(files, "strict", { io });
  assert.deepEqual(r.recovery.map(x => x.status), ["external_change_preserved"]);
  assert.equal(fs.readFileSync(files[0], "utf8"), outside);
  assert.ok(files.slice(1).every(f => fs.readFileSync(f, "utf8") === soft));
  assert.equal(fs.readdirSync(dir).length, 3);
});
test("expected-state failure rolls back successful target commits", t => {
  const { files, dir } = fixture(t);
  const r = executeSurgery(files, "strict", { persist: () => { throw new Error("fixture state failure"); } });
  assert.equal(r.phase, "persist");
  assert.equal(r.recovery.length, 3);
  assert.ok(r.recovery.every(x => x.status === "rolled_back"));
  assert.ok(files.every(f => fs.readFileSync(f, "utf8") === soft));
  assert.equal(fs.readdirSync(dir).length, 3);
});
test("expected-state preflight refuses a read-only file before any target writes", t => {
  const { files, dir } = fixture(t);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
  writeStateFile({ strict: false, features: { planReminder: false } });
  const stateFile = path.join(dir, "dsh-plan-strict", "state.json");
  fs.chmodSync(stateFile, 0o444);
  const r = executeSurgery(files, "strict", { prepare: () => prepareExpectedStrict(true) });
  assert.equal(r.phase, "prepare");
  assert.equal(readStateFile().strict, false);
  assert.ok(files.every(f => fs.readFileSync(f, "utf8") === soft));
});
test("expected-state persistent update preserves independent settings", t => {
  const { files, dir } = fixture(t);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
  writeStateFile({ strict: false, features: { planReminder: false }, extra: "kept" });
  assert.equal(executeSurgery(files, "strict", { prepare: () => prepareExpectedStrict(true) }).ok, true);
  assert.equal(readStateFile().strict, true);
  assert.deepEqual(readStateFile().features, { planReminder: false });
  assert.equal(readStateFile().extra, "kept");
});
