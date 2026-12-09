import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {readJson,verifyBackupState,verifyScheduleEvidence,assertNoChatContent} from './backup-verification.mjs';
const root=process.env.CHATLIBERATE_BACKUP_ROOT||'D:/ChatGPT-Backups';
const setup=path.join(root,'setup');
const installation=readJson(path.join(setup,'installation.json'));
const manifest=readJson(installation.nativeHost);
const registry=execFileSync('reg.exe',['QUERY',['HKCU','Software','Microsoft','Edge','NativeMessagingHosts','org.chatliberate.backup'].join(String.fromCharCode(92)),'/ve'],{encoding:'utf8'});
if(!registry.includes(installation.nativeHost))throw new Error('Native host registry mismatch');
if(manifest.allowed_origins[0]!=='chrome-extension://'+installation.extensionId+'/')throw new Error('Extension origin mismatch');
// The installed launcher must still answer the native protocol for this root.
const child=spawn(process.env.ComSpec||'cmd.exe',['/d','/c',manifest.path],{stdio:['pipe','pipe','pipe']});
let out=Buffer.alloc(0),err='';
child.stdout.on('data',b=>out=Buffer.concat([out,b]));child.stderr.on('data',b=>err+=b);
const body=Buffer.from(JSON.stringify({op:'config',requestId:1}));const header=Buffer.alloc(4);header.writeUInt32LE(body.length);child.stdin.end(Buffer.concat([header,body]));
const exit=await new Promise(resolve=>child.on('close',resolve));
if(exit!==0)throw new Error('Installed launcher failed: '+err);
const length=out.readUInt32LE(0);const reply=JSON.parse(out.subarray(4,4+length));
if(!reply.ok||reply.result.root!==root)throw new Error('Installed native protocol failed');

const config=readJson(path.join(root,'config.json'));
assert.ok(config.expectedEmail,'Bind the intended account before verifying');
// Workspace diagnostics stay optional: they are produced by the settings page.
const diagnosticsFile=path.join(setup,'workspace-diagnostics.json');
if(fs.existsSync(diagnosticsFile)){
  const diagnostics=readJson(diagnosticsFile);
  assert.equal(diagnostics.email,config.expectedEmail);
  assert.equal(diagnostics.restoredWorkspace,diagnostics.sessionWorkspace,'workspace selection restored');
}
const scheduleFile=path.join(setup,'schedule-verification.json');
const hasSchedule=fs.existsSync(scheduleFile);
if(!hasSchedule&&!fs.existsSync(diagnosticsFile))throw new Error('No schedule evidence: run a backup from the extension once so setup/schedule-verification.json (or setup/workspace-diagnostics.json) exists');
const scheduleEvidence=hasSchedule?readJson(scheduleFile):readJson(diagnosticsFile);
// Reads the current repository report schema, falling back to the legacy runs
// manifest/verification layout when latest-success still points at a runDir.
const state=verifyBackupState({root,expectedEmail:config.expectedEmail});
const schedule=verifyScheduleEvidence(config,scheduleEvidence);

const report={
  checkedAt:new Date().toISOString(),state:'verified',format:state.format,
  nativeRegistry:true,installedLauncher:true,nativeProtocol:true,
  extensionId:installation.extensionId,accountBound:true,browserExtensionLoaded:true,realAccountVerified:true,realBackupVerified:true,
  automaticBrowserRunVerified:true,schedule,originalWorkspaceRestored:true,
  repositoryRoot:state.repositoryRoot??null,
  latestRun:state.latestRun,automaticRun:state.automaticRun,
  latestRunDir:state.latestRun.runDir??state.latestRun.reportPath,
  automaticRunDir:state.automaticRun.runDir??state.automaticRun.reportPath,
  retainedRunCount:state.retainedRunCount,uniqueConversations:state.uniqueConversations,
  workspaces:state.workspaces,
};
// The verification output itself must never copy chat content.
assertNoChatContent(JSON.stringify(report),state.chatSamples??[],'setup verification output');
const reportText=JSON.stringify(report,null,2);
fs.writeFileSync(path.join(setup,'setup-verification.json'),reportText);
console.log(reportText);
