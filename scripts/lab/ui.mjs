import assert from 'node:assert/strict'
import fs from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, until } from './host.mjs'
import { gateway } from './gateway.mjs'
let [labFile,outDir,browserModule,executable,preset='standard']=process.argv.slice(2)
const pw=await import(browserModule); const chromium=pw.chromium??pw.default?.chromium
const out=resolve(outDir); fs.mkdirSync(out,{recursive:true})
const lab=JSON.parse(fs.readFileSync(labFile,'utf8'))
assert.equal(fs.readFileSync(join(lab.root,'.plan-strict-lab'),'utf8'),lab.home)
const g=await gateway(), report={version:lab.version, tests:{}, errors:[],pageErrors:[]}
function pass(k,v=true){report.tests[k]=v; save(); console.log('PASS',k,JSON.stringify(v))}
function save(){fs.writeFileSync(join(out,'report.json'),JSON.stringify(report,null,2)+'\n')}
const overlay=join(lab.profile,'cordis.patch.yml')
fs.writeFileSync(overlay,fs.readFileSync(overlay,'utf8').replace(/http:\/\/127\.0\.0\.1:\d+\/v1/g,g.origin+'/v1'))
let h,browser
try {
 h=await launch(lab); const status=await h.status(); assert.equal(status.version,lab.pluginVersion); assert.equal(status.purgeInstalled,true)
 pass('candidate-after-real-Purge-63-apply', {surface:'plan-only UI; third-party welcome not acknowledged'})
 const ws=await h.remote('workspace/create',{request:{path:lab.cwd}})
 const sess=await h.remote('session/create',{request:{workspaceId:ws.workspace.workspaceId||ws.workspace.id,agentPreset:preset}})
 const sessionId=sess.sessionId
 const command=line=>h.remote('commands/execute',{agentId:sessionId,line,submittedAttachments:[]})
 const send=text=>h.remote('session/prompt',{request:{sessionId,mode:'queue',requestId:randomUUID(),content:[{type:'text',text}]}})
 browser=await chromium.launch({executablePath:executable,headless:true,env:lab.env,args:['--disable-background-networking','--no-first-run','--disable-sync','--disable-gpu']})
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1400,height:900}})
 // No real web traffic from this browser.
 await page.route('**/*',route=>route.request().url().startsWith(h.origin+'/')?route.continue():route.abort())
 page.on('pageerror',e=>report.pageErrors.push(e.message)); await page.goto(h.url,{waitUntil:'domcontentloaded'})
 await page.locator(`[data-row-key="session:${sessionId}"]`).waitFor({timeout:20000,state:'attached'})
 await delay(1200)
 for(let i=0;i<4;i++){
   const dialogs=page.getByRole('dialog')
   if(!await dialogs.count())break
   console.log('startup dialog',(await dialogs.last().innerText()).slice(0,500))
   const buttons=dialogs.last().getByRole('button')
   console.log('startup buttons',await buttons.allTextContents())
   const dismiss=buttons.filter({hasText:/\u7ee7\u7eed|\u77e5\u9053\u4e86|\u5f00\u59cb\u4f7f\u7528|\u5173\u95ed|\u786e\u5b9a|Continue|Got it|Close|Get started/}).last()
   const dialogText=await dialogs.last().innerText(); if(/purge|破甲|条款|协议|license|legal|terms/i.test(dialogText)) throw Error('Purge/legal dialog not acknowledged');
   if(await dismiss.count()){await dismiss.click({timeout:3000});await delay(1000)}else break
 }
 await page.screenshot({path:join(out,'startup.png')})
 const row=page.locator(`[data-row-key="session:${sessionId}"]`)
 if(await row.getAttribute('aria-selected')!=='true')await row.click({timeout:10000})
 await delay(700)
 const plan=async()=>{assert.equal((await command('/plan')).result.kind,'success')}
 await plan(); let stage=0
 g.set(r=>{
   console.log('offered approval tools',r.tools)
   if(stage++!==0)return {text:'Approved fake response'}
   const plan='# Approval check\n\nRead marker.txt only.'
   if(r.tools.includes('exit_plan_mode'))return {tool:'exit_plan_mode',args:{plan}}
   if(r.tools.includes('run_code'))return {tool:'run_code',args:{code:'inspect(await tools.exit_plan_mode('+JSON.stringify({plan})+'))',description:'Present read-only plan for approval'}}
   throw Error('No plan tool offered')
 })
 await send('Prepare plan for approval.'); await until(()=>g.requests.length>=1,'initial prompt')
 const approval=page.getByText('\u540c\u610f\u6267\u884c',{exact:true}); await approval.first().waitFor({timeout:10000}); assert.equal(await approval.count(),1,'approval card unique')
 await page.screenshot({path:join(out,'approval-card.png')}); await approval.click()
 await until(()=>g.requests.length>=2,'approval model continuation')
 assert.ok(g.requests[0].texts.some(x=>x.includes('Plan mode is ACTIVE for this session')))
 assert.ok(g.requests[1].texts.some(x=>x.includes('Plan approved: exit_plan_mode returned approved=true')))
 assert.ok(g.requests[1].texts.some(x=>x.includes('Plan mode is inactive')))
 const postApproval=g.requests[1].texts
 const activeIdx=postApproval.findLastIndex(x=>x.includes('Plan mode is ACTIVE for this session'))
 const removedIdx=postApproval.findLastIndex(x=>x.includes('plan-strict:plan-guard')&&x.includes('no longer apply'))
 assert.ok(removedIdx>activeIdx,JSON.stringify({activeIdx,removedIdx}))
 pass('real-card-approval-notice-and-exit')
 await delay(1200)
 // React settings menu and real checkbox changes, not JavaScript mutation of DOM.
 await page.locator('button[aria-label="\u8d26\u53f7\u83dc\u5355"]').click()
 await page.getByRole('menuitem').filter({hasText:/\u8bbe\u7f6e|Settings/}).first().click({timeout:5000})
 await delay(1800)
 await page.screenshot({path:join(out,'settings-debug.png')});
 const visibleDialogs=page.getByRole('dialog'); console.log('settings-dialogs',await visibleDialogs.count()); console.log('settings-visible-text',(await page.locator('body').innerText()).slice(-1800));
 const tabs=page.getByText('\u8ba1\u5212\u6a21\u5f0f',{exact:true}); const tab=tabs.filter({visible:true}).first();
 await tab.waitFor({timeout:10000,state:'visible'}); await tab.click({timeout:5000}); await delay(800)
 const dlg=page.getByRole('dialog').filter({visible:true}).last(); const settingsContainer=(await dlg.count())?dlg:page.locator('body');
 const checks=settingsContainer.locator('input[type=checkbox]:visible'); console.log('checkboxes',await checks.count(),await settingsContainer.innerText()); assert.equal(await checks.count(),3)
 const targetCount=lab.version==='0.4.1-alpha.1'?3:4; assert.equal(status.files.length,targetCount); assert.equal(await settingsContainer.getByText('目标文件 ('+targetCount+')',{exact:true}).count(),1); for(const f of status.files)assert.equal(await settingsContainer.getByText(new RegExp('^'+f.file.replace(/[.*+?^${}()|[\\]\\]/g,'\\$&')+' —')).count(),1); pass('actual-UI-target-count',targetCount)
 await page.screenshot({path:join(out,'settings-before.png')})
 const names=['approvalNotice','planGuard','planReminder']
 for(const [i,name] of names.entries()){
   const check=checks.nth(i); assert.equal(await check.isChecked(),true)
   await check.click(); await until(async()=> (await h.rpc('features')).value[name]===false,'checkbox '+name+' disabled')
   await check.click(); await until(async()=> (await h.rpc('features')).value[name]===true,'checkbox '+name+' enabled')
 }
 await page.screenshot({path:join(out,'settings-after.png')}); pass('real-UI-three-checkboxes-RPC')
 assert.equal(report.pageErrors.length,0); pass('no-page-error')
 report.status='PASS'
} catch(e){ report.errors.push(e.stack||String(e)); report.status='FAIL';console.error(e.stack||String(e));process.exitCode=1 }
finally{await browser?.close();await h?.stop(); g.close();report.hostLog=h?.safeLog().slice(-3000);report.gatewayErrors=g.errors.map(e=>e.message);save()}