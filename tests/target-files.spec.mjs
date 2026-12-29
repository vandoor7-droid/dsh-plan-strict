import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PAIRS, targetFiles, HOST_BASELINES } from "../lib/snapshots.js";
import { selfHeal } from "../lib/heal.js";
import { detectPurgeEnvironment, writeStateFile, readStateFile } from "../lib/detect.js";
const CLI = fileURLToPath(new URL("../scripts/plan-strict.mjs", import.meta.url));
const patches = ["./cordis.patch.yml", "./cua.patch.yml", "./presets/ptc.patch.yml", "./presets/chat.patch.yml", "./presets/standard.patch.yml", "./presets/minimal.patch.yml"];
const manifest = (version="0.4.1-alpha.1", list=patches, name="@deepseek-ai/dsh-web-app") => ({name,version,dsh:{bundle:{patch:list}}});
const soft = PAIRS.map(p=>p.soft).join("\n"), strict = PAIRS.map(p=>p.official).join("\n");
function fixture(t, pkg) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"ps-targets-")), ai=path.join(root,"ai"), home=path.join(root,"home");
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const prevHome=process.env.DSH_HOME;
  process.env.DSH_HOME=home;
  t.after(()=>{if(prevHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=prevHome});
  fs.mkdirSync(path.join(ai,"dsh-web-app"),{recursive:true});
  const file=path.join(ai,"dsh-web-app","package.json");
  if(pkg!==undefined)fs.writeFileSync(file,typeof pkg==="string"?pkg:JSON.stringify(pkg));
  const files=targetFiles(ai);
  for(const f of files){fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,soft)}
  const cli=(cmd)=>spawnSync(process.execPath,[CLI,cmd],{encoding:"utf8",env:{...process.env,DSH_HOME:home,PLAN_STRICT_AIBASE:ai}});
  return {ai,home,files,cli};
}
test("alpha.1 manifest excludes retired cordis, stale file left untouched",t=>{
  const {ai,files,cli}=fixture(t,manifest());
  assert.equal(files.length,3);
  const stale=path.join(ai,"dsh-web-app/presets/cordis.patch.yml");
  fs.writeFileSync(stale,soft);
  writeStateFile({features:{planReminder:false}});
  assert.equal(detectPurgeEnvironment(ai).soft,9);
  assert.equal(cli("strict").status,0);
  assert.ok(files.every(f=>fs.readFileSync(f,"utf8")===strict));
  assert.equal(fs.readFileSync(stale,"utf8"),soft);
  assert.equal(readStateFile().features.planReminder,false);
  for(const f of files)fs.writeFileSync(f,soft);
  assert.equal(selfHeal(ai).healed.length,3);
  assert.equal(cli("soft").status,0);
  assert.ok(files.every(f=>fs.readFileSync(f,"utf8")===soft));
  assert.equal(JSON.parse(cli("status").stdout).files.length,3);
});
for(const [name,pkg] of [
  ["legacy version even if manifest omits cordis",manifest("0.4.0-rc.2")],
  ["new version still declares cordis",manifest("0.4.1-alpha.1",[...patches,"./presets/cordis.patch.yml"])],
  ["wrong package",manifest("0.4.1-alpha.1",patches,"other")],
  ["malformed version",manifest("0.4.1-alpha.1 invalid")],
  ["missing manifest",undefined],
  ["malformed manifest","{oops"],
  ["missing manifest required target",manifest("0.4.1-alpha.1",patches.filter(p=>!p.includes("standard")))],
  ["absolute patch path",manifest("0.4.1-alpha.1",[...patches,"/untrusted"])],
  ["traversal patch path",manifest("0.4.1-alpha.1",[...patches,"../untrusted"])],
]){
  test(name+" retains 4 targets",t=>{
    const {ai,files,cli}=fixture(t,pkg);
    assert.equal(files.length,4);
    fs.unlinkSync(files[3]);
    assert.equal(detectPurgeEnvironment(ai).installed,false);
    assert.equal(cli("strict").status,1);
    assert.equal(readStateFile(),null);
    assert.ok(files.slice(0,3).every(f=>fs.readFileSync(f,"utf8")===soft));
    writeStateFile({strict:true});
    const healing=selfHeal(ai);
    assert.equal(healing.healed.length,0);
    assert.equal(healing.refused[0].reason,"io_error");
    assert.ok(files.slice(0,3).every(f=>fs.readFileSync(f,"utf8")===soft));
  });
}
test("missing active alpha target fails closed and is exposed by self-heal",t=>{
  const {ai,files,cli}=fixture(t,manifest());
  fs.unlinkSync(files[2]);
  assert.equal(targetFiles(ai).length,3);
  assert.equal(cli("strict").status,1);
  assert.equal(readStateFile(),null);
  writeStateFile({strict:true});
  const healing=selfHeal(ai);
  assert.equal(healing.refused[0].reason,"io_error");
  assert.equal(healing.healed.length,0);
  assert.ok(files.slice(0,2).every(f=>fs.readFileSync(f,"utf8")===soft));
  assert.equal(detectPurgeEnvironment(ai).installed,false);
});
test("release hash baselines exact three vs four",()=>{
  assert.deepEqual(HOST_BASELINES["0.4.0-rc.2"],HOST_BASELINES["0.4.0-rc.1"]);
  assert.equal(Object.keys(HOST_BASELINES["0.4.1-alpha.1"]).length,3);
});
