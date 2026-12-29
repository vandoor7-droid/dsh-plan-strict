import assert from 'node:assert/strict'
import fs from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { prepare, launch, until, sha } from './host.mjs'
import { gateway } from './gateway.mjs'
import { targetFiles, HOST_BASELINES, PAIRS } from '../../lib/snapshots.js'
import { detectState, applyStrict } from '../../lib/strict-core.js'
const [hostPath, plugin, purge, outDir, mode='all'] = process.argv.slice(2)
const out = resolve(outDir)
fs.mkdirSync(out, { recursive:true })
const report = { host:hostPath, plugin:sha(plugin), purge:sha(purge), mode, tests:{}, errors:[] }
const save = () => fs.writeFileSync(join(out,'report.json'), JSON.stringify(report,null,2)+'\n')
const pass = (label, data=true) => { report.tests[label]=data; save(); console.log('PASS', label, JSON.stringify(data)) }
const g = await gateway()
let lab, host
try {
  lab=prepare({host:hostPath,plugin,purge,gateway:g.origin})
  report.version=lab.version
  const files=targetFiles(lab.aiBase)
  const targetCount=files.length
  const hashes=()=>files.map(sha)
  const states=()=>files.map(f=>detectState(fs.readFileSync(f,'utf8')).state)
  const official=Object.values(HOST_BASELINES[lab.version]).map(x=>x.toLowerCase())
  assert.deepEqual(hashes(),official); pass('official-release-byte-hashes',official)
  assert.equal(lab.cli('strict').status,1); assert.deepEqual(hashes(),official); pass('V1-CLI-refuses-pristine')
  const original = files.map(f=>fs.readFileSync(f,'utf8'))
  const actualApply=lab.apply(); assert.deepEqual(states(),Array(targetCount).fill('soft')); pass('V8-real-Purge-63-apply',actualApply)
  // Actual Purge also normalizes the DSH-persona prefix in the cordis preset.
  // Verify that ONLY the known independent rewrite (if any) remains after #63 reversal.
  const independent = original.map((text,i) => files[i].endsWith("/presets/cordis.patch.yml") ? text.replace(/              prefix: >-\r?\n                You are a coding agent powered by the \{\{model\}\} model\.\r?\n                You help the user customize DeepSeek Harness itself\./, '              prefix: ""') : text)
  const postPurgeStrict = files.map(f=>applyStrict(fs.readFileSync(f,'utf8')).text)
  for (let i=0;i<targetCount;i++) assert.ok(postPurgeStrict[i]===original[i]||postPurgeStrict[i]===independent[i],'Unexpected non-#63 change in target '+i)
  const expected=postPurgeStrict.map(text=>createHash('sha256').update(text).digest('hex'))
  pass('independent-Purge-persona-rewrite-preserved', {strictHashes:expected,pristine:official})
  assert.equal(lab.cli('strict').status,0); assert.deepEqual(hashes(),expected); pass('V2-V7-CLI-strict-normalized-hashes')
  assert.equal(lab.cli('soft').status,0); assert.deepEqual(states(),Array(targetCount).fill('soft')); pass('V7-CLI-soft')
  assert.equal(lab.cli('strict').status,0); assert.deepEqual(hashes(),expected)
  const reapplied=lab.apply(); assert.deepEqual(states(),Array(targetCount).fill('soft')); pass('real-Purge-reapply',reapplied)
  host=await launch(lab)
  await until(async()=>JSON.stringify(states())===JSON.stringify(Array(targetCount).fill('strict')),'self-heal',20000)
  assert.deepEqual(hashes(),expected); pass('V4-real-Purge-reapply-startup-heals')
  const status=await host.status(); assert.equal(status.version,lab.pluginVersion); assert.equal(status.purgeInstalled,true)
  pass('V8-installed-host-runtime', {version:status.version, purgeInstalled:status.purgeInstalled})
  let f=await host.rpc('features'); assert.deepEqual(f.value,{approvalNotice:true,planGuard:true,planReminder:true})
  assert.equal((await host.rpc('setFeature',{features:{planReminder:false}})).ok,true)
  const set=await host.rpc('set',{strict:true}); assert.equal(set.ok,true)
  assert.equal((await host.rpc('features')).value.planReminder,false)
  assert.equal((await host.rpc('setFeature',{features:{planReminder:true}})).ok,true)
  pass('RPC-features-survive-mode-switch')
  const driftFile=files.at(-1)
  const drift=fs.readFileSync(driftFile,'utf8').replace(PAIRS[2].official,'DRIFTED HOST TEXT')
  fs.writeFileSync(driftFile,drift,'utf8'); const rejected=await host.rpc('set',{strict:false}); assert.equal(rejected.ok,false)
  assert.equal(fs.readFileSync(driftFile,'utf8'),drift); fs.writeFileSync(driftFile,drift.replace('DRIFTED HOST TEXT',PAIRS[2].official),'utf8')
  // Repair the unaffected files after a failed per-file operation before runtime tests.
  assert.equal((await host.rpc('set',{strict:true})).ok,true); assert.deepEqual(hashes(),expected); pass('V5-drift-refusal-and-recovery')
  const missing=files.at(-1), savedBytes=fs.readFileSync(missing), beforeMissing=files.slice(0,-1).map(sha);
  fs.renameSync(missing,missing+'.fixture-missing');
  try {
    assert.equal((await host.rpc('set',{strict:false})).ok,false);
    assert.deepEqual(files.slice(0,-1).map(sha),beforeMissing);
    assert.equal(lab.cli('soft').status,1);
    assert.deepEqual(files.slice(0,-1).map(sha),beforeMissing);
  } finally { fs.renameSync(missing+'.fixture-missing',missing); }
  assert.deepEqual(fs.readFileSync(missing),savedBytes);
  assert.equal((await host.rpc('set',{strict:true})).ok,true);
  pass('required-active-target-missing-no-other-rewrite');

  if(mode==='files') { report.status='PASS' }
  else {
    const ws=await host.remote('workspace/create',{request:{path:lab.cwd}})
    const session=await host.remote('session/create',{request:{workspaceId:ws.workspace.workspaceId||ws.workspace.id,agentPreset:'standard'}})
    const sessionId=session.sessionId
    const command=line=>host.remote('commands/execute',{agentId:sessionId,line,submittedAttachments:[]})
    const send=text=>host.remote('session/prompt',{request:{sessionId,mode:'queue',requestId:randomUUID(),content:[{type:'text',text}]}})
    const waitTurn=async()=>{ await delay(800); }
    const initial=await command('/plan'); assert.equal(initial.result.kind,'success')
    let n=0; g.set(r=>{n++; console.log('OFFERED',n,r.tools); if(n===1){ const tool=r.tools.find(x=>x==='read'||x==='read_file'); if(tool) return {tool,args:{file_path:join(lab.cwd,'marker.txt')}} } return {text:'Read-only plan.'}})
    await send('Probe offered read-only tools'); await until(()=>g.requests.length>=1,'first request')
    await delay(1200)
    const first=g.requests[0]
    const guard=first.texts.some(x=>x.includes('Plan mode is ACTIVE for this session'))
    const reminder=first.texts.some(x=>x.includes('Plan mode is ACTIVE at turn'))
    assert.ok(guard&&reminder,'Expected actual guard and immediate reminder')
    assert.ok(first.tools.includes('purge_status'),'Actual Purge host plugin must be registered')
    pass('plan-runtime-first-request',{tools:first.tools,guard,reminder})
    await command('/plan off'); await waitTurn(); report.status='PASS'
  }
} catch(e) { report.status='FAIL'; report.errors.push(e.stack||String(e)); console.error(e.stack||String(e)); process.exitCode=1 }
finally { await host?.stop(); report.hostLog=host?.safeLog().slice(-4000)||''; report.gatewayErrors=g.errors.map(e=>e.message); g.close(); save() }
