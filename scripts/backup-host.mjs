import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractFileReferences, countBranches, toMarkdownExportLayout, toOpenAIExportFormat } from '../packages/core/dist/index.js';
import { BackupRepository, SCHEMA_VERSION, mergeListing, normalizeListing } from './backup-repository.mjs';

import {scheduleTimes,dueSlot} from '../apps/backup-extension/schedule.js';

export const ROOT = process.env.CHATLIBERATE_BACKUP_ROOT || 'D:/ChatGPT-Backups';
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
// Reports and logs are structural only: never persist titles, chat text, tokens or URLs.
function sanitizeMessage(value) {
  return String(value ?? 'unknown error')
    .replace(/https?:\/\/[^\s"']+/gi, '[url]')
    .slice(0, 300);
}
function normalizeErrors(list, category) {
  if (!Array.isArray(list)) throw new Error('Missing errors');
  return list.map(entry => (entry && typeof entry === 'object' && !Array.isArray(entry)
    ? { category: sanitizeMessage(entry.category ?? category).slice(0, 60), message: sanitizeMessage(entry.message ?? entry.error) }
    : { category, message: sanitizeMessage(entry) }));
}
function freshRepoStats() {
  return {
    scanned: 0, new: 0, updated: 0, skipped: 0, uncertain: 0, forced: 0, failed: 0, cloudMissing: 0,
    attachmentsDownloaded: 0, attachmentsReused: 0, attachmentsFailed: 0, attachmentsUnavailable: 0,
    auxiliary: {},
    requests: { index: 0, detail: 0, attachment: 0, auxiliary: 0 },
  };
}
// Run options are validated once so every later op can rely on their shape.
function repoRunOptions(options = {}) {
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) throw new Error('Invalid run options');
  const value = options ?? {};
  if (value.forceAll !== undefined && typeof value.forceAll !== 'boolean') throw new Error('Invalid run options');
  if (value.forceCurrent !== undefined && typeof value.forceCurrent !== 'boolean') throw new Error('Invalid run options');
  const ids = value.forceConversationIds ?? [];
  if (!Array.isArray(ids) || ids.length > 5000) throw new Error('Invalid run options');
  return {
    forceAll: value.forceAll === true,
    forceCurrent: value.forceCurrent === true,
    forceConversationIds: ids.map(id => segment(id)),
  };
}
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
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* spin */ } }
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
  // One structural report entry per scope. Shared by successful and failed runs
  // so both report shapes stay identical and machine-checkable.
  scopeReports(run, repository = this.repository) {
    return run.accounts.map(a => {
      const ws = run.scopes.get(a.id);
      return {
        workspaceId: a.id,
        state: ws?.finishState ?? 'failed',
        indexComplete: ws?.indexComplete === true,
        conversationCount: repository.conversationCount(run.email, a.id),
        counts: { ...(ws?.stats ?? freshRepoStats()), planned: ws?.planned.size ?? 0, committed: ws?.committed.size ?? 0 },
        attachmentsDownloaded: ws?.stats.attachmentsDownloaded ?? 0,
        attachmentsReused: ws?.stats.attachmentsReused ?? 0,
        attachmentsFailed: ws?.stats.attachmentsFailed ?? 0,
        attachmentsUnavailable: ws?.stats.attachmentsUnavailable ?? 0,
        auxiliary: ws?.stats.auxiliary ?? {},
        requests: { ...(ws?.stats.requests ?? freshRepoStats().requests) },
        durationMs: typeof ws?.startedAt === 'number' ? Date.now() - ws.startedAt : null,
        errors: ws?.finishErrors ?? [],
      };
    });
  }
  // Status needs a denominator: the workspace index is exactly the work this
  // run can see. `current` is the durable conversation count (cloud-missing
  // snapshots included), so a fully skipped second run still reports 93/93.
  repoTotals(run) {
    let total = 0;
    let current = 0;
    for (const account of run.accounts) {
      total += run.scopes.get(account.id)?.index?.size ?? 0;
      try { current += this.repository.conversationCount(run.email, account.id); } catch { /* unreadable scope */ }
    }
    if (!total) total = current;
    return { current, total: Math.max(total, current) };
  }
  // The bounded first-run migration imports the run named by
  // `<root>/latest-success.json` (or the newest run directory when that pointer
  // is missing or stale); older runs are deferred to an explicit `repo-import`.
  legacyRunHint() {
    const runsDir = path.join(this.root, 'runs');
    let runs = [];
    try {
      runs = fs.readdirSync(runsDir)
        .filter(name => {
          if (typeof name !== 'string' || !/^[a-zA-Z0-9._-]{1,180}$/.test(name)) return false;
          try { return fs.lstatSync(path.join(runsDir, name)).isDirectory(); } catch { return false; }
        })
        .sort();
    } catch { /* no legacy runs at all */ }
    const newest = runs[runs.length - 1];
    try {
      const pointer = json(path.join(this.root, 'latest-success.json'));
      if (pointer && typeof pointer.runDir === 'string' && pointer.runDir.trim()) {
        const name = path.basename(path.resolve(pointer.runDir.trim()));
        if (runs.includes(name)) return name;
      }
    } catch { /* unreadable pointer falls back to the newest run */ }
    return newest;
  }
  // Take the reclaim guard (a directory) so lock creation and stale-lock
  // reclamation are serialized: two processes can never both inspect the pid,
  // both unlink, and both create. A crashed holder leaves only a directory,
  // so a guard older than 30s is treated as stale and removed.
  acquireLockGuard() {
    const guard = path.join(this.root, 'backup.lock.guard');
    // A crashed holder leaves the directory behind. Wait longer than the
    // stale threshold instead of failing while the stale guard is still
    // considered fresh (400 * 10ms previously gave up after only 4s).
    for (let attempt = 0; attempt < 3500; attempt++) {
      try {
        fs.mkdirSync(guard);
        return guard;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      try {
        const stat = fs.statSync(guard);
        if (Date.now() - stat.mtimeMs > 30_000) {
          try { fs.rmdirSync(guard); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          continue;
        }
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      sleepSync(10);
    }
    throw new Error('Another backup process is running');
  }
  acquireLock() {
    const lockFile = path.join(this.root, 'backup.lock');
    for (let attempt = 0; attempt < 20; attempt++) {
      const guard = this.acquireLockGuard();
      try {
        let fd;
        try {
          fd = fs.openSync(lockFile, 'wx');
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        if (fd !== undefined) {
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
        // The lock already exists. Only the guard holder reads its pid, so a
        // lock cannot be replaced or deleted out from under a live holder.
        let pid;
        try { pid = Number(fs.readFileSync(lockFile, 'utf8').trim()); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        let alive = false;
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); alive = true; }
          catch (killError) { if (killError.code === 'EPERM') alive = true; else if (killError.code !== 'ESRCH') throw killError; }
        }
        if (alive) throw new Error('Another backup process is running');
        try { fs.unlinkSync(lockFile); } catch (unlinkError) { if (unlinkError.code !== 'ENOENT') throw unlinkError; }
      } finally {
        try { fs.rmdirSync(guard); } catch { /* guard cleanup is best effort */ }
      }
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
  // Latest complete full-range success report, read defensively for the
  // management UI. A legacy pointer (runDir only), a missing file or an
  // invalid/unreadable report simply renders as absent.
  latestReport() {
    try {
      const latestFile = path.join(this.root, 'latest-success.json');
      if (!fs.existsSync(latestFile)) return null;
      const latest = json(latestFile);
      if (!latest || typeof latest.reportPath !== 'string') return null;
      const reportFile = path.resolve(latest.reportPath);
      if (!reportFile.startsWith(path.resolve(this.root) + path.sep) || !fs.existsSync(reportFile)) return null;
      const report = json(reportFile);
      if (!report || typeof report !== 'object' || Array.isArray(report) || typeof report.state !== 'string') return null;
      return { ...report, reportPath: reportFile };
    } catch { return null; }
  }
  config() {
    return { ...json(this.configFile), times:scheduleTimes(json(this.configFile)), root: this.root, status: fs.existsSync(this.statusFile) ? json(this.statusFile) : { state: 'not-started' }, latestReport: this.latestReport() };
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
      if (this.runDir || this.repoRun) throw new Error('Backup is already running');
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
      const options = repoRunOptions(m.options);
      this.acquireLock();
      try {
        this.repository = new BackupRepository(this.root, this.repositoryOptions());
        // A first run (no schema yet) migrates legacy runs/ automatically so
        // the product path needs no chat-page `repo-import` op. The legacy
        // source is read-only; a bad source is logged, never fatal.
        const firstRun = !fs.existsSync(path.join(this.repository.dir, 'schema.json'));
        this.repository.ensure();
        const scopes = new Map();
        const startedAt = Date.now();
        // Recover interrupted commits/transfers before accepting new chunks.
        this.repository.recoverAll();
        if (firstRun) {
          try {
            // Only the referenced run (or the newest one) is migrated here: a
            // 160-run history must not stall repository initialization. The
            // remaining runs stay available to the explicit `repo-import` op.
            const hint = this.legacyRunHint();
            const imported = this.repository.importLegacy({ email: m.email.trim(), runIds: hint ? [hint] : [] });
            this.log('repository-imported-auto', { imported: imported.imported, skipped: imported.skipped, quarantine: imported.quarantine.length, deferred: imported.deferred, run: hint ?? null });
          } catch (error) {
            this.log('repository-import-failed-auto', { error: sanitizeMessage(error) });
          }
        }
        for (const account of m.accounts) {
          scopes.set(account.id, {
            workspaceId: account.id,
            scope: this.repository.openScope({ email: m.email, workspaceId: account.id, name: account.name }),
            index: new Map(),
            indexPages: 0,
            indexDone: false,
            indexComplete: false,
            indexErrors: [],
            indexDuplicates: 0,
            plan: null,
            planStats: null,
            stats: freshRepoStats(),
            committed: new Set(),
            planned: new Set(),
            finished: false,
            finishState: null,
            finishErrors: [],
            startedAt,
          });
        }
        const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
        this.repoRun = {
          runId,
          email: m.email.trim(),
          accounts: m.accounts,
          trigger: typeof m.trigger === 'string' ? m.trigger : 'manual',
          options,
          routing: m.routing,
          startedAt: new Date().toISOString(),
          scopes,
          finished: new Set(),
          transfers: new Map(),
          sharedErrors: [],
        };
        this.status('running', { runId, phase: 'repository', current: 0, total: null, fullRange: options.forceCurrent !== true, slot: dueSlot(new Date(this.repoRun.startedAt), c) });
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
          // An explicit import scans every legacy run by default; a caller may
          // narrow it to specific runs (the first-run migration does this).
          ...(Array.isArray(m.runIds) ? { runIds: m.runIds } : {}),
          ...(Array.isArray(m.runPaths) ? { runPaths: m.runPaths } : {}),
        });
        this.log('repository-imported', { imported: result.imported, skipped: result.skipped, quarantine: result.quarantine.length, deferred: result.deferred });
        return result;
      } finally {
        this.releaseLock();
      }
    }
    if (m.op === 'repo-export-zip') {
      // Explicit on-demand export only: reads the durable repository and makes
      // no network request. A running backup would expose half-committed state.
      if (this.runDir || this.repoRun) throw new Error('Backup is already running');
      const c = json(this.configFile);
      if (!c.expectedEmail || typeof m.email !== 'string' || c.expectedEmail.trim().toLowerCase() !== m.email.trim().toLowerCase()) throw new Error('Wrong account or account not bound');
      const workspaceId = m.workspaceId === undefined || m.workspaceId === null ? undefined : segment(m.workspaceId);
      this.acquireLock();
      try {
        const repository = new BackupRepository(this.root, this.repositoryOptions());
        const result = repository.exportZip({ email: m.email.trim(), workspaceId });
        this.log('repository-exported', { scopes: result.exports.length, bytes: result.exports.reduce((total, item) => total + item.bytes, 0) });
        return result;
      } finally {
        this.releaseLock();
      }
    }
    if (m.op === 'progress' && this.repoRun) {
      // Structural progress only: no titles, chat text, tokens or URLs. Progress
      // messages do not know the run total, so keep the index-derived total
      // instead of resetting the status line to `current / null`.
      const totals = this.repoTotals(this.repoRun);
      const current = typeof m.current === 'number' ? m.current : null;
      const total = typeof m.total === 'number' ? m.total : totals.total;
      this.status('running', {
        runId: this.repoRun.runId,
        phase: m.phase,
        current,
        total: typeof current === 'number' ? Math.max(total, current) : total,
      });
      return { ok: true };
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
    if (m.op === 'index-page' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      const ws = run.scopes.get(workspaceId);
      if (!ws) throw new Error('Unexpected workspace');
      if (ws.finished) throw new Error('Workspace is not writable');
      if (ws.indexDone) throw new Error('Conversation index is already finished');
      if (!Array.isArray(m.items)) throw new Error('Missing index items');
      if (m.items.length > 200) throw new Error('Index page is too large');
      const done = m.done === true;
      const complete = m.complete === true;
      if (!done && !m.items.length) throw new Error('empty-index-page');
      if (JSON.stringify(m.items).length > 512 * 1024) throw new Error('Index page is too large');
      const errors = m.errors === undefined ? [] : normalizeErrors(m.errors, 'index');
      if (errors.length > 50) throw new Error('Too many index errors');
      let duplicates = 0;
      for (const item of m.items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Malformed index item');
        const listing = normalizeListing(item);
        const existing = ws.index.get(listing.id);
        if (existing) {
          duplicates += 1;
          ws.index.set(listing.id, mergeListing(existing, listing));
        } else ws.index.set(listing.id, listing);
      }
      ws.indexPages += 1;
      ws.indexDuplicates += duplicates;
      // Content reports the real index fetches it issued (list pages, sidebar,
      // project pages) so the run report matches the network calls, not the
      // number of index messages.
      ws.stats.requests.index = typeof m.indexRequests === 'number'
        ? m.indexRequests
        : ws.stats.requests.index + 1;
      ws.indexErrors.push(...errors);
      ws.stats.scanned = ws.index.size;
      let result = { ok: true, complete: false, scanned: ws.index.size, duplicates: ws.indexDuplicates };
      if (done) {
        // Only a done, error-free page sequence may reconcile cloud state.
        const reconciled = this.repository.reconcileIndex({
          email: run.email,
          workspaceId,
          items: [...ws.index.values()],
          runId: run.runId,
          complete: complete && ws.indexErrors.length === 0,
        });
        ws.indexDone = true;
        ws.indexComplete = complete && ws.indexErrors.length === 0;
        ws.stats.scanned = reconciled.scanned;
        ws.stats.cloudMissing = reconciled.cloudMissing;
        result = { ok: true, complete: ws.indexComplete, scanned: reconciled.scanned, duplicates: ws.indexDuplicates };
      }
      return result;
    }
    if (m.op === 'plan' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      const ws = run.scopes.get(workspaceId);
      if (!ws) throw new Error('Unexpected workspace');
      if (!ws.indexDone) throw new Error('Conversation index is not finished');
      if (!ws.plan) {
        ws.plan = this.repository.planWorkspace({
          email: run.email,
          workspaceId,
          indexItems: [...ws.index.values()],
          runId: run.runId,
          options: { ...run.options, indexComplete: ws.indexComplete },
        });
        ws.planStats = ws.plan.stats;
        ws.stats.scanned = ws.planStats.scanned;
        ws.stats.skipped = ws.planStats.skipped;
        ws.stats.uncertain = ws.planStats.uncertain;
        ws.stats.forced = ws.planStats.forced;
        for (const item of ws.plan.items) ws.planned.add(item.id);
      }
      const offset = Number.isInteger(m.offset) && m.offset >= 0 ? m.offset : 0;
      const limit = Number.isInteger(m.limit) && m.limit > 0 && m.limit <= 200 ? m.limit : 200;
      // The plan gives the run a denominator before the first item completes.
      const totals = this.repoTotals(run);
      this.status('running', { runId: run.runId, phase: 'planning', current: totals.current, total: totals.total });
      const items = ws.plan.items.slice(offset, offset + limit);
      const nextOffset = offset + items.length < ws.plan.items.length ? offset + items.length : null;
      return { items, nextOffset, indexComplete: ws.indexComplete };
    }
    if (m.op === 'conversation-refs' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      const ws = run.scopes.get(workspaceId);
      if (!ws) throw new Error('Unexpected workspace');
      const id = segment(m.id);
      let raw;
      try { raw = json(safeJoin(ws.scope.dir, 'conversations', id, 'raw.json')); }
      catch { throw new Error('Conversation snapshot is not readable'); }
      let refs = [];
      try { refs = extractFileReferences(raw) ?? []; } catch { refs = []; }
      // Expose per-reference integrity so the client requests only broken files.
      // The host is the only party that can inspect the bytes on disk.
      const summary = this.repository.attachmentSummary(run.email, workspaceId, id);
      const states = new Map();
      for (const [state, ids] of Object.entries(summary.fileIds)) {
        for (const fileId of ids) states.set(fileId, state);
      }
      return {
        refs: refs
          .filter(ref => ref && typeof ref.fileId === 'string' && ref.fileId)
          .map(ref => ({ fileId: ref.fileId, type: ref.type ?? null, metadata: ref.metadata ?? null, conversationId: id, state: states.get(ref.fileId) ?? 'missing' })),
      };
    }
    if (m.op === 'chunk' && this.repoRun) return this.repoChunk(m);
    if (m.op === 'file-unavailable' && this.repoRun) {
      // A permanent download failure (404/410). Recorded as a durable negative
      // fact so later runs stop retrying it and reports can surface the gap.
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      const ws = run.scopes.get(workspaceId);
      if (!ws || ws.finished) throw new Error('Workspace is not writable');
      const id = segment(m.id);
      const reason = typeof m.reason === 'string' && m.reason.trim() ? m.reason.trim().slice(0, 120) : 'permanently-unavailable';
      const entry = this.repository.markFileUnavailable({ email: run.email, workspaceId, id, reason });
      ws.stats.attachmentsUnavailable += 1;
      return { ok: true, file: entry, state: 'unavailable' };
    }
    if (m.op === 'conversation-commit' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      const ws = run.scopes.get(workspaceId);
      if (!ws || ws.finished) throw new Error('Workspace is not writable');
      const id = segment(m.id);
      const part = safeJoin(ws.scope.dir, 'conversations', id, '.raw.part');
      if (!fs.existsSync(part)) throw new Error('Transfer is incomplete');
      const buffer = fs.readFileSync(part);
      // The listing is the merged index view when the conversation was indexed;
      // freshness is only granted when the fetched raw agrees with it.
      const listing = normalizeListing({ ...(m.summary ?? {}), id });
      const indexed = ws.index.get(id);
      const summary = indexed ? mergeListing(indexed, listing) : listing;
      let raw = null;
      try { raw = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, '')); } catch { raw = null; }
      const rawUpdate = typeof raw?.update_time === 'number' ? raw.update_time : null;
      const rawTitle = typeof raw?.title === 'string' ? raw.title : null;
      // Freshness is decided by comparing the fetched detail with the listing
      // that triggered the fetch, exactly as the spec states. A globally
      // incomplete index does not invalidate the listings it did return: the
      // old index-completeness gate falsely marked whole runs as raced.
      const hasSummary = summary.updateTime !== null || summary.title !== null;
      // Project listings omit update_time entirely. Their detail is still
      // trustworthy when the title agrees; only a differing timestamp means a
      // list/detail race.
      const agreed = rawUpdate !== null
        && (summary.updateTime === null || rawUpdate === summary.updateTime)
        && rawTitle === (summary.title ?? null);
      // Clients that never published any listing keep the default pending state.
      const freshness = hasSummary
        ? (agreed ? { trusted: true, reason: 'index-verified' } : { trusted: false, reason: 'listing-race' })
        : undefined;
      const isNew = !this.repository.readMeta(run.email, workspaceId, id);
      try {
        const result = this.repository.commitConversation({
          email: run.email, workspaceId, id, summary, listing: summary, ...(freshness ? { freshness } : {}),
          sha256: m.sha256, bytes: m.bytes, buffer,
        });
        fs.rmSync(part, { force: true });
        run.transfers.delete(`${workspaceId}:conversation:${id}`);
        // The id is accounted for either way: a stale detail response must not
        // make workspace-finish report an uncommitted conversation.
        ws.committed.add(id);
        ws.stats.requests.detail += 1;
        if (result.skipped === true) {
          ws.stats.skipped += 1;
          ws.stats.uncertain += 1;
          return { ok: true, skipped: true, reason: result.reason, item: result.item };
        }
        if (isNew) ws.stats.new += 1; else ws.stats.updated += 1;
        return { ok: true, item: result };
      } catch (error) {
        // A failed commit must not leave the transfer marked complete: the
        // client may retry from offset 0, which overwrites the part file.
        run.transfers.delete(`${workspaceId}:conversation:${id}`);
        ws.stats.failed += 1;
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
      const ws = run.scopes.get(workspaceId);
      ws.stats.auxiliary[result.kind] = result.status;
      if (result.status === 'updated') ws.stats.requests.auxiliary += 1;
      return result;
    }
    if (m.op === 'workspace-finish' && this.repoRun) {
      const run = this.repoRun;
      const workspaceId = segment(m.workspaceId);
      const ws = run.scopes.get(workspaceId);
      if (!ws) throw new Error('Unexpected workspace');
      if (ws.finished) throw new Error('Workspace already finished');
      if ([...run.transfers.keys()].some(key => key.startsWith(`${workspaceId}:`))) throw new Error('Workspace has incomplete transfers');
      const errors = [...ws.indexErrors, ...normalizeErrors(m.errors, 'workspace')];
      if (!ws.indexDone) {
        // Legacy clients (pre-index protocol) keep their previous semantics.
        ws.indexDone = true;
        ws.indexComplete = m.indexComplete !== false;
      } else if (m.indexComplete !== undefined && (m.indexComplete === true) !== ws.indexComplete) {
        errors.push({ category: 'index', message: 'Index completion mismatch between client and host' });
      }
      const planned = [...ws.planned];
      const deferred = [];
      const repaired = [];
      const uncommitted = [];
      let deferredRefs = 0;
      for (const id of planned) {
        const reason = ws.plan?.items.find(item => item.id === id)?.reason;
        if (ws.committed.has(id)) {
          // A committed body can still be incomplete: references that never
          // became valid keep the workspace partial. `unavailable` is a
          // permanent fact and is surfaced in counts, not as a failure.
          const states = this.repository.attachmentSummary(run.email, workspaceId, id).fileIds;
          const broken = [...new Set([...states.missing, ...states.failed, ...states.corrupt, ...states.unverified])];
          if (broken.length) { deferred.push(id); deferredRefs += broken.length; }
          continue;
        }
        if (reason === 'attachment-repair') {
          // No detail request is needed: the stored raw snapshot is the source
          // of truth. Only an attachment that is still broken keeps the scope
          // partial; a repaired one lets the workspace complete.
          const states = this.repository.attachmentSummary(run.email, workspaceId, id).fileIds;
          const broken = [...new Set([...states.missing, ...states.failed, ...states.corrupt, ...states.unverified])];
          if (!broken.length) { repaired.push(id); continue; }
          deferred.push(id);
          deferredRefs += broken.length;
        } else uncommitted.push(id);
      }
      if (uncommitted.length) errors.push({ category: 'commit', message: `${uncommitted.length} planned conversations were not committed` });
      if (deferred.length) errors.push({ category: 'attachments', message: `${deferred.length} conversations still need ${deferredRefs} attachments (missing/failed/corrupt/unverified)` });
      if (!ws.indexComplete) errors.push({ category: 'index', message: 'Conversation index was incomplete' });
      // Derive Markdown for every conversation in the scope: raw commits may be
      // followed by attachment repairs, so this pass (not the commit) is the
      // single place that reconciles derived files, INDEX and repaired gaps.
      const markdown = this.repository.deriveMarkdown({ email: run.email, workspaceId });
      errors.push(...markdown.errors);
      const conversationCount = this.repository.conversationCount(run.email, workspaceId);
      ws.finished = true;
      ws.finishState = errors.length ? 'partial' : 'complete';
      ws.finishErrors = errors;
      run.finished.add(workspaceId);
      const counts = {
        scanned: ws.stats.scanned,
        planned: planned.length,
        committed: ws.committed.size,
        deferred: deferred.length,
        repaired: repaired.length,
        markdownWritten: markdown.markdownWritten,
        markdownRepaired: markdown.markdownRepaired,
        markdownUnchanged: markdown.markdownUnchanged,
        markdownIndexUpdated: markdown.indexUpdated,
        attachmentsDownloaded: ws.stats.attachmentsDownloaded,
        attachmentsReused: ws.stats.attachmentsReused,
        attachmentsFailed: ws.stats.attachmentsFailed,
        attachmentsUnavailable: ws.stats.attachmentsUnavailable,
        skipped: ws.stats.skipped,
        new: ws.stats.new,
        updated: ws.stats.updated,
        uncertain: ws.stats.uncertain,
        forced: ws.stats.forced,
        failed: ws.stats.failed,
        cloudMissing: ws.stats.cloudMissing,
        duplicates: ws.indexDuplicates,
        requests: { ...ws.stats.requests },
      };
      return { ok: true, state: ws.finishState, conversationCount, counts };
    }
    if (m.op === 'run-finish' && this.repoRun) {
      const run = this.repoRun;
      if (run.accounts.some(a => !run.finished.has(a.id))) throw new Error('Not all workspaces were finished');
      const finishedAt = new Date().toISOString();
      for (const account of run.accounts) {
        try { this.repository.cleanupTransfers(run.email, account.id); } catch { /* report the run regardless */ }
      }
      run.transfers.clear();
      // A conversation id owned by two workspaces would overwrite snapshots and
      // attachments; such a run can never be a success.
      const owners = new Map();
      for (const ws of run.scopes.values()) {
        // Include skipped index entries: an unchanged conversation in one scope
        // and a changed one in another still collide on durable paths.
        for (const id of new Set([...ws.index.keys(), ...ws.planned, ...ws.committed])) {
          const list = owners.get(id) ?? [];
          list.push(ws.workspaceId);
          owners.set(id, list);
        }
      }
      const overlaps = [...owners.entries()].filter(([, ids]) => new Set(ids).size > 1).map(([id]) => id);
      const sharedErrors = [...run.sharedErrors];
      if (overlaps.length) sharedErrors.push({ category: 'workspace-overlap', message: `${overlaps.length} conversation ids appear in more than one workspace` });
      const scopes = this.scopeReports(run);
      // The durable totals are the same on a first and a fully skipped run.
      const totals = this.repoTotals(run);
      const state = sharedErrors.length || scopes.some(s => s.state !== 'complete') ? 'partial' : 'complete';
      // Per-run result and full-range scheduling success are distinct: only a
      // complete full-range run (including a no-op) may satisfy a slot.
      const slot = dueSlot(new Date(run.startedAt), json(this.configFile));
      const fullRange = run.options.forceCurrent !== true;
      const reportPath = this.repository.writeReport(run.runId, {
        schemaVersion: SCHEMA_VERSION, runId: run.runId, trigger: run.trigger, slot, startedAt: run.startedAt, finishedAt, state, fullRange,
        indexComplete: scopes.every(s => s.indexComplete), errors: sharedErrors, scopes,
      });
      const details = {
        runId: run.runId,
        reportPath,
        repositoryRoot: this.repository.dir,
        phase: state,
        fullRange,
        slot,
        current: totals.current,
        total: totals.total,
        problem: state === 'complete' ? null : 'Some scopes did not complete; see the repository report',
      };
      if (state === 'complete' && fullRange) {
        details.lastSuccessAt = finishedAt;
        details.lastSuccessSlot = slot;
        writeJson(path.join(this.root, 'latest-success.json'), { runId: run.runId, reportPath, repositoryRoot: this.repository.dir, fullRange: true, slot, finishedAt });
      }
      this.status(state, details);
      this.log('repository-finished', { runId: run.runId, state });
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
    const scopeDir = run.scopes.get(workspaceId).scope.dir;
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
      const ws = run.scopes.get(workspaceId);
      const meta = m.meta && typeof m.meta === 'object' ? m.meta : {};
      const digest = createHash('sha256').update(buffer).digest('hex');
      const expectedSha = typeof meta.sha256 === 'string' && meta.sha256.trim() ? meta.sha256.trim().toLowerCase() : null;
      const expectedBytes = Number.isInteger(meta.bytes) ? meta.bytes : null;
      // One completed file transfer, regardless of reuse or integrity outcome.
      ws.stats.requests.attachment += 1;
      try {
        if ((expectedSha !== null && expectedSha !== digest) || (expectedBytes !== null && expectedBytes !== buffer.length)) {
          // The transfer finished but the bytes do not match the supplied
          // metadata. Record an independent failure; never write corrupt bytes
          // and never invalidate the already-stored conversation snapshot.
          const entry = this.repository.markFileFailed({
            email: run.email, workspaceId, id, meta,
            error: expectedSha !== null && expectedSha !== digest ? 'attachment hash mismatch' : 'attachment size mismatch',
          });
          ws.stats.attachmentsFailed += 1;
          return { ok: true, file: entry, state: 'failed' };
        }
        const files = this.repository.readFiles(ws.scope);
        const existing = files[id];
        if (existing && existing.state === 'valid' && existing.sha256 === digest && existing.bytes === buffer.length
          && this.repository.fileState(ws.scope.dir, existing) === 'valid') {
          // Same hash as a healthy local file: reuse it without rewriting.
          ws.stats.attachmentsReused += 1;
          return { ok: true, file: existing, reused: true };
        }
        const verified = expectedSha !== null && expectedBytes !== null && expectedSha === digest && expectedBytes === buffer.length;
        const entry = this.repository.commitFile({ email: run.email, workspaceId, id, buffer, meta, verified });
        ws.stats.attachmentsDownloaded += 1;
        return { ok: true, file: entry, reused: false };
      } catch (error) {
        try {
          this.repository.markFileFailed({ email: run.email, workspaceId, id, meta, error: sanitizeMessage(error) });
        } catch { /* the failure report below still stands */ }
        ws.stats.attachmentsFailed += 1;
        return { ok: true, file: null, state: 'failed' };
      } finally {
        fs.rmSync(temp, { force: true });
        run.transfers.delete(key);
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
      const slot = dueSlot(new Date(run.startedAt), json(this.configFile));
      const fullRange = run.options.forceCurrent !== true;
      const message = String(reason ?? 'Backup failed').slice(0, 300);
      try {
        const repository = this.repository ?? new BackupRepository(this.root, this.repositoryOptions());
        for (const account of run.accounts) {
          try { repository.cleanupTransfers(run.email, account.id); } catch { /* best effort */ }
        }
        run.transfers.clear();
        // Scopes that never finished are failed; scopes that already finished keep
        // their own result so the report stays localizable.
        for (const ws of run.scopes.values()) {
          if (!ws.finishState) {
            ws.finishState = 'failed';
            ws.finishErrors.push({ category: 'unknown', message });
          }
        }
        const scopes = this.scopeReports(run, repository);
        const reportPath = repository.writeReport(run.runId, {
          schemaVersion: SCHEMA_VERSION, runId: run.runId, trigger: run.trigger, slot, startedAt: run.startedAt, finishedAt, state: 'failed', fullRange,
          indexComplete: scopes.every(scope => scope.indexComplete), errors: [{ category: 'run', message }], scopes,
        });
        this.status('failed', { runId: run.runId, reportPath, phase: 'failed', fullRange, slot, problem: String(reason ?? 'Backup failed').slice(0, 600) });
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
