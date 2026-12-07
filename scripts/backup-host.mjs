import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractFileReferences, countBranches, toMarkdownExportLayout, toOpenAIExportFormat } from '../packages/core/dist/index.js';
import { BackupRepository, SCHEMA_VERSION } from './backup-repository.mjs';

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
function safeJoin(base, ...parts) {
  const target = path.resolve(base, ...parts);
  if (!target.startsWith(path.resolve(base) + path.sep)) throw new Error('Unsafe repository path');
  return target;
}
function fileExtension(meta = {}) {
  const ext = meta.fileName ? path.extname(meta.fileName) : '';
  if (/^\.[a-zA-Z0-9]{1,16}$/.test(ext)) return ext;
  return ({ 'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' })[meta.contentType?.split(';')[0].trim()] || '';
}
export class BackupHost {
  constructor(root = ROOT, { repositoryFaults } = {}) {
    this.root = root;
    // Test seam only: forwarded to BackupRepository so write failures can be simulated.
    this.repositoryFaults = repositoryFaults ?? {};
    fs.mkdirSync(root, { recursive: true });
    this.configFile = path.join(root, 'config.json');
    if (!fs.existsSync(this.configFile)) writeJson(this.configFile, { expectedEmail: null, times:[{hour:12,minute:30},{hour:18,minute:0}], enabled: true });
    this.workspaces = new Map();
    this.repository = undefined;
    this.repoRun = undefined;
    this.statusFile = path.join(root, 'status.json');
  }
  repositoryOptions() {
    return { faults: this.repositoryFaults };
  }
  acquireLock() {
    const lockFile = path.join(this.root, 'backup.lock');
    for (let attempt = 0; attempt < 3; attempt++) {
      let fd;
      try {
        fd = fs.openSync(lockFile, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let pid;
        try { pid = Number(fs.readFileSync(lockFile, 'utf8').trim()); }
        catch (readError) { if (readError.code === 'ENOENT') continue; throw readError; }
        let alive = false;
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); alive = true; }
          catch (killError) { if (killError.code === 'EPERM') alive = true; else if (killError.code !== 'ESRCH') throw killError; }
        }
        if (alive) throw new Error('Another backup process is running');
        try { fs.unlinkSync(lockFile); } catch (unlinkError) { if (unlinkError.code !== 'ENOENT') throw unlinkError; }
        continue;
      }
      try {
        fs.writeFileSync(fd, String(process.pid));
        fs.fsyncSync(fd);
      } catch (error) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
        throw error;
      }
      this.lock = fd;
      this.lockFile = lockFile;
      return;
    }
    throw new Error('Another backup process is running');
  }
  releaseLock() {
    if (this.lock !== undefined) {
      try { fs.closeSync(this.lock); } catch { /* already closed */ }
      this.lock = undefined;
      const lockFile = this.lockFile ?? path.join(this.root, 'backup.lock');
      this.lockFile = undefined;
      try {
        // Never delete a lock another process reclaimed between close and cleanup.
        if (fs.readFileSync(lockFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockFile);
      } catch { /* missing or unreadable lock is already released */ }
    }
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
      if (this.runDir || this.repoRun) throw new Error('Backup is already running');
      const c = json(this.configFile);
      if (!c.expectedEmail || c.expectedEmail.toLowerCase() !== m.email?.toLowerCase()) throw new Error('Wrong account or account not bound');
      if (!Array.isArray(m.accounts) || !m.accounts.length || new Set(m.accounts.map(a => a.id)).size !== m.accounts.length) throw new Error('Workspace discovery is incomplete');
      m.accounts.forEach(a => segment(a.id));
      this.acquireLock();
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
      if (this.runDir || this.repoRun) this.abort(m.reason);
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
    if (m.op === 'repo-begin') {
      if (this.runDir || this.repoRun) throw new Error('Backup is already running');
      const c = json(this.configFile);
      if (!c.expectedEmail || typeof m.email !== 'string' || c.expectedEmail.trim().toLowerCase() !== m.email.trim().toLowerCase()) throw new Error('Wrong account or account not bound');
      if (!Array.isArray(m.accounts) || !m.accounts.length || new Set(m.accounts.map(a => a.id)).size !== m.accounts.length) throw new Error('Workspace discovery is incomplete');
      m.accounts.forEach(a => segment(a.id));
      this.acquireLock();
      try {
        this.repository = new BackupRepository(this.root, this.repositoryOptions());
        this.repository.ensure();
        const scopes = new Map();
        for (const account of m.accounts) scopes.set(account.id, this.repository.openScope({ email: m.email, workspaceId: account.id, name: account.name }));
        // Recover interrupted commits/transfers before accepting new chunks.
        this.repository.recoverAll();
        const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
        this.repoRun = {
          runId,
          email: m.email.trim(),
          accounts: m.accounts,
          trigger: typeof m.trigger === 'string' ? m.trigger : 'manual',
          options: m.options ?? {},
          routing: m.routing,
          startedAt: new Date().toISOString(),
          scopes,
          finished: new Set(),
          transfers: new Map(),
          workspaceErrors: new Map(),
          // Per-workspace report counters (additive; auxiliary is the only
          // counter used by ticket 07, other phases add their own keys).
          workspaceStats: new Map(m.accounts.map(account => [account.id, { auxiliary: {}, requests: { auxiliary: 0 } }])),
        };
        this.status('running', { runId, phase: 'repository' });
        this.log('repository-started', { runId, workspaceCount: m.accounts.length });
        return { runId, repositoryRoot: this.repository.dir, scopes: [...scopes.keys()].map(workspaceId => ({ workspaceId })) };
      } catch (error) {
        this.releaseLock();
        this.repository = undefined;
        this.repoRun = undefined;
        throw error;
      }
    }
    if (m.op === 'repo-import') {
      if (this.runDir || this.repoRun) throw new Error('Backup is already running');
      const c = json(this.configFile);
      if (!c.expectedEmail || typeof c.expectedEmail !== 'string') throw new Error('Wrong account or account not bound');
      const email = typeof m.email === 'string' && m.email.trim() ? m.email.trim() : c.expectedEmail.trim();
      if (email.toLowerCase() !== c.expectedEmail.trim().toLowerCase()) throw new Error('Wrong account or account not bound');
      this.acquireLock();
      try {
        const repository = new BackupRepository(this.root, this.repositoryOptions());
        repository.ensure();
        // Finish or roll back any interrupted transfer before migrating data.
        repository.recoverAll();
        const result = repository.importLegacy({
          email: c.expectedEmail.trim(),
          zipMappings: Array.isArray(m.zipMappings) ? m.zipMappings : [],
        });
        this.log('repository-imported', { imported: result.imported, skipped: result.skipped, quarantine: result.quarantine.length });
        return result;
      } finally {
        this.releaseLock();
      }
    }
    if (m.op === 'inventory') {
      const c = json(this.configFile);
      if (!c.expectedEmail || typeof m.email !== 'string' || c.expectedEmail.trim().toLowerCase() !== m.email.trim().toLowerCase()) throw new Error('Wrong account or account not bound');
      const workspaceId = segment(m.workspaceId);
      if (!this.repository) {
        if (this.runDir || this.repoRun) throw new Error('Backup is already running');
        this.repository = new BackupRepository(this.root, this.repositoryOptions());
        if (!fs.existsSync(path.join(this.repository.dir, 'schema.json'))) throw new Error('Repository is not initialized');
      }
      return this.repository.inventory({ email: m.email, workspaceId, offset: m.offset ?? 0, limit: m.limit ?? 200 });
    }
    if (m.op === 'chunk' && this.repoRun) return this.repoChunk(m);
    if (m.op === 'conversation-commit' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      if (!run.scopes.has(workspaceId) || run.finished.has(workspaceId)) throw new Error('Workspace is not writable');
      const id = segment(m.id);
      const scopeDir = run.scopes.get(workspaceId).dir;
      const part = safeJoin(scopeDir, 'conversations', id, '.raw.part');
      if (!fs.existsSync(part)) throw new Error('Transfer is incomplete');
      const buffer = fs.readFileSync(part);
      try {
        const item = this.repository.commitConversation({ email: run.email, workspaceId, id, summary: m.summary ?? {}, sha256: m.sha256, bytes: m.bytes, buffer });
        fs.rmSync(part, { force: true });
        run.transfers.delete(`${workspaceId}:conversation:${id}`);
        return { ok: true, item };
      } catch (error) {
        // A failed commit must not leave the transfer marked complete: the
        // client may retry from offset 0, which overwrites the part file.
        run.transfers.delete(`${workspaceId}:conversation:${id}`);
        throw error;
      }
    }
    if (m.op === 'aux' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      if (!run.scopes.has(workspaceId)) throw new Error('Unexpected workspace');
      if (run.finished.has(workspaceId)) throw new Error('Workspace is not writable');
      const c = json(this.configFile);
      if (!c.expectedEmail || c.expectedEmail.trim().toLowerCase() !== run.email.trim().toLowerCase()) throw new Error('Account binding changed during backup');
      // writeAuxiliary re-validates the repository/workspace identity internally.
      const result = this.repository.writeAuxiliary({ email: run.email, workspaceId, kind: m.kind, status: m.status, data: m.data, sha256: m.sha256, error: m.error });
      const stats = run.workspaceStats.get(workspaceId) ?? { auxiliary: {}, requests: { auxiliary: 0 } };
      stats.auxiliary[result.kind] = result.status;
      if (result.status === 'updated') stats.requests.auxiliary += 1;
      run.workspaceStats.set(workspaceId, stats);
      return result;
    }
    if (m.op === 'workspace-finish' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      if (!run.scopes.has(workspaceId)) throw new Error('Unexpected workspace');
      if (run.finished.has(workspaceId)) throw new Error('Workspace already finished');
      if ([...run.transfers.keys()].some(key => key.startsWith(`${workspaceId}:`))) throw new Error('Workspace has incomplete transfers');
      if (!Array.isArray(m.errors)) throw new Error('Missing errors');
      run.finished.add(workspaceId);
      run.workspaceErrors.set(workspaceId, m.errors);
      const conversationCount = this.repository.conversationCount(run.email, workspaceId);
      const state = m.errors.length ? 'partial' : 'complete';
      return { ok: true, state, conversationCount };
    }
    if (m.op === 'run-finish' && this.repoRun) {
      const run = this.repoRun;
      if (run.accounts.some(a => !run.finished.has(a.id))) throw new Error('Not all workspaces were finished');
      const finishedAt = new Date().toISOString();
      for (const account of run.accounts) {
        try { this.repository.cleanupTransfers(run.email, account.id); } catch { /* report the run regardless */ }
      }
      run.transfers.clear();
      const scopes = run.accounts.map(a => {
        const errors = run.workspaceErrors.get(a.id) ?? [];
        const stats = run.workspaceStats.get(a.id) ?? { auxiliary: {}, requests: { auxiliary: 0 } };
        return { workspaceId: a.id, state: errors.length ? 'partial' : 'complete', errors, conversationCount: this.repository.conversationCount(run.email, a.id), auxiliary: stats.auxiliary, requests: stats.requests };
      });
      const state = scopes.every(s => s.state === 'complete') ? 'complete' : 'partial';
      const reportPath = this.repository.writeReport(run.runId, { schemaVersion: SCHEMA_VERSION, runId: run.runId, trigger: run.trigger, startedAt: run.startedAt, finishedAt, state, scopes });
      const details = {
        runId: run.runId,
        reportPath,
        repositoryRoot: this.repository.dir,
        phase: state,
        current: scopes.reduce((n, s) => n + s.conversationCount, 0),
        problem: state === 'complete' ? null : 'Some scopes did not complete; see the repository report',
      };
      if (state === 'complete') {
        details.lastSuccessAt = finishedAt;
        details.lastSuccessSlot = dueSlot(new Date(run.startedAt), json(this.configFile));
        writeJson(path.join(this.root, 'latest-success.json'), { runId: run.runId, reportPath, repositoryRoot: this.repository.dir, finishedAt });
      }
      this.status(state, details);
      this.log('repository-finished', { runId: run.runId, state });
      const fullRange = run.options.forceCurrent !== true;
      this.releaseLock();
      this.repository = undefined;
      this.repoRun = undefined;
      return { state, reportPath, fullRange };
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
  repoChunk(m) {
    const run = this.repoRun;
    const workspaceId = segment(m.workspaceId);
    if (!run.scopes.has(workspaceId) || run.finished.has(workspaceId)) throw new Error('Workspace is not writable');
    const id = segment(m.id);
    if (!['conversation', 'file'].includes(m.kind) || typeof m.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(m.data)) throw new Error('Invalid transfer');
    const scopeDir = run.scopes.get(workspaceId).dir;
    const key = `${workspaceId}:${m.kind}:${id}`;
    const offset = run.transfers.get(key) ?? 0;
    if (m.offset !== offset) throw new Error('Transfer offset mismatch');
    const data = Buffer.from(m.data, 'base64');
    const temp = m.kind === 'conversation'
      ? safeJoin(scopeDir, 'conversations', id, '.raw.part')
      : safeJoin(scopeDir, 'files', `.${id}.part`);
    if (offset === 0) {
      fs.mkdirSync(path.dirname(temp), { recursive: true });
      fs.writeFileSync(temp, data);
    } else fs.appendFileSync(temp, data);
    run.transfers.set(key, offset + data.length);
    if (!m.last) return { ok: true };
    if (m.kind === 'file') {
      const buffer = fs.readFileSync(temp);
      try {
        const entry = this.repository.commitFile({ email: run.email, workspaceId, id, buffer, meta: m.meta ?? {} });
        fs.rmSync(temp, { force: true });
        run.transfers.delete(key);
        return { ok: true, file: entry };
      } catch (error) {
        run.transfers.delete(key);
        throw error;
      }
    }
    return { ok: true };
  }
  release() {
    this.releaseLock();
    this.runDir = undefined;
    this.workspaces.clear();
  }
  abort(reason) {
    if (this.repoRun) {
      const run = this.repoRun;
      const finishedAt = new Date().toISOString();
      try {
        const repository = this.repository ?? new BackupRepository(this.root, this.repositoryOptions());
        for (const account of run.accounts) {
          try { repository.cleanupTransfers(run.email, account.id); } catch { /* best effort */ }
        }
        run.transfers.clear();
        const reportPath = repository.writeReport(run.runId, {
          schemaVersion: SCHEMA_VERSION, runId: run.runId, trigger: run.trigger, startedAt: run.startedAt, finishedAt, state: 'failed',
          scopes: run.accounts.map(a => ({ workspaceId: a.id, state: 'failed', errors: [{ category: 'unknown', message: String(reason ?? 'Backup failed').slice(0, 300) }] })),
        });
        this.status('failed', { runId: run.runId, reportPath, phase: 'failed', problem: String(reason ?? 'Backup failed').slice(0, 600) });
        this.log('repository-failed', { runId: run.runId });
      } catch {
        this.status('failed', { problem: String(reason ?? 'Backup failed').slice(0, 600) });
      }
      this.releaseLock();
      this.repoRun = undefined;
      this.repository = undefined;
      return;
    }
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
