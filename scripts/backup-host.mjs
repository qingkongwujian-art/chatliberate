import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractFileReferences, countBranches, toMarkdownExportLayout, toOpenAIExportFormat } from '../packages/core/dist/index.js';

import {scheduleTimes,dueSlot} from '../apps/backup-extension/schedule.js';

export const ROOT = process.env.CHATLIBERATE_BACKUP_ROOT || 'D:/ChatGPT-Backups';
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}
function segment(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,180}$/.test(value)) throw new Error('Unsafe or missing identifier');
  return value;
}
function fileExtension(meta = {}) {
  const ext = meta.fileName ? path.extname(meta.fileName) : '';
  if (/^\.[a-zA-Z0-9]{1,16}$/.test(ext)) return ext;
  return ({ 'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' })[meta.contentType?.split(';')[0].trim()] || '';
}
export class BackupHost {
  constructor(root = ROOT) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
    this.configFile = path.join(root, 'config.json');
    if (!fs.existsSync(this.configFile)) writeJson(this.configFile, { expectedEmail: null, times:[{hour:12,minute:30},{hour:18,minute:0}], enabled: true });
    this.workspaces = new Map();
    this.statusFile = path.join(root, 'status.json');
  }
  config() {
    return { ...json(this.configFile), times:scheduleTimes(json(this.configFile)), root: this.root, status: fs.existsSync(this.statusFile) ? json(this.statusFile) : { state: 'not-started' } };
  }
  log(event, details = {}) {
    fs.appendFileSync(path.join(this.root, 'backup.log'), JSON.stringify({ at: new Date().toISOString(), event, ...details }) + '\n');
  }
  status(state, details = {}) {
    const previous = fs.existsSync(this.statusFile) ? json(this.statusFile) : {};
    writeJson(this.statusFile, { ...previous, ...details, state, updatedAt: new Date().toISOString() });
  }
  handle(m) {
    if (m.op === 'config') return this.config();
    if (m.op === 'settings') {
      if (typeof m.enabled !== 'boolean') throw new Error('Invalid schedule settings');
      const times=scheduleTimes(m);
      const {hour,minute,...c}=json(this.configFile);
      writeJson(this.configFile, { ...c, enabled: m.enabled, times });
      return this.config();
    }
    if (m.op === 'enroll') {
      if (!m.email || typeof m.email !== 'string' || m.email.toLowerCase() !== m.confirmEmail?.trim().toLowerCase()) throw new Error('Account confirmation does not match the browser session');
      if (this.runDir) throw new Error('Backup is already running');
      const c = json(this.configFile);
      if (c.expectedEmail && c.expectedEmail.toLowerCase() !== m.email.toLowerCase()) throw new Error('Another account is already bound; review config.json before changing it');
      writeJson(this.configFile, { ...c, expectedEmail: m.email });
      this.log('account-bound');
      return this.config();
    }
    if (m.op === 'begin') {
      if (this.runDir) throw new Error('Backup is already running');
      const c = json(this.configFile);
      if (!c.expectedEmail || c.expectedEmail.toLowerCase() !== m.email?.toLowerCase()) throw new Error('Wrong account or account not bound');
      if (!Array.isArray(m.accounts) || !m.accounts.length || new Set(m.accounts.map(a => a.id)).size !== m.accounts.length) throw new Error('Workspace discovery is incomplete');
      m.accounts.forEach(a => segment(a.id));
      const lockFile = path.join(this.root, 'backup.lock');
      try { this.lock = fs.openSync(lockFile, 'wx'); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const pid = Number(fs.readFileSync(lockFile, 'utf8'));
        let alive = true;
        try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH' || !pid) alive = false; }
        if (alive) throw new Error('Another backup process is running');
        fs.unlinkSync(lockFile);
        this.lock = fs.openSync(lockFile, 'wx');
      }
      fs.writeFileSync(this.lock, String(process.pid));
      this.runDir = path.join(this.root, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
      fs.mkdirSync(this.runDir, { recursive: true });
      this.accounts = m.accounts;
      this.email = m.email;
      this.trigger = typeof m.trigger==='string' ? m.trigger : 'manual';
      this.routing = m.routing;
      this.startedAt = new Date().toISOString();
      this.successSlot = dueSlot(new Date(this.startedAt),c);
      writeJson(path.join(this.runDir, 'manifest.json'), { state: 'running', startedAt: this.startedAt, email: m.email, accounts: m.accounts, trigger:this.trigger,routing:this.routing });
      this.status('running', { runDir: this.runDir, startedAt: this.startedAt, current: 0, total: null, problem: null });
      this.log('started', { runDir: this.runDir, workspaceCount: m.accounts.length });
      return { runDir: this.runDir };
    }
    if (m.op === 'run-error') {
      if (this.runDir) this.abort(m.reason);
      else { this.status('failed', { problem:m.reason }); this.log('failed-before-export'); }
      return { state:'failed' };
    }
    if (m.op === 'abort') {
      this.abort(m.reason || 'Browser export failed');
      return { state: 'failed' };
    }
    if(m.op==='schedule-evidence'){
      writeJson(path.join(this.root,'setup','schedule-verification.json'),{checkedAt:new Date().toISOString(),times:m.times,enabled:m.enabled,alarms:m.alarms});
      return {ok:true};
    }
    if(m.op==='diagnostics'){
      writeJson(path.join(this.root,'setup','workspace-diagnostics.json'),m.report);
      return this.config();
    }
    if (!this.runDir) throw new Error('No active backup');
    if (m.op === 'workspace') {
      const id = segment(m.id);
      if (!this.accounts.some(a => a.id === id) || this.workspaces.has(id)) throw new Error('Unexpected or repeated workspace');
      if(m.sessionContext){
        if(m.sessionContext.requestedWorkspace!==id||m.sessionContext.reportedWorkspace!==id)throw new Error('Workspace session context mismatch');
        this.routing??={checks:[]}; this.routing.checks.push(m.sessionContext);
      }
      const dir = path.join(this.runDir, id);
      fs.mkdirSync(path.join(dir, 'raw'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
      this.workspaces.set(id, { dir, conversations: new Map(), fileMeta: new Map(), files: new Map(), transfers: new Map(), finished: false });
      return { ok: true };
    }
    if (m.op === 'progress') {
      // Only structural progress is logged: no tokens, titles, signed URLs, or chat text.
      this.status('running', { phase: m.phase, current: m.current ?? null, total: m.total ?? null });
      return { ok: true };
    }
    if (m.op === 'chunk') {
      const ws = this.workspaces.get(segment(m.workspaceId));
      if (!ws || ws.finished) throw new Error('Workspace is not writable');
      const id = segment(m.id);
      if (!['conversation', 'file'].includes(m.kind) || typeof m.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(m.data)) throw new Error('Invalid transfer');
      const key = `${m.kind}:${id}`;
      const temp = path.join(ws.dir, 'raw', `${m.kind}-${id}.part`);
      const offset = ws.transfers.get(key) ?? 0;
      if (m.offset !== offset) throw new Error('Transfer offset mismatch');
      const data = Buffer.from(m.data, 'base64');
      if (offset === 0) fs.writeFileSync(temp, data); else fs.appendFileSync(temp, data);
      ws.transfers.set(key, offset + data.length);
      if (m.last) {
        if (m.kind === 'conversation') {
          const conv = json(temp);
          if ((conv.conversation_id ?? conv.id) !== id || !conv.mapping || typeof conv.mapping !== 'object') throw new Error('Invalid conversation payload');
          fs.renameSync(temp, path.join(ws.dir, 'raw', `${id}.json`));
          ws.conversations.set(id, conv);
        } else {
          const ext = fileExtension(m.meta);
          const relative = `files/${id}${ext}`;
          fs.renameSync(temp, path.join(ws.dir, relative));
          ws.fileMeta.set(id, { ...m.meta, fileName: `${id}${ext}` });
          ws.files.set(id, { path: relative, bytes: offset + data.length, sha256: createHash('sha256').update(fs.readFileSync(path.join(ws.dir, relative))).digest('hex') });
        }
        ws.transfers.delete(key);
      }
      return { ok: true };
    }
    if (m.op === 'finish-workspace') {
      const ws = this.workspaces.get(segment(m.workspaceId));
      if (!ws || ws.finished || ws.transfers.size) throw new Error('Workspace has incomplete transfers');
      if (!Array.isArray(m.index) || !Array.isArray(m.errors)) throw new Error('Missing index or errors');
      const conversations = [...ws.conversations.values()];
      const ids = new Set(conversations.map(c => c.conversation_id ?? c.id));
      const indexIds = new Set(m.index.map(c => c.id));
      const missingConversations = [...indexIds].filter(id => !ids.has(id));
      const unexpectedConversations = [...ids].filter(id => !indexIds.has(id));
      const missingFiles = conversations.flatMap(extractFileReferences).filter(r => !ws.files.has(r.fileId));
      const layout = toMarkdownExportLayout(conversations, { fileMeta: ws.fileMeta, index: m.index });
      fs.writeFileSync(path.join(ws.dir, 'conversations.json'), JSON.stringify(toOpenAIExportFormat(conversations), null, 2));
      fs.writeFileSync(path.join(ws.dir, 'INDEX.md'), layout.indexMarkdown);
      for (const [rel, md] of layout.files) {
        const full = path.resolve(ws.dir, rel);
        if (!full.startsWith(path.resolve(ws.dir) + path.sep)) throw new Error('Unsafe Markdown path');
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const entry = layout.entries.find(e=>e.path===rel);
        const conv = ws.conversations.get(entry?.id);
        let rendered = md;
        const attachmentLinks = [];
        for (const ref of conv ? extractFileReferences(conv) : []) {
          const saved = ws.files.get(ref.fileId);
          if (!saved) continue;
          const local = path.posix.relative(path.posix.dirname(rel), saved.path);
          if (ref.metadata?.source) rendered = rendered.split(ref.metadata.source).join(local);
          attachmentLinks.push(`- [${String(ref.metadata?.name??ref.metadata?.fileName??ref.fileId).replace(/[\[\]]/g,'_')}](${local})`);
        }
        if (attachmentLinks.length) rendered += '\n\n## Attachments\n\n' + attachmentLinks.join('\n') + '\n';
        fs.writeFileSync(full, rendered);
      }
      const stats = {
        conversationCount: conversations.length, indexedCount: indexIds.size, fileCount: ws.files.size,
        branchCount: conversations.reduce((n,c) => n + countBranches(c), 0),
        archivedCount: conversations.filter(c => c.is_archived).length,
        projectCount: conversations.filter(c => c._projectId || c.gizmo_id).length,
      };
      const samples = {};
      for (const [kind, predicate] of Object.entries({ ordinary:c=>!c.is_archived&&!c._projectId, archived:c=>c.is_archived, project:c=>c._projectId||c.gizmo_id, branches:c=>countBranches(c)>1, attachments:c=>extractFileReferences(c).length>0 })) {
        const c = conversations.find(predicate);
        samples[kind] = c ? { id:c.conversation_id??c.id, nodes:Object.keys(c.mapping).length, markdownPresent:layout.entries.some(e=>e.id===(c.conversation_id??c.id)) } : { absent:true };
      }
      const failed = missingConversations.length || unexpectedConversations.length || missingFiles.length || m.errors.length || layout.files.size !== conversations.length || indexIds.size !== m.index.length;
      ws.verification = { state: failed ? 'partial' : 'complete', sessionContext:this.routing?.checks?.find(c=>c.requestedWorkspace===m.workspaceId), ...stats, missingConversations, unexpectedConversations, missingFiles, errors: m.errors, samples, files:Object.fromEntries(ws.files), checkedAt:new Date().toISOString() };
      writeJson(path.join(ws.dir, 'export-stats.json'), { ...stats, exportedAt:new Date().toISOString(), tool:'chatliberate' });
      writeJson(path.join(ws.dir, 'conversation-index.json'), m.index);
      writeJson(path.join(ws.dir, 'verification.json'), ws.verification);
      ws.finished = true;
      return { state: ws.verification.state, ...stats };
    }
    if (m.op === 'finish') {
      if (this.accounts.some(a=>!this.workspaces.get(a.id)?.finished)) throw new Error('Not all workspaces were exported');
      const verified = [...this.workspaces].map(([id,ws])=>({ id, ...ws.verification }));
      const owners = new Map(), workspaceOverlap = [];
      for (const [workspaceId,ws] of this.workspaces) for (const id of ws.conversations.keys()) {
        if (owners.has(id)) workspaceOverlap.push({conversationId:id,workspaceIds:[owners.get(id),workspaceId]});
        else owners.set(id,workspaceId);
      }
      const complete = verified.every(v=>v.state==='complete') && workspaceOverlap.length===0;
      const state = complete ? 'complete' : 'partial';
      const report = { state, email:this.email, workspaceOverlap, trigger:this.trigger, routing:this.routing, startedAt:this.startedAt, finishedAt:new Date().toISOString(), accounts:this.accounts, workspaces:verified, runDir:this.runDir };
      writeJson(path.join(this.runDir, 'manifest.json'), report);
      const details = { runDir:this.runDir, current:verified.reduce((n,v)=>n+v.conversationCount,0),total:verified.reduce((n,v)=>n+v.indexedCount,0),phase:state,problem:complete?null:'Some conversations, attachments, or scopes failed; see verification.json' };
      if (complete) {
        details.lastSuccessAt = report.finishedAt;
        details.lastSuccessSlot = this.successSlot;
        writeJson(path.join(this.root, 'latest-success.json'), { runDir:this.runDir, finishedAt:report.finishedAt });
      }
      this.status(state, details);
      this.log('finished', { state, runDir:this.runDir });
      this.release();
      return { state, runDir:report.runDir, workspaceCount:verified.length };
    }
    throw new Error('Unknown operation');
  }
  release() {
    if (this.lock !== undefined) {
      fs.closeSync(this.lock); this.lock = undefined;
      fs.rmSync(path.join(this.root,'backup.lock'), { force:true });
    }
    this.runDir = undefined;
    this.workspaces.clear();
  }
  abort(reason) {
    if (!this.runDir) return;
    writeJson(path.join(this.runDir,'failure.json'), { state:'failed', reason, at:new Date().toISOString() });
    const manifestFile = path.join(this.runDir,'manifest.json');
    writeJson(manifestFile, { ...json(manifestFile), state:'failed', reason, finishedAt:new Date().toISOString() });
    this.status('failed', { runDir:this.runDir, problem:reason });
    this.log('failed', { runDir:this.runDir });
    this.release();
  }
}

function main() {
  const host = new BackupHost();
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer,chunk]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE(0);
      if (size > 1024*1024) { host.abort('Native message exceeded limit'); process.exit(1); }
      if (buffer.length < size+4) break;
      const frame = buffer.subarray(4,size+4); buffer = buffer.subarray(size+4);
      let request, reply;
      try { request=JSON.parse(frame.toString('utf8')); reply={ id:request.requestId, ok:true, result:host.handle(request) }; }
      catch(error) { reply={ id:request?.requestId, ok:false, error:error.message }; }
      const data=Buffer.from(JSON.stringify(reply));
      if (data.length > 900*1024) { reply={id:request?.requestId,ok:false,error:'Native response exceeded limit'}; }
      const body=Buffer.from(JSON.stringify(reply)); const header=Buffer.alloc(4); header.writeUInt32LE(body.length);
      process.stdout.write(Buffer.concat([header,body]));
    }
  });
  process.stdin.on('end',()=>host.abort('Browser disconnected before completion'));
  process.on('uncaughtException',()=>{host.abort('Native host terminated unexpectedly');process.exit(1);});
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
