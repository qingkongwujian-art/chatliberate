import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawn} from 'node:child_process';
import {BackupHost} from '../backup-host.mjs';
import {dueSlot,nextRun,shouldRun,scheduleTimes} from '../../apps/backup-extension/schedule.js';
const extensionDir=process.env.CHATLIBERATE_EXTENSION_DIR||'D:/ChatGPT-Backups/setup/edge-extension';
const content=fs.readFileSync(path.join(extensionDir,'content.js'),'utf8');
function conversation(id,extra={}) {
  return {conversation_id:id,title:id,create_time:1700000000,update_time:1700000001,current_node:'a',mapping:{
    root:{id:'root',parent:null,children:['u'],message:null},
    u:{id:'u',parent:'root',children:['a','b'],message:{author:{role:'user'},content:{content_type:'text',parts:['QUESTION']},metadata:{attachments:[{id:'file-abc',name:'document.txt'}]}}},
    a:{id:'a',parent:'u',children:[],message:{author:{role:'assistant'},content:{content_type:'text',parts:['ANSWER-A [Generated](sandbox:/mnt/data/generated.txt)']}}},
    b:{id:'b',parent:'u',children:[],message:{author:{role:'assistant'},content:{content_type:'text',parts:['ANSWER-B']}}},
  },...extra};
}
async function simulate(t,{wrongAccount=false,missingFile=false,projectsBroken=false,overlappingWorkspaces=false,workspaceMismatch=false}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chatliberate-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const host=new BackupHost(root);
  host.handle({op:'enroll',email:'fixture@example.invalid',confirmEmail:'fixture@example.invalid'});
  const requests=[];
  const document={_account:'original-selection',get cookie(){return this._account?'_account='+this._account:'';},set cookie(value){this._account=value.includes('Max-Age=0')?'':value.split(';')[0].split('=')[1];}};
  const fetch=async(input,options={})=>{
    const url=new URL(input,'https://chatgpt.com');requests.push({url,options});
    const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
    if(url.pathname==='/api/auth/session')return json({accessToken:'test-session-not-a-real-token',user:{email:wrongAccount?'other@example.invalid':'fixture@example.invalid'},account:{id:workspaceMismatch&&document._account==='personal'?'unexpected-workspace':document._account}});
    if(url.pathname.includes('/accounts/check'))return json({accounts:{default:{account:{account_id:'personal',name:'Personal alias'}},personal:{account:{account_id:'personal',name:'Personal'}},team:{account:{account_id:'team',name:'Team'}}}});
    const team=options.headers?.['chatgpt-account-id']==='team'&&!overlappingWorkspaces;
    assert.equal(options.cache,'no-store','workspace data must not reuse browser cache');
    if(url.pathname==='/backend-api/conversations'){
      if(team)return json({items:[],total:0});
      return json({items:[{id:url.searchParams.get('is_archived')==='true'?'archived':'ordinary'}],total:1});
    }
    if(url.pathname==='/backend-api/gizmos/snorlax/sidebar')return json(projectsBroken?{unknown:[]}:{items:team?[]:[{gizmo:{id:'project',display:{name:'My Project'}}}]});
    if(url.pathname==='/backend-api/gizmos/project/conversations')return json({items:[{id:'ordinary'}],cursor:null});
    if(url.pathname.endsWith('/interpreter/download'))return missingFile?json({status:'unavailable'}):json({status:'success',download_url:'https://files.example.invalid/generated',file_name:'generated.txt'});
    if(url.pathname.startsWith('/backend-api/conversation/'))return json(conversation(url.pathname.split('/').at(-1)));
    if(url.pathname.startsWith('/backend-api/files/download/'))return missingFile?json({status:'unavailable'}):json({status:'success',download_url:'https://files.example.invalid/document',file_name:'document.txt'});
    if(url.hostname==='files.example.invalid'){
      assert.equal(options.headers.Authorization,undefined,'never send bearer to attachment origin');
      return new Response('DOCUMENT-CONTENT',{headers:{'content-type':'text/plain'}});
    }
    throw new Error('Unexpected test URL '+url.href);
  };
  const listeners=[];
  const chrome={runtime:{sendMessage:async m=>{
    try{return {ok:true,result:host.handle(m)};}catch(e){return {ok:false,error:e.message};}
  },onMessage:{addListener:fn=>listeners.push(fn)}}};
  vm.runInNewContext(content,{chrome,fetch,URL,URLSearchParams,TextEncoder,Uint8Array,Map,Set,console,location:{origin:'https://chatgpt.com'},document,setTimeout:fn=>setTimeout(fn,0),btoa:s=>Buffer.from(s,'binary').toString('base64')});
  const response=await new Promise(resolve=>listeners[0]({type:'backup-run',trigger:'automatic:backup-catchup'},{},resolve));
  assert.equal(document._account,'original-selection','restore original workspace after success or failure');
  return {root,host,response,requests};
}

test('browser pipeline exports separate workspaces, projects, archives, every branch and attachment',async t=>{
  const {root,response,requests}=await simulate(t);
  assert.equal(response.ok,true);assert.equal(response.result.state,'complete');
  const latest=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  const manifest=JSON.parse(fs.readFileSync(path.join(latest.runDir,'manifest.json')));
  assert.equal(manifest.state,'complete');assert.equal(manifest.workspaces.length,2);
  assert.equal(manifest.trigger,'automatic:backup-catchup');
  assert.deepEqual(manifest.routing.checks.map(c=>c.reportedWorkspace),['personal','team']);
  const ws=path.join(latest.runDir,'personal');
  const conversations=JSON.parse(fs.readFileSync(path.join(ws,'conversations.json')));
  assert.equal(conversations.length,2);assert.equal(conversations[0]._projectId,'project');assert.equal(conversations[1].is_archived,true);
  const verification=JSON.parse(fs.readFileSync(path.join(ws,'verification.json')));
  assert.equal(verification.fileCount,3);assert.equal(verification.missingFiles.length,0);assert.equal(verification.indexedCount,2);
  const index=fs.readFileSync(path.join(ws,'INDEX.md'),'utf8');assert.match(index,/Projects/);assert.match(index,/Archived/);
  const project=path.join(ws,'markdown/projects/my-project');
  const md=fs.readFileSync(path.join(project,fs.readdirSync(project)[0]),'utf8');
  assert.match(md,/ANSWER-A/);assert.match(md,/ANSWER-B/);
  assert.match(md,/\.\.\/\.\.\/\.\.\/files\/sandbox-ordinary-a-0\.txt/);assert.doesNotMatch(md,/sandbox:\/mnt\/data/);
  assert.equal(fs.readFileSync(path.join(ws,'files/file-abc.txt'),'utf8'),'DOCUMENT-CONTENT');
  assert.ok(requests.filter(r=>r.url.pathname.includes('/accounts/check')).length===1);
});

test('overlapping workspace IDs prevent a false successful backup',async t=>{
  const {root,response,host}=await simulate(t,{overlappingWorkspaces:true});
  assert.equal(response.result.state,'partial');
  const manifest=JSON.parse(fs.readFileSync(path.join(host.config().status.runDir,'manifest.json')));
  assert.equal(manifest.workspaceOverlap.length,2);
  assert.equal(fs.existsSync(path.join(root,'latest-success.json')),false);
});

test('wrong identity stops before workspace discovery or chat reads',async t=>{
  const {root,response,requests}=await simulate(t,{wrongAccount:true});
  assert.equal(response.ok,false);assert.match(response.error,/account/i);
  assert.equal(requests.length,1);assert.equal(fs.existsSync(path.join(root,'runs')),false);
});

test('server workspace mismatch stops before chat reads and restores selection',async t=>{
  const {host,response,requests}=await simulate(t,{workspaceMismatch:true});
  assert.equal(response.ok,false);assert.match(response.error,/requested workspace/);
  assert.equal(requests.some(r=>r.url.pathname==='/backend-api/conversations'),false);
  assert.equal(host.config().status.state,'failed');
});

test('missing attachment is partial and cannot update latest-success',async t=>{
  const {root,response,host}=await simulate(t,{missingFile:true});
  assert.equal(response.result.state,'partial');assert.equal(fs.existsSync(path.join(root,'latest-success.json')),false);
  const status=host.config().status;
  const v=JSON.parse(fs.readFileSync(path.join(status.runDir,'personal/verification.json')));
  assert.ok(v.missingFiles.length);assert.ok(v.errors.length);assert.equal(status.lastSuccessSlot,undefined);
});

test('unknown project response preserves ordinary chats and explicitly records incomplete scope',async t=>{
  const {host,response}=await simulate(t,{projectsBroken:true});
  assert.equal(response.result.state,'partial');
  const v=JSON.parse(fs.readFileSync(path.join(host.config().status.runDir,'personal/verification.json')));
  assert.equal(v.conversationCount,2);assert.ok(v.errors.some(e=>e.message.includes('Incomplete index')));
});

test('schedule fires at local 20:00, catches missed slot, throttles failures and respects pause',()=>{
  const now=new Date(2026,10,9,20,1);
  const config={enabled:true,expectedEmail:'fixture@example.invalid',hour:20,minute:0,status:{}};
  assert.equal(shouldRun(config,now),true);
  config.status.lastSuccessSlot=dueSlot(now,20,0);assert.equal(shouldRun(config,now),false);
  const tomorrow=new Date(2026,10,10,21);assert.equal(shouldRun(config,tomorrow),true);
  assert.equal(shouldRun(config,tomorrow,tomorrow.getTime()-10*60*1000),false);
  assert.equal(shouldRun({...config,enabled:false},tomorrow),false);
  const morning=new Date(2026,10,10,8);assert.equal(dueSlot(morning,20,0),dueSlot(now,20,0));
  assert.equal(new Date(nextRun(now,20,0)).getDate(),10);
  assert.equal(new Date(nextRun(morning,20,0)).getHours(),20);
});

test('two daily slots distinguish lunch and evening, catch up across days, and validate settings',()=>{
  const times=[{hour:12,minute:30},{hour:18,minute:0}];
  const config={enabled:true,expectedEmail:'fixture@example.invalid',times,status:{}};
  const lunch=new Date(2026,10,11,12,30), evening=new Date(2026,10,11,18);
  assert.equal(shouldRun(config,lunch),true);
  config.status={lastSuccessSlot:dueSlot(lunch,config),lastSuccessAt:new Date(2026,10,11,17,59).toISOString()};
  assert.equal(shouldRun(config,new Date(2026,10,11,17,59)),false);
  assert.equal(shouldRun(config,evening,new Date(2026,10,11,17,59).getTime()),true,'successful lunch slot must not throttle evening');
  assert.equal(dueSlot(new Date(2026,10,12,8),config),evening.toISOString());
  assert.equal(dueSlot(new Date(2026,10,13,14),config),new Date(2026,10,13,12,30).toISOString());
  assert.equal(shouldRun(config,evening,evening.getTime()-1000),false,'failed attempts remain throttled');
  assert.deepEqual(scheduleTimes({times:[times[1],times[0]]}),times);
  assert.throws(()=>scheduleTimes({times:[times[0],times[0]]}),/Duplicate/);
  assert.throws(()=>scheduleTimes({times:[{hour:24,minute:0}]}),/Invalid/);
});

test('browser installs both daily alarms and removes obsolete single-time alarms',async()=>{
  const alarms=new Map([['backup-daily',{name:'backup-daily'}],['backup-daily-2000',{name:'backup-daily-2000'}],['unrelated',{name:'unrelated'}]]);
  const listener={addListener(){}};
  const context={nextRun,shouldRun,scheduleTimes,Map,Set,Date,chrome:{alarms:{async create(name,spec){alarms.set(name,{name,...spec});},async getAll(){return [...alarms.values()];},async clear(name){return alarms.delete(name);},onAlarm:listener},runtime:{onStartup:listener,onInstalled:listener,onMessage:listener},action:{onClicked:listener}}};
  const source=fs.readFileSync('apps/backup-extension/background.js','utf8').replace(/^import[^\n]+\n/,'');
  vm.runInNewContext(source+'\nglobalThis.installTestAlarms=setupAlarms; native=async()=>({ok:true});',context);
  await context.installTestAlarms({times:[{hour:12,minute:30},{hour:18,minute:0}]});
  assert.deepEqual([...alarms.keys()].sort(),['backup-catchup','backup-daily-1230','backup-daily-1800','unrelated']);
  for(const [name,hour,minute] of [['backup-daily-1230',12,30],['backup-daily-1800',18,0]]){const when=new Date(alarms.get(name).when);assert.equal(when.getHours(),hour);assert.equal(when.getMinutes(),minute);assert.ok(when.getTime()>Date.now());}
  assert.equal(alarms.get('backup-catchup').periodInMinutes,5);
});

test('backup spanning a scheduled time only satisfies the slot in which it started',t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date(2026,10,11,17,59)});
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chatliberate-slot-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const host=new BackupHost(root);host.handle({op:'enroll',email:'fixture@example.invalid',confirmEmail:'fixture@example.invalid'});
  host.handle({op:'settings',enabled:true,times:[{hour:18,minute:0},{hour:12,minute:30}]});
  assert.throws(()=>host.handle({op:'settings',enabled:true,times:[{hour:12,minute:30},{hour:12,minute:30}]}),/Duplicate/);
  host.handle({op:'begin',email:'fixture@example.invalid',accounts:[{id:'personal'}]});
  host.handle({op:'workspace',id:'personal'});
  host.handle({op:'finish-workspace',workspaceId:'personal',index:[],errors:[]});
  t.mock.timers.setTime(new Date(2026,10,11,18,2).getTime());host.handle({op:'finish'});
  assert.equal(host.config().status.lastSuccessSlot,new Date(2026,10,11,12,30).toISOString());
  assert.equal(shouldRun(host.config(),new Date(),new Date(2026,10,11,17,59).getTime()),true);
});

test('native host protocol launches through actual Node entry and handles framed messages',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chatliberate-native-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const child=spawn(process.execPath,['scripts/backup-host.mjs'],{env:{...process.env,CHATLIBERATE_BACKUP_ROOT:root},stdio:['pipe','pipe','pipe']});
  const body=Buffer.from(JSON.stringify({op:'config',requestId:42}));const header=Buffer.alloc(4);header.writeUInt32LE(body.length);
  let output=Buffer.alloc(0),stderr='';child.stdout.on('data',c=>{output=Buffer.concat([output,c]);});child.stderr.on('data',c=>{stderr+=c;});
  child.stdin.end(Buffer.concat([header,body]));
  const code=await new Promise(resolve=>child.on('close',resolve));assert.equal(code,0,stderr);
  const length=output.readUInt32LE();assert.equal(output.length,length+4);
  const reply=JSON.parse(output.subarray(4));assert.equal(reply.id,42);assert.equal(reply.ok,true);assert.deepEqual(reply.result.times,[{hour:12,minute:30},{hour:18,minute:0}]);
});

test('host rejects traversal, wrong transfer offsets, missing conversations and keeps failed artifacts',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chatliberate-host-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const host=new BackupHost(root);host.handle({op:'enroll',email:'a@example.invalid',confirmEmail:'a@example.invalid'});
  assert.throws(()=>host.handle({op:'begin',email:'wrong@example.invalid',accounts:[{id:'personal'}]}),/Wrong account/);
  host.handle({op:'begin',email:'a@example.invalid',accounts:[{id:'personal'}]});
  host.handle({op:'workspace',id:'personal'});
  assert.throws(()=>host.handle({op:'chunk',workspaceId:'personal',kind:'file',id:'../escape',data:'',offset:0,last:true}),/Unsafe/);
  assert.throws(()=>host.handle({op:'chunk',workspaceId:'personal',kind:'file',id:'file',data:'',offset:1,last:true}),/offset/);
  const result=host.handle({op:'finish-workspace',workspaceId:'personal',index:[{id:'missing'}],errors:[]});
  assert.equal(result.state,'partial');host.handle({op:'finish'});assert.equal(host.config().status.state,'partial');
  assert.equal(fs.existsSync(path.join(root,'latest-success.json')),false);
});
