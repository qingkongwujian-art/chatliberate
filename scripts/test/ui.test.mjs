import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {BackupHost} from '../backup-host.mjs';
import {nextRun,shouldRun,scheduleTimes} from '../../apps/backup-extension/schedule.js';

// Ticket 10: management UI wiring. These tests run the real shipped sources in
// throwaway VM contexts, so they verify observable messages/rendered text rather
// than internal helper names. No network or real Edge is involved.
const extensionDir=process.env.CHATLIBERATE_EXTENSION_DIR||'D:/ChatGPT-Backups/setup/edge-extension';
const optionsSource=fs.readFileSync(path.join(extensionDir,'options.js'),'utf8');
const backgroundSource=fs.readFileSync('apps/backup-extension/background.js','utf8').replace(/^import[^\n]+\n/,'');
const contentSource=fs.readFileSync(path.join(extensionDir,'content.js'),'utf8');

const OPTION_IDS=['identity','email','bind','enabled','time','time2','save','summary','progress','lastSuccess','run','forceCurrent','forceAll','export','catchup','diagnostics','refresh','exportResult','report','details','message'];

function fakeDocument(){
  const elements=Object.fromEntries(OPTION_IDS.map(id=>[id,{id,textContent:'',value:'',checked:false,disabled:false,onclick:null,oninput:null,onchange:null}]));
  return {elements,getElementById:id=>elements[id]??null};
}

function statusFixture(overrides={}){
  return {
    enabled:true,
    times:[{hour:12,minute:30},{hour:18,minute:0}],
    expectedEmail:'fixture@example.invalid',
    root:'D:/TestRoot',
    running:false,
    lastError:null,
    lastAttempt:null,
    status:{
      state:'complete',phase:'downloading',current:4,total:9,fullRange:true,
      repositoryRoot:'D:/TestRoot/repository',
      reportPath:'D:/TestRoot/repository/reports/latest.json',
      lastSuccessAt:'2026-12-07T10:00:00.000Z',
      lastSuccessSlot:'2026-12-07T09:30:00.000Z',
      problem:null,
    },
    latestReport:{
      schemaVersion:1,
      runId:'run-1',
      state:'complete',
      fullRange:true,
      slot:'2026-12-07T09:30:00.000Z',
      trigger:'manual',
      startedAt:'2026-12-07T09:31:00.000Z',
      finishedAt:'2026-12-07T09:33:00.000Z',
      reportPath:'D:/TestRoot/repository/reports/latest.json',
      title:'SECRET CHAT TITLE',
      mapping:{SECRET_QUESTION:'SHOULD NEVER RENDER'},
      scopes:[
        {
          workspaceId:'personal',state:'complete',indexComplete:true,
          counts:{scanned:5,new:2,updated:1,skipped:1,cloudMissing:1,failed:0,uncertain:0,forced:1,planned:3,committed:3},
          attachmentsDownloaded:2,attachmentsReused:4,attachmentsFailed:1,
          requests:{index:3,detail:3,attachment:2,auxiliary:2},
          durationMs:1200,errors:[],
        },
        {
          workspaceId:'team',state:'partial',indexComplete:false,
          counts:{scanned:2,new:0,updated:0,skipped:2,cloudMissing:0,failed:1,uncertain:1,forced:0,planned:0,committed:0},
          attachmentsDownloaded:0,attachmentsReused:0,attachmentsFailed:0,
          requests:{index:1,detail:0,attachment:0,auxiliary:0},
          durationMs:300,errors:[{category:'index',message:'index incomplete'}],
        },
      ],
    },
    ...overrides,
  };
}

function flush(){return new Promise(resolve=>setImmediate(resolve));}

function optionsHarness({status=statusFixture(),identity={email:'fixture@example.invalid'},current={id:'conv-current'},exportResult={exports:[{workspaceId:'personal',state:'complete',conversations:5,files:2,missing:0,cloudMissing:1,bytes:1234,path:'D:/TestRoot/repository/exports/export.zip'}]},timers=null,runResult={state:'complete'},onRun=null}={}){
  const document=fakeDocument();
  const calls=[];
  const reply=result=>Promise.resolve({ok:true,result});
  const chrome={runtime:{sendMessage:async message=>{
    calls.push(JSON.parse(JSON.stringify(message)));
    if(message.op==='status')return reply(status);
    if(message.op==='identity')return reply(identity);
    if(message.op==='current-conversation')return current.ok===false?{ok:false,error:current.error}:reply({id:current.id});
    if(message.op==='run'){if(onRun)onRun();return reply(runResult);}
    if(message.op==='export')return reply(exportResult);
    if(message.op==='enroll'||message.op==='settings'||message.op==='catchup'||message.op==='diagnostics')return reply(status);
    return reply({});
  }}};
  // Tests that need to observe the poll can pass an array; other tests keep the
  // inert timers so the module never schedules real work.
  const setIntervalImpl=timers? (fn,ms)=>{timers.push({id:timers.length+1,fn,ms});return timers.length;} : (()=>0);
  const clearIntervalImpl=timers? id=>{const entry=timers.find(item=>item.id===id);if(entry)entry.cleared=true;} : (()=>{});
  vm.runInNewContext(optionsSource,{document,chrome,setInterval:setIntervalImpl,clearInterval:clearIntervalImpl,console,JSON,Number,String,Array,Date});
  return {document,calls,timers};
}

function backgroundHarness({tabs=[],sendMessage=async()=>{throw new Error('Could not establish connection. Receiving end does not exist.');},nativeHandler=null,chat=false}={}){
  const listeners=[],queryCalls=[],sent=[],nativeOps=[],stored={};
  const chrome={
    runtime:{getURL:value=>'chrome-extension://test/'+value,connectNative:()=>{
      if(!nativeHandler)throw new Error('native messaging is not expected');
      const portListeners=[];
      return {
        onMessage:{addListener:fn=>portListeners.push(fn)},
        onDisconnect:{addListener(){}},
        postMessage(message){
          nativeOps.push(message.op);
          const base={id:message.requestId};
          try{const result=nativeHandler(message);for(const fn of portListeners)fn({...base,ok:true,result});}
          catch(error){for(const fn of portListeners)fn({...base,ok:false,error:error.message});}
        },
        disconnect(){},
      };
    },onStartup:{addListener(){}},onInstalled:{addListener(){}},onMessage:{addListener:fn=>listeners.push(fn)}},
    alarms:{onAlarm:{addListener(){}},async create(){},async getAll(){return[]},async clear(){}},
    action:{onClicked:{addListener(){}},async setBadgeText(){}},
    storage:{local:{
      async get(keys){const out={};for(const key of keys)if(key in stored)out[key]=stored[key];return out;},
      async set(values){Object.assign(stored,values);},
    }},
    tabs:{async query(query){queryCalls.push(JSON.parse(JSON.stringify(query)));return tabs;},async sendMessage(id,message){sent.push({id,message});return sendMessage(id,message);},async create(){if(!chat)throw new Error('current-conversation must not open a tab');return {id:5};},async get(){if(!chat)throw new Error('not expected');return {status:'complete'};},async remove(){}},
  };
  const context={chrome,nextRun,shouldRun,scheduleTimes,Map,Set,Date,Promise,setTimeout,clearTimeout,console,Number,String,Array,Object,Error};
  vm.runInNewContext(backgroundSource+'\nglobalThis.setRunBackup=fn=>{runBackup=fn;};',context);
  return {listeners,queryCalls,sent,nativeOps,stored,setRunBackup:fn=>context.setRunBackup(fn)};
}

function uiRequest(listener,message,sender={url:'chrome-extension://test/options.html'}){
  return new Promise((resolve,reject)=>{
    const kept=listener(message,sender,response=>resolve(JSON.parse(JSON.stringify(response))));
    if(kept!==true)reject(new Error('message listener did not keep the response channel open'));
  });
}

test('options renders progress, success and the latest report from host status without chat content',async()=>{
  const {document,calls}=optionsHarness();
  await flush();
  const elements=document.elements;
  assert.match(elements.summary.textContent,/备份成功并已核对/);
  assert.match(elements.progress.textContent,/阶段：downloading/);
  assert.match(elements.progress.textContent,/进度：4 \/ 9/);
  assert.match(elements.lastSuccess.textContent,/2026-12-07T10:00:00.000Z/);
  assert.match(elements.lastSuccess.textContent,/完整成功时段：2026-12-07T09:30:00.000Z/);
  const report=elements.report.textContent;
  assert.match(report,/状态：complete/);
  assert.match(report,/时段：2026-12-07T09:30:00.000Z/);
  assert.match(report,/触发：manual/);
  assert.match(report,/扫描 7/);
  assert.match(report,/新增 2/);
  assert.match(report,/更新 1/);
  assert.match(report,/跳过 3/);
  assert.match(report,/云端缺失 1/);
  assert.match(report,/失败 1/);
  assert.match(report,/不确定 1/);
  assert.match(report,/强制 1/);
  assert.match(report,/计划 3/);
  assert.match(report,/提交 3/);
  assert.match(report,/附件：下载 2，复用 4，失败 1/);
  assert.match(report,/请求：索引 4，详情 3，附件 2，辅助 2/);
  assert.match(report,/耗时：1500 毫秒/);
  assert.match(report,/错误：index：index incomplete/);
  assert.match(report,/D:\/TestRoot\/repository\/reports\/latest\.json/);
  assert.doesNotMatch(report,/SECRET/,'report rendering only uses structural fields');
  assert.doesNotMatch(elements.details.textContent,/SECRET/);
  assert.equal(elements.run.disabled,false);
  assert.equal(elements.forceCurrent.disabled,false);
  assert.equal(elements.forceAll.disabled,false);
  assert.equal(elements.export.disabled,false);
  assert.equal(elements.bind.disabled,false);
  assert.ok(calls.some(call=>call.op==='status'));
  assert.ok(calls.some(call=>call.op==='identity'));
});

test('options force current asks for the actual conversation then runs with that id; export shows paths',async()=>{
  const {document,calls}=optionsHarness();
  await flush();
  await document.elements.forceCurrent.onclick();
  const currentIndex=calls.findIndex(call=>call.op==='current-conversation');
  const runIndex=calls.findIndex(call=>call.op==='run');
  assert.ok(currentIndex>=0,'the current conversation is resolved before running');
  assert.ok(runIndex>currentIndex,'the run request follows the conversation lookup');
  assert.deepEqual(calls[runIndex].options,{forceCurrent:true,forceConversationIds:['conv-current']});
  await document.elements.forceAll.onclick();
  const allRun=calls.filter(call=>call.op==='run').at(-1);
  assert.deepEqual(allRun.options,{forceAll:true});
  await document.elements.export.onclick();
  assert.ok(calls.some(call=>call.op==='export'));
  assert.match(document.elements.exportResult.textContent,/范围 personal：完整/);
  assert.match(document.elements.exportResult.textContent,/对话 5/);
  assert.match(document.elements.exportResult.textContent,/D:\/TestRoot\/repository\/exports\/export\.zip/);
});

test('options shows a clear error and does not run when the current conversation cannot be identified',async()=>{
  const {document,calls}=optionsHarness({current:{ok:false,error:'未找到当前 ChatGPT 对话；请先打开要强制备份的对话再重试'}});
  await flush();
  await document.elements.forceCurrent.onclick();
  assert.match(document.elements.message.textContent,/未找到当前 ChatGPT 对话/);
  assert.equal(calls.some(call=>call.op==='run'),false,'no backup is started without a valid id');
});

test('options disables run, force, export and bind while the host status says a backup is running',async()=>{
  const running=statusFixture({running:true,status:{...statusFixture().status,state:'running',phase:'indexing',current:1,total:null}});
  const {document}=optionsHarness({status:running});
  await flush();
  const elements=document.elements;
  for(const id of ['run','forceCurrent','forceAll','export','bind'])assert.equal(elements[id].disabled,true,id+' must be disabled');
  assert.match(elements.summary.textContent,/正在备份/);
  assert.match(elements.progress.textContent,/阶段：indexing/);
});

test('the background finds the current conversation on a chat tab, skipping tabs without content, and errors when there is none',async()=>{
  const active=backgroundHarness({
    tabs:[{id:7,active:true},{id:8,active:false}],
    sendMessage:async id=>{
      if(id===8)return {ok:true,id:'conv-42'};
      throw new Error('Could not establish connection. Receiving end does not exist.');
    },
  });
  const response=await uiRequest(active.listeners[0],{type:'backup-ui',op:'current-conversation'});
  assert.deepEqual(response,{ok:true,result:{id:'conv-42'}});
  assert.deepEqual(active.queryCalls[0],{url:'https://chatgpt.com/*'},'query stays limited to the chat host permission');
  assert.deepEqual(active.sent.map(entry=>entry.id),[7,8],'the active tab is asked first and a tab without content is skipped');
  assert.equal(active.sent[0].message.type,'backup-current-conversation');

  const none=backgroundHarness({tabs:[{id:9,active:false}]});
  const missing=await uiRequest(none.listeners[0],{type:'backup-ui',op:'current-conversation'});
  assert.equal(missing.ok,false);
  assert.match(missing.error,/未找到当前 ChatGPT 对话/);
});

test('the background starts the run detached with the same options and answers before it finishes',async()=>{
  const harness=backgroundHarness();
  let started=null;
  harness.setRunBackup((trigger,options)=>{started={trigger,options};return Promise.resolve({});});
  const response=await uiRequest(harness.listeners[0],{type:'backup-ui',op:'run',options:{forceAll:true}});
  assert.deepEqual(response,{ok:true,result:{started:true}},'the UI is answered immediately, not after the backup');
  await flush();
  assert.deepEqual(started,{trigger:'manual',options:{forceAll:true}},'the engine entry point receives the same options');
  assert.deepEqual(harness.nativeOps,[],'the detached handler does not touch the host connection');
});

test('the background answers the run request while the backup promise is still pending',async()=>{
  const harness=backgroundHarness();
  let release=null;
  harness.setRunBackup(()=>new Promise(resolve=>{release=resolve;}));
  const response=await uiRequest(harness.listeners[0],{type:'backup-ui',op:'run'});
  assert.deepEqual(response,{ok:true,result:{started:true}},'a long backup does not hold the message channel open');
  assert.equal(typeof release,'function','the run started without being awaited');
  release({ok:true});
  await flush();
});

test('a failing detached run records lastError and is visible through status without an unhandled rejection',async t=>{
  const rejections=[];
  const onRejection=reason=>rejections.push(reason);
  process.on('unhandledRejection',onRejection);
  t.after(()=>process.off('unhandledRejection',onRejection));
  const harness=backgroundHarness({
    chat:true,
    nativeHandler:message=>{
      if(message.op==='config')return {enabled:false,times:[],expectedEmail:'person@example.invalid',status:{state:'running'}};
      return {state:'acknowledged'};
    },
    sendMessage:async(id,message)=>{
      if(message.type==='backup-identity')return {ok:true,email:'person@example.invalid'};
      if(message.type==='backup-run')return {ok:false,error:'Listener channel closed' };
      throw new Error('unexpected message '+message.type);
    },
  });
  const response=await uiRequest(harness.listeners[0],{type:'backup-ui',op:'run'});
  assert.deepEqual(response,{ok:true,result:{started:true}});
  for(let i=0;i<8;i++)await flush();
  assert.match(String(harness.stored.lastError),/Listener channel closed/,'the failure survives the detached run');
  assert.ok(harness.nativeOps.includes('run-error'),'the host is told the run failed');
  const status=await uiRequest(harness.listeners[0],{type:'backup-ui',op:'status'});
  assert.equal(status.ok,true);
  assert.equal(status.result.running,false,'the run no longer reports as running');
  assert.match(status.result.lastError,/Listener channel closed/,'the options page can surface the failure');
  assert.deepEqual(rejections,[],'the detached run never leaks an unhandled rejection');
});

test('the options page starts a run without waiting, keeps run disabled and polls status every two seconds',async()=>{
  const status=statusFixture();
  const timers=[];
  const {document,timers:registered}=optionsHarness({
    status,
    timers,
    runResult:{started:true},
    onRun:()=>{status.running=true;status.status={...status.status,state:'running',phase:'repository',current:0,total:null};},
  });
  await flush();
  assert.deepEqual(registered.map(item=>item.ms),[5000],'an idle page only has the slow refresh');
  await document.elements.run.onclick();
  assert.ok(registered.some(item=>item.ms===2000),'a running backup adds the two second poll');
  assert.equal(document.elements.run.disabled,true,'run stays disabled while the host reports running');
  assert.match(document.elements.message.textContent,/后台启动/);
  assert.ok(registered.some(item=>item.ms===2000&&item.cleared!==true));
});

test('the content script identifies /c/ and project /c/ paths and rejects non-conversation pages',async()=>{
  const parse=pathname=>{
    const listeners=[];
    const chrome={runtime:{sendMessage:async()=>({ok:true,result:{}}),onMessage:{addListener:fn=>listeners.push(fn)}}};
    vm.runInNewContext(contentSource,{chrome,location:{origin:'https://chatgpt.com',pathname},URL,URLSearchParams,TextEncoder,Uint8Array,Map,Set,console,document:{cookie:''},setTimeout,clearTimeout,btoa:s=>Buffer.from(s,'binary').toString('base64'),atob:s=>Buffer.from(s,'base64').toString('binary'),crypto:webcrypto});
    return new Promise(resolve=>listeners[0]({type:'backup-current-conversation'},{},response=>resolve(JSON.parse(JSON.stringify(response)))));
  };
  assert.deepEqual(await parse('/c/abc-123'),{ok:true,id:'abc-123'});
  assert.deepEqual(await parse('/g/g-p-project/c/proj-9'),{ok:true,id:'proj-9'});
  const rejected=await parse('/');
  assert.equal(rejected.ok,false);
  assert.match(rejected.error,/不是可识别的 ChatGPT 对话/);
});

test('config exposes the latest complete report only while the pointer is safe and readable',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chatliberate-ui-config-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const host=new BackupHost(root);
  assert.equal(host.config().latestReport,null,'no latest-success yet');
  const reports=path.join(root,'repository','reports');
  fs.mkdirSync(reports,{recursive:true});
  const reportFile=path.join(reports,'run.json');
  fs.writeFileSync(reportFile,JSON.stringify({schemaVersion:1,runId:'run-1',state:'complete',fullRange:true,slot:'slot',scopes:[]}));
  fs.writeFileSync(path.join(root,'latest-success.json'),JSON.stringify({runId:'run-1',reportPath:reportFile}));
  const loaded=host.config().latestReport;
  assert.equal(loaded.runId,'run-1');
  assert.equal(loaded.state,'complete');
  assert.equal(loaded.reportPath,reportFile,'the resolved report path is exposed to the UI');

  fs.writeFileSync(path.join(root,'latest-success.json'),JSON.stringify({runDir:path.join(root,'runs','legacy')}));
  assert.equal(host.config().latestReport,null,'legacy runDir pointers are not reports');
  fs.writeFileSync(path.join(root,'latest-success.json'),JSON.stringify({reportPath:path.join(root,'..','outside.json')}));
  assert.equal(host.config().latestReport,null,'a pointer outside the backup root is rejected');
  fs.writeFileSync(path.join(root,'latest-success.json'),JSON.stringify({reportPath:reportFile}));
  fs.writeFileSync(reportFile,'not json');
  assert.equal(host.config().latestReport,null,'an unreadable report is absent');
  fs.writeFileSync(reportFile,JSON.stringify({runId:'run-1',scopes:[]}));
  assert.equal(host.config().latestReport,null,'a report without state is invalid');
});
