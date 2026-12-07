import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {accountKey} from '../backup-repository.mjs';
import {verifyBackupState,verifyRepositoryBackup,verifyLegacyBackup,verifyScheduleEvidence,assertNoChatContent} from '../backup-verification.mjs';

// Fixtures mirror the durable layout only; no Edge install, registry or network
// access is involved.
const EMAIL='fixture@example.invalid';
const sha256=data=>createHash('sha256').update(data).digest('hex');
const TIMES=[{hour:12,minute:30},{hour:18,minute:0}];
const SLOT=new Date(2026,10,9,12,30).toISOString();

function tempRoot(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chatliberate-verifier-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function writeJson(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(value,null,2));
}
function writeFile(file,data){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,data);
}
const RAW={conversation_id:'ordinary',title:'Ordinary',create_time:1700000000,update_time:1700000100,current_node:'a',mapping:{
  root:{id:'root',parent:null,children:['u'],message:null},
  u:{id:'u',parent:'root',children:['a'],message:{author:{role:'user'},content:{content_type:'text',parts:['QUESTION TEXT']}}},
  a:{id:'a',parent:'u',children:[],message:{author:{role:'assistant'},content:{content_type:'multimodal_text',parts:['ANSWER TEXT',{content_type:'file',asset_pointer:'file-service://file-abc',size_bytes:16,metadata:{name:'file-abc.txt'}}]}}},
}};
const COUNTS={scanned:1,new:1,updated:0,skipped:0,uncertain:0,forced:0,failed:0,cloudMissing:0,planned:1,committed:1};

function scopeScope(root){
  return path.join(root,'repository','accounts',accountKey(EMAIL),'workspaces','personal');
}
function newScopeReport(overrides={}){
  return {
    workspaceId:'personal',state:'complete',indexComplete:true,conversationCount:1,
    counts:{...COUNTS},attachmentsDownloaded:1,attachmentsReused:0,attachmentsFailed:0,
    auxiliary:{memory:'updated',customInstructions:'updated'},
    requests:{index:3,detail:1,attachment:1,auxiliary:2},durationMs:1234,errors:[],
    ...overrides,
  };
}
function newReport(overrides={}){
  return {
    schemaVersion:1,runId:'2026-10-09T12-30-00-000Z-1',trigger:'automatic:backup-catchup',slot:SLOT,
    startedAt:'2026-10-09T12:30:00.000Z',finishedAt:'2026-10-09T12:31:00.000Z',
    state:'complete',fullRange:true,indexComplete:true,errors:[],scopes:[newScopeReport()],
    ...overrides,
  };
}

function buildRepositoryFixture(root,{report={},mutate}={}){
  writeJson(path.join(root,'config.json'),{expectedEmail:EMAIL,enabled:true,times:TIMES});
  writeJson(path.join(root,'setup','schedule-verification.json'),{checkedAt:new Date().toISOString(),times:TIMES,enabled:true,alarms:[
    {name:'backup-catchup',periodInMinutes:5,scheduledTime:Date.now()},
    {name:'backup-daily-1230',scheduledTime:new Date(2026,10,9,12,30).getTime()},
    {name:'backup-daily-1800',scheduledTime:new Date(2026,10,9,18,0).getTime()},
  ]});
  const repositoryRoot=path.join(root,'repository');
  writeJson(path.join(repositoryRoot,'schema.json'),{schemaVersion:1,kind:'chatliberate-backup-repository'});
  writeJson(path.join(repositoryRoot,'accounts',accountKey(EMAIL),'account.json'),{schemaVersion:1,email:EMAIL});
  const scope=scopeScope(root);
  writeJson(path.join(scope,'workspace.json'),{schemaVersion:1,email:EMAIL,workspaceId:'personal',name:'Personal'});
  const rawText=JSON.stringify(RAW);
  writeFile(path.join(scope,'conversations','ordinary','raw.json'),rawText);
  writeJson(path.join(scope,'conversations','ordinary','meta.json'),{
    schemaVersion:1,id:'ordinary',title:'Ordinary',
    snapshot:{sha256:sha256(rawText),bytes:Buffer.byteLength(rawText),valid:true},
    markdown:{path:'markdown/Ordinary.md',sha256:sha256('markdown')},
  });
  const attachment='DOCUMENT-CONTENT';
  writeFile(path.join(scope,'files','file-abc.txt'),attachment);
  writeJson(path.join(scope,'files.json'),{schemaVersion:1,files:{
    'file-abc':{state:'valid',path:'files/file-abc.txt',sha256:sha256(attachment),bytes:Buffer.byteLength(attachment)},
  }});
  writeFile(path.join(scope,'markdown','Ordinary.md'),'# Ordinary\n');
  writeFile(path.join(scope,'INDEX.md'),'# ChatLiberate Export Index\n\n- [Ordinary](markdown/Ordinary.md) — 2023-11-14\n');
  const reportPath=path.join(repositoryRoot,'reports',`${report.runId??newReport().runId}.json`);
  writeJson(reportPath,newReport(report));
  writeJson(path.join(repositoryRoot,'reports','2026-10-09T18-00-00-000Z-2.json'),newReport({runId:'2026-10-09T18-00-00-000Z-2',trigger:'manual',slot:new Date(2026,10,9,18,0).toISOString()}));
  writeJson(path.join(root,'latest-success.json'),{runId:report.runId??newReport().runId,reportPath,repositoryRoot,fullRange:true,slot:SLOT,finishedAt:'2026-10-09T12:31:00.000Z'});
  if(mutate)mutate({root,scope,repositoryRoot,reportPath});
  return {root,scope,repositoryRoot,reportPath};
}

function buildLegacyFixture(root,{manifest={},verification={}}={}){
  writeJson(path.join(root,'config.json'),{expectedEmail:EMAIL,enabled:true,times:TIMES});
  const runDir=path.join(root,'runs','2026-10-09T12-30-00-000Z-1');
  writeJson(path.join(runDir,'manifest.json'),{
    state:'complete',email:EMAIL,workspaceOverlap:[],trigger:'automatic:backup-catchup',
    routing:{mode:'workspace-cookie-and-fresh-session',checks:[{requestedWorkspace:'personal',reportedWorkspace:'personal'}]},
    accounts:[{id:'personal',name:'Personal'}],startedAt:'2026-10-09T12:30:00.000Z',finishedAt:'2026-10-09T12:31:00.000Z',runDir,
    ...manifest,
  });
  const base=path.join(runDir,'personal');
  writeJson(path.join(base,'conversations.json'),[{conversation_id:'ordinary',title:'Ordinary',mapping:RAW.mapping}]);
  writeJson(path.join(base,'conversation-index.json'),[{id:'ordinary',title:'Ordinary'}]);
  const file='DOCUMENT-CONTENT';
  writeFile(path.join(base,'files','file-abc.txt'),file);
  writeJson(path.join(base,'verification.json'),{
    state:'complete',conversationCount:1,branchCount:2,archivedCount:0,projectCount:0,fileCount:1,
    missingConversations:[],unexpectedConversations:[],missingFiles:[],errors:[],
    samples:{branches:{absent:true}},
    files:{'file-abc':{path:'files/file-abc.txt',bytes:Buffer.byteLength(file),sha256:sha256(file)}},
    ...verification,
  });
  writeFile(path.join(base,'markdown','Ordinary.md'),'# Ordinary\n');
  writeFile(path.join(base,'INDEX.md'),'# ChatLiberate Export Index\n\n- [Ordinary](markdown/Ordinary.md) — 2023-11-14\n');
  writeFile(path.join(base,'raw','ordinary.json'),JSON.stringify({mapping:RAW.mapping}));
  writeJson(path.join(root,'latest-success.json'),{runDir,finishedAt:'2026-10-09T12:31:00.000Z'});
  return {root,runDir,base};
}

test('a current repository fixture verifies raw, files, markdown links and automatic evidence',async t=>{
  const root=tempRoot(t);
  buildRepositoryFixture(root);
  const state=verifyBackupState({root,expectedEmail:EMAIL});
  assert.equal(state.format,'repository');
  assert.equal(state.latestRun.runId,'2026-10-09T12-30-00-000Z-1');
  assert.equal(state.latestRun.slot,SLOT);
  assert.equal(state.automaticRun.trigger,'automatic:backup-catchup');
  assert.equal(state.uniqueConversations,1);
  assert.deepEqual(state.workspaces.map(workspace=>workspace.workspaceId),['personal']);
  assert.equal(state.workspaces[0].conversationCount,1);
  assert.equal(state.workspaces[0].fileCount,1);
  assert.equal(state.workspaces[0].indexLinks,1);
  assert.deepEqual(verifyScheduleEvidence(JSON.parse(fs.readFileSync(path.join(root,'config.json'))),JSON.parse(fs.readFileSync(path.join(root,'setup','schedule-verification.json')))).times,TIMES);
});

test('reports must be complete, full-range and free of chat content',async t=>{
  const root=tempRoot(t);
  buildRepositoryFixture(root,{report:{state:'partial'}});
  assert.throws(()=>verifyBackupState({root,expectedEmail:EMAIL}),/report state is complete/);
  const second=tempRoot(t);
  buildRepositoryFixture(second,{mutate:({reportPath,repositoryRoot})=>{
    const report=JSON.parse(fs.readFileSync(reportPath,'utf8'));
    report.trigger='manual';
    fs.writeFileSync(reportPath,JSON.stringify(report));
    // Keep an automatic evidence report so only the trigger assertion is exercised.
    writeJson(path.join(repositoryRoot,'reports','automatic-evidence.json'),newReport({runId:'auto-evidence',trigger:'automatic:backup-catchup'}));
  }});
  assert.equal(verifyBackupState({root:second,expectedEmail:EMAIL}).latestRun.trigger,'manual');
  const third=tempRoot(t);
  buildRepositoryFixture(third,{mutate:({root:base,reportPath})=>{
    const latest=JSON.parse(fs.readFileSync(path.join(base,'latest-success.json'),'utf8'));
    latest.fullRange=false;
    fs.writeFileSync(path.join(base,'latest-success.json'),JSON.stringify(latest));
    const report=JSON.parse(fs.readFileSync(reportPath,'utf8'));
    report.fullRange=false;
    fs.writeFileSync(reportPath,JSON.stringify(report));
  }});
  assert.throws(()=>verifyBackupState({root:third,expectedEmail:EMAIL}),/full-range/);
  const fourth=tempRoot(t);
  buildRepositoryFixture(fourth,{mutate:({reportPath})=>{
    const report=JSON.parse(fs.readFileSync(reportPath,'utf8'));
    report.note=RAW.title;
    fs.writeFileSync(reportPath,JSON.stringify(report));
  }});
  assert.throws(()=>verifyBackupState({root:fourth,expectedEmail:EMAIL}),/chat content/);
  assert.throws(()=>assertNoChatContent(JSON.stringify(RAW),['QUESTION TEXT']),/chat content/);
});

test('the verifier detects raw, attachment, markdown-link and workspace-overlap corruption',async t=>{
  const rawCase=tempRoot(t);
  buildRepositoryFixture(rawCase,{mutate:({scope})=>{
    fs.appendFileSync(path.join(scope,'conversations','ordinary','raw.json'),' ');
  }});
  assert.throws(()=>verifyBackupState({root:rawCase,expectedEmail:EMAIL}),/raw (byte count|sha256)/);

  const fileCase=tempRoot(t);
  buildRepositoryFixture(fileCase,{mutate:({scope})=>{
    fs.writeFileSync(path.join(scope,'files','file-abc.txt'),'TAMPERED');
  }});
  assert.throws(()=>verifyBackupState({root:fileCase,expectedEmail:EMAIL}),/attachment (byte count|sha256)/);

  const linkCase=tempRoot(t);
  buildRepositoryFixture(linkCase,{mutate:({scope})=>{
    fs.appendFileSync(path.join(scope,'INDEX.md'),'- [Escape](../escape.md)\n');
    const meta=JSON.parse(fs.readFileSync(path.join(scope,'conversations','ordinary','meta.json'),'utf8'));
    meta.markdown.path='markdown/Ordinary.md';
    fs.writeFileSync(path.join(scope,'conversations','ordinary','meta.json'),JSON.stringify(meta));
  }});
  assert.throws(()=>verifyBackupState({root:linkCase,expectedEmail:EMAIL}),/INDEX links every conversation|INDEX link/);

  const overlapCase=tempRoot(t);
  buildRepositoryFixture(overlapCase,{report:{scopes:[newScopeReport(),newScopeReport({workspaceId:'team',counts:{...COUNTS,new:0,committed:0,planned:0},attachmentsDownloaded:0,requests:{index:3,detail:0,attachment:0,auxiliary:2}})]},mutate:({root:base,scope})=>{
    const team=path.join(base,'repository','accounts',accountKey(EMAIL),'workspaces','team');
    fs.mkdirSync(path.join(team,'conversations','ordinary'),{recursive:true});
    fs.cpSync(path.join(scope,'conversations','ordinary'),path.join(team,'conversations','ordinary'),{recursive:true});
    fs.writeFileSync(path.join(team,'conversations','ordinary','meta.json'),fs.readFileSync(path.join(scope,'conversations','ordinary','meta.json')));
    writeJson(path.join(team,'workspace.json'),{schemaVersion:1,email:EMAIL,workspaceId:'team'});
    fs.copyFileSync(path.join(scope,'files.json'),path.join(team,'files.json'));
    fs.cpSync(path.join(scope,'files'),path.join(team,'files'),{recursive:true});
    fs.mkdirSync(path.join(team,'markdown'),{recursive:true});
    fs.copyFileSync(path.join(scope,'markdown','Ordinary.md'),path.join(team,'markdown','Ordinary.md'));
    fs.copyFileSync(path.join(scope,'INDEX.md'),path.join(team,'INDEX.md'));
  }});
  assert.throws(()=>verifyBackupState({root:overlapCase,expectedEmail:EMAIL}),/workspace/);
});

test('the verifier follows the bound account and tolerates unavailable and orphan attachments',async t=>{
  const root=tempRoot(t);
  buildRepositoryFixture(root,{mutate:({repositoryRoot,scope})=>{
    // A previous binding may leave additional account directories behind.
    writeJson(path.join(repositoryRoot,'accounts',accountKey('other@example.invalid'),'account.json'),{schemaVersion:1,email:'other@example.invalid'});
    // Orphan entries are outside the verified set: never fatal, never required.
    const state=JSON.parse(fs.readFileSync(path.join(scope,'files.json'),'utf8'));
    state.files['orphan-unverified']={state:'unverified',path:'files/orphan-unverified.txt',sha256:null,bytes:null};
    state.files['orphan-unavailable']={state:'unavailable',path:'files/orphan-unavailable.txt',sha256:null,bytes:null,error:'http-404'};
    fs.writeFileSync(path.join(scope,'files.json'),JSON.stringify(state));
  }});
  const state=verifyBackupState({root,expectedEmail:EMAIL});
  assert.equal(state.workspaces[0].fileCount,1);
  assert.equal(state.workspaces[0].unavailableFiles,1);

  // A referenced attachment that is permanently unavailable is allowed without
  // bytes, and does not break verification of a complete report.
  const unavailable=tempRoot(t);
  buildRepositoryFixture(unavailable,{mutate:({scope})=>{
    const state=JSON.parse(fs.readFileSync(path.join(scope,'files.json'),'utf8'));
    state.files['file-abc']={state:'unavailable',path:'files/file-abc.txt',sha256:null,bytes:null,error:'http-410'};
    fs.writeFileSync(path.join(scope,'files.json'),JSON.stringify(state));
    fs.rmSync(path.join(scope,'files','file-abc.txt'));
  }});
  const verified=verifyBackupState({root:unavailable,expectedEmail:EMAIL});
  assert.equal(verified.workspaces[0].fileCount,0);
  assert.equal(verified.workspaces[0].unavailableFiles,1);

  // A referenced attachment with no files.json entry at all is still a gap.
  const missingEntry=tempRoot(t);
  buildRepositoryFixture(missingEntry,{mutate:({scope})=>{
    const state=JSON.parse(fs.readFileSync(path.join(scope,'files.json'),'utf8'));
    delete state.files['file-abc'];
    fs.writeFileSync(path.join(scope,'files.json'),JSON.stringify(state));
  }});
  assert.throws(()=>verifyBackupState({root:missingEntry,expectedEmail:EMAIL}),/has a files\.json entry/);

  // A referenced entry that is still unverified cannot pass a complete report.
  const unverified=tempRoot(t);
  buildRepositoryFixture(unverified,{mutate:({scope})=>{
    const state=JSON.parse(fs.readFileSync(path.join(scope,'files.json'),'utf8'));
    state.files['file-abc']={...state.files['file-abc'],state:'unverified'};
    fs.writeFileSync(path.join(scope,'files.json'),JSON.stringify(state));
  }});
  assert.throws(()=>verifyBackupState({root:unverified,expectedEmail:EMAIL}),/keeps no unverified attachment/);
});

test('a legacy runs fixture still verifies through the fallback reader',async t=>{
  const root=tempRoot(t);
  const {runDir}=buildLegacyFixture(root);
  const state=verifyBackupState({root,expectedEmail:EMAIL});
  assert.equal(state.format,'legacy');
  assert.equal(state.latestRun.runDir,runDir);
  assert.equal(state.automaticRun.trigger,'automatic:backup-catchup');
  assert.equal(state.uniqueConversations,1);
  assert.equal(state.workspaces[0].conversationCount,1);

  const broken=tempRoot(t);
  buildLegacyFixture(broken,{verification:{errors:[{category:'detail',message:'failed'}]}});
  assert.throws(()=>verifyLegacyBackup({root:broken,expectedEmail:EMAIL}),/0/);
});

test('schedule evidence requires one alarm per configured time and the 5-minute catch-up',()=>{
  const config={expectedEmail:EMAIL,enabled:true,times:TIMES};
  const alarms=[
    {name:'backup-catchup',periodInMinutes:5,scheduledTime:0},
    {name:'backup-daily-1230',scheduledTime:new Date(2026,10,9,12,30).getTime()},
    {name:'backup-daily-1800',scheduledTime:new Date(2026,10,9,18,0).getTime()},
  ];
  assert.equal(verifyScheduleEvidence(config,{alarms}).dailyAlarms.length,2);
  assert.throws(()=>verifyScheduleEvidence(config,{alarms:alarms.slice(1)}),/catch-up/);
  assert.throws(()=>verifyScheduleEvidence(config,{alarms:[alarms[0],alarms[1]]}),/one daily alarm/);
  assert.throws(()=>verifyScheduleEvidence(config,{alarms:alarms.map(alarm=>alarm.name==='backup-catchup'?{...alarm,periodInMinutes:1}:alarm)}),/5/);
});
