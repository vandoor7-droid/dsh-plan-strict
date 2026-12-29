import assert from 'node:assert/strict'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, until } from './host.mjs'
import { gateway } from './gateway.mjs'
const [labFile, output, mode='timed'] = process.argv.slice(2)
const lab=JSON.parse(fs.readFileSync(labFile,'utf8'))
assert.equal(fs.realpathSync(lab.root),fs.realpathSync(join(lab.home,'..')))
assert.equal(fs.readFileSync(join(lab.root,'.plan-strict-lab'),'utf8'),lab.home)
const g=await gateway(), out=resolve(output)
fs.mkdirSync(out,{recursive:true})
const report={version:lab.version,mode,tests:{},requestTimes:[],error:null}
function save(){fs.writeFileSync(join(out,'report.json'),JSON.stringify(report,null,2)+'\n')}
const overlay=join(lab.profile,'cordis.patch.yml')
fs.writeFileSync(overlay,fs.readFileSync(overlay,'utf8').replace(/http:\/\/127\.0\.0\.1:\d+\/v1/g,g.origin+'/v1'))
let h
try {
  h=await launch(lab)
  assert.equal((await h.status()).version,lab.pluginVersion)
  const ws=await h.remote('workspace/create',{request:{path:lab.cwd}})
  const s=await h.remote('session/create',{request:{workspaceId:ws.workspace.workspaceId||ws.workspace.id,agentPreset:'standard'}})
  const sessionId=s.sessionId
  const command=line=>h.remote('commands/execute',{agentId:sessionId,line,submittedAttachments:[]})
  const send=text=>h.remote('session/prompt',{request:{sessionId,mode:'queue',requestId:randomUUID(),content:[{type:'text',text}]}})
  assert.equal((await command('/plan')).result.kind,'success')
  assert.equal((await h.rpc('setFeature',{features:{planReminder:true,planGuard:true}})).ok,true)
  const t0=Date.now(), reminders=new Set(), times=[]
  let n=0
  g.set(r=>{
    n++
    const time=(r.ts-t0)/1000
    const texts=r.messages.flatMap(m=>(typeof m.content==='string'?[m.content]:(m.content||[]).map(x=>x.text||'')))
    const seen=[]
    for (const text of texts) {const m=text.match(/Plan mode is ACTIVE at turn (\d+), step (\d+)/); if(m){const id=m[1]+':'+m[2];if(!reminders.has(id)){reminders.add(id);times.push({id,t:time});seen.push(id)}}}
    const guard=texts.some(x=>x.includes('Plan mode is ACTIVE for this session'))
    report.requestTimes.push({step:n,time,seen,guard,tools:r.tools});save()
    console.log('request',n,time.toFixed(3),seen,guard)
    if(n===1) console.log('tool_names',r.tools)
    if(mode==='probe')return {text:'Read-only plan.'}
    if(times.length>=4 || time>510) return {text:'Read-only plan finished.'}
    const tool=r.tools.find(x=>x==='read'||x==='read_file')
    if(!tool)throw new Error('No read tool: '+r.tools.join(','))
    return {wait:15_000,tool,args:{path:'marker.txt'}}
  })
  assert.equal((await send('Read only marker.txt repeatedly while preparing a plan; no changes.')).accepted,true)
  await until(()=>mode==='probe'?g.requests.length>=1:times.length>=4,'timed reminder requests',mode==='probe'?20000:540000)
  await delay(1800)
  if(mode==='timed'){
    assert.equal(times.length,4)
    for(let i=1;i<=3;i++)assert.ok(Math.abs((times[i].t-times[0].t)-[0,90,270,450][i])<=25,JSON.stringify(times))
    report.tests.realWallTiming=times
    assert.ok(report.requestTimes.some(r=>r.guard)); report.tests.liveGuard=true
    assert.equal((await command('/plan off')).result.kind,'success')
    const before=g.requests.length
    g.set(()=>({text:'Idle after plan.'}))
    await send('Confirm plan exited, no edits.')
    await until(()=>g.requests.length>before,'post exit request')
    const exited=g.requests[before]
    const historicalGuard=exited.texts.findLastIndex(x=>x.includes('Plan mode is ACTIVE for this session'))
    const clearedGuard=exited.texts.findLastIndex(x=>x.includes('plan-strict:plan-guard')&&x.includes('no longer apply'))
    assert.ok(historicalGuard===-1||clearedGuard>historicalGuard,JSON.stringify({historicalGuard,clearedGuard}))
    assert.ok(!exited.texts.some(x=>/Plan mode is ACTIVE at turn/.test(x)&&!reminders.has((x.match(/Plan mode is ACTIVE at turn (\d+), step (\d+)/)||[]).slice(1).join(':'))))
    report.tests.exitNoNewReminder=true
  }
  report.status='PASS'
}catch(e){report.status='FAIL';report.error=e.stack||String(e);console.error(report.error);process.exitCode=1}
finally{await h?.stop();g.close();report.hostLog=h?.safeLog().slice(-3000);report.gatewayErrors=g.errors.map(e=>e.message);save()}