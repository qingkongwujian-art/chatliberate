import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawn} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {BackupHost} from '../backup-host.mjs';
import {accountKey} from '../backup-repository.mjs';
import {fetchWithRetry} from '../../packages/core/dist/index.js';
import {dueSlot,nextRun,shouldRun,scheduleTimes} from '../../apps/backup-extension/schedule.js';
const extensionDir=process.env.CHATLIBERATE_EXTENSION_DIR||'D:/ChatGPT-Backups/setup/edge-extension';
const content=fs.readFileSync(path.join(extensionDir,'content.js'),'utf8');
const EMAIL='fixture@example.invalid';

function listing(id,{title=id,updateTime=1700000100,archived=false}={}) {
  return {id,title,create_time:updateTime-100,update_time:updateTime,is_archived:archived};
}
function conversation(item,extra={}) {
  const id=item.id;
  const metadata=id==='ordinary'?{attachments:[{id:'file-abc',name:'document.txt'}]}:{};
  return {conversation_id:id,title:item.title,create_time:item.create_time,update_time:item.update_time,current_node:'a',mapping:{
    root:{id:'root',parent:null,children:['u'],message:null},
    u:{id:'u',parent:'root',children:['a','b'],message:{author:{role:'user'},content:{content_type:'text',parts:['QUESTION']},metadata}},
    a:{id:'a',parent:'u',children:[],message:{author:{role:'assistant'},content:{content_type:'text',parts:['ANSWER-A [Generated](sandbox:/mnt/data/generated.txt)']}}},
    b:{id:'b',parent:'u',children:[],message:{author:{role:'assistant'},content:{content_type:'text',parts:['ANSWER-B']}}},
  },...extra};
}
function freshState(overrides={}) {
  return {
    workspaces:{
      personal:{ordinary:[listing('ordinary',{title:'Ordinary',updateTime:1700000100})],archived:[listing('archived',{title:'Archived',updateTime:1700000200,archived:true})],projects:[{id:'project',name:'My Project',conversations:[listing('project-chat',{title:'Project chat',updateTime:1700000300})]}]},
      team:{ordinary:[],archived:[],projects:[]},
    },
    wrongAccount:false,
    mismatch:[],
    projectsBroken:[],
    failFiles:false,
    failDetail:[],
    failAux:[],
    ...overrides,
  };
}
function findItem(state,id) {
  for(const data of Object.values(state.workspaces)) {
    for(const item of [...data.ordinary,...data.archived,...data.projects.flatMap(project=>project.conversations)]) if(item.id===id) return item;
  }
  throw new Error('Unknown fixture conversation '+id);
}
function scopePath(root,workspaceId='personal') {
  return path.join(root,'repository','accounts',accountKey(EMAIL),'workspaces',workspaceId);
}
function readMeta(root,id,workspaceId='personal') {
  return JSON.parse(fs.readFileSync(path.join(scopePath(root,workspaceId),'conversations',id,'meta.json'),'utf8'));
}
function requestKind(requests) {
  return {
    detail:requests.filter(r=>/^\/backend-api\/conversation\/[^/]+$/.test(r.url.pathname)),
    attachment:requests.filter(r=>r.url.pathname.startsWith('/backend-api/files/download/')||r.url.pathname.endsWith('/interpreter/download')),
    index:requests.filter(r=>r.url.pathname==='/backend-api/conversations'||r.url.pathname==='/backend-api/gizmos/snorlax/sidebar'||r.url.pathname.startsWith('/backend-api/gizmos/')),
  };
}

async function simulate(t,{state=freshState(),throttleMs}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chatliberate-engine-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const host=new BackupHost(root);
  host.handle({op:'enroll',email:EMAIL,confirmEmail:EMAIL});
  if(throttleMs!==undefined) {
    const config=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8'));
    fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({...config,throttleMs}));
  }
  const requests=[],timers=[];
  const document={_account:'original-selection',get cookie(){return this._account?'_account='+this._account:'';},set cookie(value){this._account=value.includes('Max-Age=0')?'':value.split(';')[0].split('=')[1];}};
  const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
  const fetch=async(input,options={})=>{
    const url=new URL(input,'https://chatgpt.com');requests.push({url,options});
    if(url.pathname==='/api/auth/session'){
      const selected=document._account;
      return json({accessToken:'test-session-not-a-real-token',user:{email:state.wrongAccount?'other@example.invalid':EMAIL},account:{id:state.mismatch.includes(selected)?'unexpected-workspace':selected}});
    }
    if(url.pathname.includes('/accounts/check'))return json({accounts:{default:{account:{account_id:'personal',name:'Personal alias'}},personal:{account:{account_id:'personal',name:'Personal'}},team:{account:{account_id:'team',name:'Team'}}}});
    const workspace=options.headers?.['chatgpt-account-id'];
    const data=state.workspaces[workspace];
    if(url.pathname.startsWith('/backend-api/'))assert.equal(options.cache,'no-store','workspace data must not reuse browser cache');
    if(url.pathname==='/backend-api/conversations'){
      const archived=url.searchParams.get('is_archived')==='true';
      const list=archived?data?.archived??[]:data?.ordinary??[];
      const offset=Number(url.searchParams.get('offset')||0),limit=Number(url.searchParams.get('limit')||100);
      return json({items:list.slice(offset,offset+limit),total:list.length});
    }
    if(url.pathname==='/backend-api/gizmos/snorlax/sidebar'){
      if(state.projectsBroken.includes(workspace))return json({unknown:[]});
      return json({items:(data?.projects??[]).map(project=>({gizmo:{id:project.id,display:{name:project.name}}}))});
    }
    if(url.pathname.startsWith('/backend-api/gizmos/')&&url.pathname.endsWith('/conversations')){
      const projectId=url.pathname.split('/')[3];
      const project=(data?.projects??[]).find(item=>item.id===projectId);
      return json({items:project?.conversations??[],has_more:false});
    }
    if(url.pathname.endsWith('/interpreter/download')){
      if(state.failFiles)return json({status:'unavailable'});
      return json({status:'success',download_url:'https://files.example.invalid/generated.txt',file_name:'generated.txt'});
    }
    if(url.pathname.startsWith('/backend-api/files/download/')){
      const fileId=url.pathname.split('/').pop();
      if(state.failFiles)return json({status:'unavailable'});
      return json({status:'success',download_url:'https://files.example.invalid/'+fileId+'.txt',file_name:'document.txt'});
    }
    if(url.pathname.startsWith('/backend-api/conversation/')){
      const id=url.pathname.split('/')[3];
      if(state.failDetail.includes(id))return json({detail:'unavailable'},404);
      return json(conversation(findItem(state,id)));
    }
    if(url.pathname==='/backend-api/memories'){
      if(state.failAux.includes(workspace))return json({},404);
      return json({memories:[{id:'m-1',content:'Remember the fixture',enabled:true}]});
    }
    if(url.pathname==='/backend-api/user_system_messages')return json({about_user:'Fixture user',about_model:'Be concise'});
    if(url.hostname==='files.example.invalid'){
      assert.equal(options.headers?.Authorization,undefined,'never send bearer to attachment origin');
      return new Response(url.pathname.endsWith('generated.txt')?'GENERATED-CONTENT':'DOCUMENT-CONTENT',{headers:{'content-type':'text/plain'}});
    }
    throw new Error('Unexpected test URL '+url.href);
  };
  const listeners=[];
  const chrome={runtime:{sendMessage:async m=>{
    try{return {ok:true,result:host.handle(m)};}
    catch(e){return {ok:false,error:e.message};}
  },onMessage:{addListener:fn=>listeners.push(fn)}}};
  vm.runInNewContext(content,{chrome,fetch,URL,URLSearchParams,TextEncoder,Uint8Array,Map,Set,console,location:{origin:'https://chatgpt.com'},document,
    setTimeout:(fn,ms)=>{timers.push(ms);return setTimeout(fn,0);},btoa:s=>Buffer.from(s,'binary').toString('base64'),atob:s=>Buffer.from(s,'base64').toString('binary'),crypto:webcrypto});
  const run=async(trigger='manual',options)=>{
    const response=await new Promise(resolve=>listeners[0]({type:'backup-run',trigger,options},{},resolve));
    assert.equal(document._account,'original-selection','restore original workspace after success or failure');
    return response;
  };
  return {root,host,document,state,requests,timers,run};
}

test('initial run fills independent repository scopes, raw/meta/markdown/files/aux and a report',async t=>{
  const {root,requests,run}=await simulate(t);
  const response=await run('automatic:backup-catchup');
  assert.equal(response.ok,true);assert.equal(response.result.state,'complete');
  const latest=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  assert.equal(typeof latest.runId,'string');
  assert.equal(latest.runDir,undefined);
  assert.ok(latest.reportPath.startsWith(path.join(root,'repository','reports')));
  const report=JSON.parse(fs.readFileSync(latest.reportPath));
  assert.equal(report.state,'complete');assert.equal(report.trigger,'automatic:backup-catchup');
  assert.equal(report.scopes.length,2);
  const personal=report.scopes.find(scope=>scope.workspaceId==='personal');
  assert.equal(personal.state,'complete');assert.equal(personal.indexComplete,true);
  assert.equal(personal.counts.scanned,3);assert.equal(personal.counts.new,3);
  assert.equal(personal.requests.detail,3);assert.equal(personal.requests.attachment,4);
  assert.equal(personal.auxiliary.memory,'updated');assert.equal(personal.auxiliary.customInstructions,'updated');
  assert.ok(personal.counts.attachmentsDownloaded>=4);
  assert.ok(personal.requests.index>=3);

  const scope=scopePath(root);
  for(const id of ['ordinary','archived','project-chat']) {
    assert.ok(fs.existsSync(path.join(scope,'conversations',id,'raw.json')),id+' raw');
    assert.ok(fs.existsSync(path.join(scope,'conversations',id,'meta.json')),id+' meta');
  }
  assert.equal(fs.readFileSync(path.join(scope,'files','file-abc.txt'),'utf8'),'DOCUMENT-CONTENT');
  assert.equal(fs.readFileSync(path.join(scope,'files','sandbox-ordinary-a-0.txt'),'utf8'),'GENERATED-CONTENT');
  assert.equal(readMeta(root,'archived').listing.archived,true);
  const projectMeta=readMeta(root,'project-chat');
  assert.equal(projectMeta.listing.projectId,'project');
  assert.equal(projectMeta.listing.projectName,'My Project');
  assert.ok(fs.existsSync(path.join(scope,'auxiliary','memory.json')));
  assert.ok(fs.existsSync(path.join(scope,'auxiliary','custom-instructions.json')));
  const index=fs.readFileSync(path.join(scope,'INDEX.md'),'utf8');
  assert.match(index,/Projects/);assert.match(index,/Archived/);
  const projectDir=path.join(scope,'markdown','projects','my-project');
  const projectMarkdown=fs.readFileSync(path.join(projectDir,fs.readdirSync(projectDir)[0]),'utf8');
  assert.match(projectMarkdown,/ANSWER-A/);assert.match(projectMarkdown,/ANSWER-B/);
  assert.ok(fs.existsSync(path.join(scopePath(root,'team'),'workspace.json')));
  assert.ok(requests.some(r=>r.url.searchParams.get('is_archived')==='true'));
  assert.ok(requests.some(r=>r.url.pathname==='/backend-api/gizmos/project/conversations'));
  assert.ok(requests.every(r=>!r.url.href.includes('test-vokdjgs')),'no token in request URLs');
});

test('an immediate identical run requests zero details and zero attachments but still scans every list',async t=>{
  const {root,requests,run}=await simulate(t);
  const first=await run();assert.equal(first.result.state,'complete');
  const firstLatest=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  const markdownBefore=fs.readFileSync(path.join(scopePath(root),'INDEX.md'),'utf8');
  requests.length=0;
  const second=await run();assert.equal(second.result.state,'complete');
  const kinds=requestKind(requests);
  assert.equal(kinds.detail.length,0,'unchanged healthy conversations must not be fetched');
  assert.equal(kinds.attachment.length,0,'healthy attachments must not be downloaded');
  assert.ok(kinds.index.length>=3,'index, archive and project lists are still scanned');
  assert.ok(requests.some(r=>r.url.searchParams.get('is_archived')==='true'));
  const latest=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  assert.notEqual(latest.runId,firstLatest.runId);
  assert.equal(fs.readFileSync(path.join(scopePath(root),'INDEX.md'),'utf8'),markdownBefore);
  const report=JSON.parse(fs.readFileSync(latest.reportPath));
  const personal=report.scopes.find(scope=>scope.workspaceId==='personal');
  assert.equal(personal.counts.skipped,3);assert.equal(personal.requests.detail,0);
});

test('a changed and a new conversation are the only detail requests; deleted snapshots are retained',async t=>{
  const {root,state,requests,run}=await simulate(t);
  await run();
  state.workspaces.personal.ordinary[0]={...state.workspaces.personal.ordinary[0],title:'Ordinary renamed',update_time:1700000400};
  state.workspaces.personal.ordinary.push(listing('fresh',{title:'Fresh',updateTime:1700000500}));
  state.workspaces.personal.archived=[];
  requests.length=0;
  const response=await run();assert.equal(response.result.state,'complete');
  const kinds=requestKind(requests);
  assert.deepEqual(kinds.detail.map(r=>r.url.pathname.split('/').pop()).sort(),['fresh','ordinary']);
  const latest=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  const report=JSON.parse(fs.readFileSync(latest.reportPath));
  const personal=report.scopes.find(scope=>scope.workspaceId==='personal');
  assert.equal(personal.counts.new,1);assert.equal(personal.counts.updated,1);
  assert.equal(personal.counts.skipped,1);assert.equal(personal.counts.cloudMissing,1);
  const archivedMeta=readMeta(root,'archived');
  assert.ok(archivedMeta.cloudMissing&&typeof archivedMeta.cloudMissing.at==='string');
  assert.equal(fs.existsSync(path.join(scopePath(root),'conversations','archived','raw.json')),true,'deleted raw is retained');
  assert.equal(readMeta(root,'ordinary').title,'Ordinary renamed');
});

test('an identity mismatch in one workspace is partial, reads no chats there and leaves the other scope complete',async t=>{
  const {root,requests,run}=await simulate(t,{state:freshState({mismatch:['personal']})});
  const response=await run();assert.equal(response.result.state,'partial');
  assert.equal(fs.existsSync(path.join(root,'latest-success.json')),false);
  const personalReads=requests.filter(r=>r.options.headers?.['chatgpt-account-id']==='personal'&&r.url.pathname.startsWith('/backend-api/conversations'));
  assert.equal(personalReads.length,0,'identity failure must not read that workspace chats');
  const latest=JSON.parse(fs.readFileSync(path.join(root,'status.json')));
  const report=JSON.parse(fs.readFileSync(latest.reportPath));
  const personal=report.scopes.find(scope=>scope.workspaceId==='personal');
  const team=report.scopes.find(scope=>scope.workspaceId==='team');
  assert.equal(personal.state,'partial');assert.equal(personal.indexComplete,false);
  assert.ok(personal.errors.length);
  assert.equal(team.state,'complete');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'status.json'))).lastSuccessAt,undefined);
});

test('an incomplete index keeps discovered bodies, marks the workspace partial and blocks latest-success',async t=>{
  const {root,run}=await simulate(t,{state:freshState({projectsBroken:['personal']})});
  const response=await run();assert.equal(response.result.state,'partial');
  assert.equal(fs.existsSync(path.join(root,'latest-success.json')),false);
  const status=JSON.parse(fs.readFileSync(path.join(root,'status.json')));
  const report=JSON.parse(fs.readFileSync(status.reportPath));
  const personal=report.scopes.find(scope=>scope.workspaceId==='personal');
  assert.equal(personal.state,'partial');assert.equal(personal.indexComplete,false);
  assert.ok(personal.errors.some(error=>error.category==='index'));
  assert.equal(fs.existsSync(path.join(scopePath(root),'conversations','ordinary','raw.json')),true,'discovered bodies stay saved');
  assert.equal(fs.existsSync(path.join(scopePath(root),'conversations','archived','raw.json')),true);
});

test('an attachment failure keeps the committed body; the next run repairs files without a detail request',async t=>{
  const {root,state,requests,run}=await simulate(t,{state:freshState({failFiles:true})});
  const first=await run();assert.equal(first.result.state,'partial');
  assert.equal(fs.existsSync(path.join(root,'latest-success.json')),false);
  assert.equal(fs.existsSync(path.join(scopePath(root),'conversations','ordinary','raw.json')),true,'body is committed before attachments');
  assert.equal(fs.existsSync(path.join(scopePath(root),'files','file-abc.txt')),false);
  const firstReport=JSON.parse(fs.readFileSync(JSON.parse(fs.readFileSync(path.join(root,'status.json'))).reportPath));
  const personalFirst=firstReport.scopes.find(scope=>scope.workspaceId==='personal');
  assert.ok(personalFirst.errors.some(error=>error.category==='attachment'));
  assert.ok(personalFirst.errors.filter(error=>error.category==='attachment').length>=2);

  state.failFiles=false;requests.length=0;
  const second=await run();assert.equal(second.result.state,'complete');
  const kinds=requestKind(requests);
  assert.equal(kinds.detail.length,0,'repair must not re-fetch conversation detail');
  assert.equal(kinds.attachment.length,4);
  assert.equal(fs.readFileSync(path.join(scopePath(root),'files','file-abc.txt'),'utf8'),'DOCUMENT-CONTENT');
  assert.equal(fs.readFileSync(path.join(scopePath(root),'files','sandbox-ordinary-a-0.txt'),'utf8'),'GENERATED-CONTENT');
  const latest=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  const report=JSON.parse(fs.readFileSync(latest.reportPath));
  assert.equal(report.state,'complete');
  assert.ok(report.scopes.find(scope=>scope.workspaceId==='personal').counts.attachmentsDownloaded>=4);
});

test('restart after an interrupted commit recovers the previous snapshot and rebuilds a missing catalog',async t=>{
  const {root,requests,run}=await simulate(t);
  await run();
  const scope=scopePath(root);
  // Simulate a crash between moving the old pair aside and swapping the new one.
  fs.renameSync(path.join(scope,'conversations','ordinary','raw.json'),path.join(scope,'conversations','ordinary','raw.previous.json'));
  fs.renameSync(path.join(scope,'conversations','ordinary','meta.json'),path.join(scope,'conversations','ordinary','meta.previous.json'));
  fs.writeFileSync(path.join(scope,'conversations','ordinary','.raw.part'),'stale-transfer');
  fs.rmSync(path.join(scope,'catalog.json'));
  requests.length=0;
  const response=await run();assert.equal(response.result.state,'complete');
  assert.equal(fs.existsSync(path.join(scope,'conversations','ordinary','raw.previous.json')),false);
  assert.equal(fs.existsSync(path.join(scope,'conversations','ordinary','.raw.part')),false);
  assert.ok(fs.existsSync(path.join(scope,'conversations','ordinary','raw.json')));
  assert.ok(fs.existsSync(path.join(scope,'catalog.json')),'catalog rebuilt from durable metadata');
  const kinds=requestKind(requests);
  assert.equal(kinds.detail.length,0,'restored healthy snapshots are not re-downloaded');
  assert.ok(fs.existsSync(path.join(root,'latest-success.json')));
});

test('forceCurrent completes a scope but cannot satisfy the full-range success pointer',async t=>{
  const {root,run}=await simulate(t);
  const response=await run('manual',{forceCurrent:true,forceConversationIds:['ordinary']});
  assert.equal(response.result.state,'complete');
  assert.equal(fs.existsSync(path.join(root,'latest-success.json')),false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'status.json'))).lastSuccessAt,undefined);
});

test('force current fetches exactly the selected conversation and leaves full-range success untouched',async t=>{
  const {root,requests,run}=await simulate(t);
  assert.equal((await run()).result.state,'complete');
  const latestBefore=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  const statusBefore=JSON.parse(fs.readFileSync(path.join(root,'status.json')));
  requests.length=0;
  const response=await run('manual',{forceCurrent:true,forceConversationIds:['ordinary']});
  assert.equal(response.result.state,'complete');
  const kinds=requestKind(requests);
  assert.deepEqual(kinds.detail.map(r=>r.url.pathname.split('/').pop()),['ordinary'],'only the forced conversation is fetched');
  assert.equal(kinds.attachment.length,0,'healthy attachments are reused');
  const status=JSON.parse(fs.readFileSync(path.join(root,'status.json')));
  assert.equal(status.fullRange,false);
  assert.equal(status.state,'complete');
  assert.equal(status.lastSuccessAt,statusBefore.lastSuccessAt,'force current never moves the success time');
  assert.equal(status.lastSuccessSlot,statusBefore.lastSuccessSlot);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'latest-success.json'))),latestBefore,'force current never moves the full-range pointer');
  const report=JSON.parse(fs.readFileSync(status.reportPath));
  assert.equal(report.fullRange,false);
  assert.equal(report.scopes.find(scope=>scope.workspaceId==='personal').counts.forced,1);
  assert.equal(report.scopes.find(scope=>scope.workspaceId==='team').counts.forced,0);
});

test('force all bypasses freshness for every conversation but reuses healthy attachments',async t=>{
  const {root,requests,run}=await simulate(t);
  assert.equal((await run()).result.state,'complete');
  requests.length=0;
  const response=await run('manual',{forceAll:true});
  assert.equal(response.result.state,'complete');
  const kinds=requestKind(requests);
  assert.deepEqual(kinds.detail.map(r=>r.url.pathname.split('/').pop()).sort(),['archived','ordinary','project-chat'],'every conversation detail is refreshed');
  assert.equal(kinds.attachment.length,0,'healthy attachments must never be re-downloaded');
  const status=JSON.parse(fs.readFileSync(path.join(root,'status.json')));
  assert.equal(status.fullRange,true);
  const report=JSON.parse(fs.readFileSync(status.reportPath));
  const personal=report.scopes.find(scope=>scope.workspaceId==='personal');
  assert.equal(personal.counts.forced,3);
  assert.equal(personal.counts.skipped,0);
  assert.equal(personal.counts.attachmentsDownloaded,0,'healthy attachments are not downloaded again');
});

test('force current without an id is rejected; an absent or ambiguous id finishes as partial but preserves completed work',async t=>{
  // No usable id at all is a client error: nothing has started yet.
  const missingOption=await simulate(t);
  const rejected=await missingOption.run('manual',{forceCurrent:true});
  assert.equal(rejected.ok,false);
  assert.match(rejected.error,/有效的对话 ID/);
  assert.equal(fs.existsSync(path.join(missingOption.root,'latest-success.json')),false);

  // Zero scopes: the scan still backed everything up. The run must finish and
  // report the force-current failure as a run-level partial error, not abort.
  const absent=await simulate(t);
  const notFound=await absent.run('manual',{forceCurrent:true,forceConversationIds:['not-in-any-scope']});
  assert.equal(notFound.ok,true,'the completed scan must not be discarded by a force-current scope error');
  assert.equal(notFound.result.state,'partial');
  assert.match(notFound.result.forceCurrentError,/不在任何可访问的备份范围/);
  assert.equal(fs.existsSync(path.join(absent.root,'latest-success.json')),false,'a partial run never moves the full-range pointer');
  const absentStatus=JSON.parse(fs.readFileSync(path.join(absent.root,'status.json')));
  assert.equal(absentStatus.state,'partial');
  assert.equal(absentStatus.lastSuccessAt,undefined);
  const absentReport=JSON.parse(fs.readFileSync(absentStatus.reportPath));
  assert.equal(absentReport.state,'partial');
  assert.ok(absentReport.errors.some(error=>error.category==='force-current'&&/不在任何可访问的备份范围/.test(error.message)));
  assert.ok(fs.existsSync(path.join(scopePath(absent.root),'conversations','ordinary','raw.json')),'completed conversation snapshots stay durably committed');

  // More than one scope: same partial outcome with the ambiguity message.
  const ambiguousState=freshState();
  ambiguousState.workspaces.team.ordinary=[listing('ordinary',{title:'Ordinary in team',updateTime:1700000100})];
  const ambiguous=await simulate(t,{state:ambiguousState});
  const multiple=await ambiguous.run('manual',{forceCurrent:true,forceConversationIds:['ordinary']});
  assert.equal(multiple.ok,true);
  assert.equal(multiple.result.state,'partial');
  assert.match(multiple.result.forceCurrentError,/同时属于多个备份范围/);
  assert.equal(fs.existsSync(path.join(ambiguous.root,'latest-success.json')),false);
  const multipleStatus=JSON.parse(fs.readFileSync(path.join(ambiguous.root,'status.json')));
  assert.equal(multipleStatus.state,'partial');
  assert.equal(multipleStatus.lastSuccessAt,undefined);
  const multipleReport=JSON.parse(fs.readFileSync(multipleStatus.reportPath));
  assert.ok(multipleReport.errors.some(error=>error.category==='force-current'&&/同时属于多个备份范围/.test(error.message)));
});

test('429 honors Retry-After but caps the wait; fallback backoff is bounded; auth/404 stay classified',async t=>{
  const originalFetch=globalThis.fetch,originalSetTimeout=globalThis.setTimeout;
  const waits=[];let calls=0;
  globalThis.fetch=async()=>{calls+=1;return calls===1?new Response('',{status:429,headers:{'retry-after':'9999'}}):new Response('{}',{status:200});};
  globalThis.setTimeout=(fn,ms)=>{waits.push(ms);fn();return 0;};
  try{
    await fetchWithRetry('https://example.invalid/request',{});
  } finally {
    globalThis.fetch=originalFetch;globalThis.setTimeout=originalSetTimeout;
  }
  assert.deepEqual(waits,[120000],'Retry-After seconds are honored but capped');

  waits.length=0;calls=0;
  globalThis.fetch=async()=>{calls+=1;return calls<3?new Response('',{status:429}):new Response('{}',{status:200});};
  globalThis.setTimeout=(fn,ms)=>{waits.push(ms);fn();return 0;};
  try{await fetchWithRetry('https://example.invalid/request',{});}finally{globalThis.fetch=originalFetch;globalThis.setTimeout=originalSetTimeout;}
  assert.deepEqual(waits,[1000,2000]);

  globalThis.fetch=async()=>new Response('',{status:401});
  try{await assert.rejects(fetchWithRetry('https://example.invalid/request',{}),error=>error.authError===true);}finally{globalThis.fetch=originalFetch;}
  globalThis.fetch=async()=>new Response('',{status:404});
  try{await assert.rejects(fetchWithRetry('https://example.invalid/request',{}),error=>error.noRetry===true);}finally{globalThis.fetch=originalFetch;}
});

test('the engine throttles with a 1500ms default, clamps lower values and accepts a higher configured value',async t=>{
  const {root,run,timers}=await simulate(t);
  await run();
  assert.ok(timers.includes(1500),'default throttle is at least 1500ms');
  const configFile=path.join(root,'config.json');
  const config=JSON.parse(fs.readFileSync(configFile,'utf8'));
  fs.writeFileSync(configFile,JSON.stringify({...config,throttleMs:100}));
  timers.length=0;
  await run();
  assert.ok(timers.includes(1500),'values below the floor are clamped');
  fs.writeFileSync(configFile,JSON.stringify({...config,throttleMs:5000}));
  timers.length=0;
  await run();
  assert.ok(timers.includes(5000),'a larger configured throttle is honored');
});

test('reports, status and logs contain counts and sanitized errors but no titles, chat text, tokens or URLs',async t=>{
  const {root,state,run}=await simulate(t,{state:freshState({failDetail:['ordinary']})});
  const response=await run();assert.equal(response.result.state,'partial');
  const statusText=fs.readFileSync(path.join(root,'status.json'),'utf8');
  const status=JSON.parse(statusText);
  const reportText=fs.readFileSync(status.reportPath,'utf8');
  const report=JSON.parse(reportText);
  const log=fs.readFileSync(path.join(root,'backup.log'),'utf8');
  for(const text of [statusText,reportText,log]) {
    assert.doesNotMatch(text,/Ordinary|Archived|Project chat|QUESTION|ANSWER-A|ANSWER-B/);
    assert.doesNotMatch(text,/test-vokdjgs|Bearer\s+\S+|eyJ[A-Za-z0-9_.-]+/);
    assert.doesNotMatch(text,/https?:\/\//);
  }
  const personal=report.scopes.find(scope=>scope.workspaceId==='personal');
  assert.ok(personal.errors.some(error=>error.category==='detail'));
  assert.ok(personal.requests&&typeof personal.requests.detail==='number');
  assert.ok(fs.existsSync(path.join(scopePath(root),'conversations','ordinary','raw.json'))===false,'failed detail leaves no fake snapshot');
});

test('schedule fires at local 20:00, catches missed slot, throttles failures and respects pause',()=>{
  const now=new Date(2026,10,9,20,1);
  const config={enabled:true,expectedEmail:EMAIL,hour:20,minute:0,status:{}};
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
  const config={enabled:true,expectedEmail:EMAIL,times,status:{}};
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
  const host=new BackupHost(root);host.handle({op:'enroll',email:EMAIL,confirmEmail:EMAIL});
  host.handle({op:'settings',enabled:true,times:[{hour:18,minute:0},{hour:12,minute:30}]});
  assert.throws(()=>host.handle({op:'settings',enabled:true,times:[{hour:12,minute:30},{hour:12,minute:30}]}),/Duplicate/);
  host.handle({op:'begin',email:EMAIL,accounts:[{id:'personal'}]});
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

test('automatic catch-up and manual entry points share one incremental engine and per-run reports',async t=>{
  const {root,host,run}=await simulate(t);
  const automatic=await run('automatic:backup-catchup');
  assert.equal(automatic.result.state,'complete');
  const first=host.config().status;
  assert.equal(typeof first.runId,'string');
  assert.equal(first.fullRange,true);
  assert.equal(typeof first.reportPath,'string');
  const firstReport=JSON.parse(fs.readFileSync(first.reportPath));
  assert.equal(firstReport.schemaVersion,1);
  assert.equal(firstReport.trigger,'automatic:backup-catchup');
  assert.equal(firstReport.state,'complete');
  const reports=()=>fs.readdirSync(path.join(root,'repository','reports')).sort();
  assert.equal(reports().length,1,'only the engine writes run reports');
  const manual=await run();
  assert.equal(manual.result.state,'complete');
  const second=host.config().status;
  assert.notEqual(second.runId,first.runId);
  const secondReport=JSON.parse(fs.readFileSync(second.reportPath));
  assert.equal(secondReport.trigger,'manual');
  assert.equal(secondReport.fullRange,true);
  assert.equal(secondReport.scopes.length,2);
  for(const scope of secondReport.scopes){
    assert.equal(scope.state,'complete');
    assert.equal(scope.requests.detail,0,'a no-op manual run still reuses the incremental engine');
  }
  assert.equal(reports().length,2);
});

test('report request counters equal the mock HTTP calls of a complete run',async t=>{
  const {root,requests,run}=await simulate(t);
  const response=await run('automatic:backup-catchup');assert.equal(response.result.state,'complete');
  const report=JSON.parse(fs.readFileSync(JSON.parse(fs.readFileSync(path.join(root,'status.json'))).reportPath));
  const kinds=requestKind(requests);
  const sum=key=>report.scopes.reduce((n,scope)=>n+scope.requests[key],0);
  assert.equal(sum('index'),kinds.index.length,'index request count matches the mock');
  assert.equal(sum('detail'),kinds.detail.length,'detail request count matches the mock');
  assert.equal(sum('attachment'),kinds.attachment.length,'attachment request count matches the mock');
  const auxiliaryCalls=requests.filter(r=>r.url.pathname==='/backend-api/memories'||r.url.pathname==='/backend-api/user_system_messages').length;
  assert.equal(sum('auxiliary'),auxiliaryCalls,'auxiliary request count matches the mock');
  assert.equal(report.scopes.reduce((n,scope)=>n+scope.counts.scanned,0),3);
  assert.equal(report.scopes.reduce((n,scope)=>n+scope.counts.new,0),3);
});

test('report slot follows the run start at the scheduling boundary',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date(2026,10,11,17,59)});
  const before=await simulate(t);
  assert.equal((await before.run()).result.state,'complete');
  const beforeReport=JSON.parse(fs.readFileSync(before.host.config().status.reportPath));
  assert.equal(beforeReport.slot,new Date(2026,10,11,12,30).toISOString(),'a run started before 18:00 belongs to the lunch slot');
  t.mock.timers.setTime(new Date(2026,10,11,18,0).getTime());
  const at=await simulate(t);
  assert.equal((await at.run()).result.state,'complete');
  const atReport=JSON.parse(fs.readFileSync(at.host.config().status.reportPath));
  assert.equal(atReport.slot,new Date(2026,10,11,18,0).toISOString(),'a run started at 18:00 belongs to the evening slot');
});

test('a complete no-op updates the slot and latest-success; partial and forceCurrent runs do not',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date(2026,10,11,19,0)});
  const {root,host,run}=await simulate(t);
  assert.equal((await run('automatic:backup-daily-1800')).result.state,'complete');
  const latestFirst=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  assert.equal(latestFirst.fullRange,true);
  t.mock.timers.setTime(new Date(2026,10,11,19,5).getTime());
  assert.equal((await run()).result.state,'complete');
  const latestSecond=JSON.parse(fs.readFileSync(path.join(root,'latest-success.json')));
  assert.notEqual(latestSecond.runId,latestFirst.runId,'a complete no-op advances latest-success');
  assert.equal(latestSecond.slot,new Date(2026,10,11,18,0).toISOString());
  const afterNoop=host.config().status;
  assert.equal(afterNoop.lastSuccessSlot,new Date(2026,10,11,18,0).toISOString());
  assert.equal(shouldRun(host.config(),new Date()),false,'a complete no-op satisfies the slot');

  assert.equal((await run('manual',{forceCurrent:true,forceConversationIds:['ordinary']})).result.state,'complete');
  const forcedStatus=host.config().status;
  assert.equal(forcedStatus.fullRange,false);
  assert.equal(forcedStatus.state,'complete');
  const forcedReport=JSON.parse(fs.readFileSync(forcedStatus.reportPath));
  assert.equal(forcedReport.fullRange,false,'forceCurrent reports its narrower range');
  assert.equal(forcedStatus.lastSuccessAt,afterNoop.lastSuccessAt);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'latest-success.json'))),latestSecond,'forceCurrent never consumes full-range success');

  const partial=await simulate(t,{state:freshState({failDetail:['ordinary']})});
  const partialResult=await partial.run('automatic:backup-catchup');
  assert.equal(partialResult.result.state,'partial');
  assert.equal(fs.existsSync(path.join(partial.root,'latest-success.json')),false);
  const partialConfig=partial.host.config();
  assert.equal(partialConfig.status.lastSuccessSlot,undefined);
  assert.equal(shouldRun(partialConfig,new Date()),true,'a partial run leaves the slot due');
  assert.equal(shouldRun(partialConfig,new Date(),Date.now()),false,'failed attempts stay throttled for 30 minutes');
  assert.equal(shouldRun(partialConfig,new Date(Date.now()+31*60*1000)),true,'the retry becomes allowed after 30 minutes');
});
