import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { extractFileReferences } from '../packages/core/dist/index.js';

export const SCHEMA_VERSION = 1;
const SAFE = /^[a-zA-Z0-9_-]{1,180}$/;
const TEMP_SUFFIX = '.tmp';

function segment(value) {
  if (typeof value !== 'string' || !SAFE.test(value)) throw new Error('Unsafe or missing identifier');
  return value;
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function resolveWithin(base, ...parts) {
  const root = path.resolve(base);
  const target = path.resolve(root, ...parts);
  if (!target.startsWith(root + path.sep)) throw new Error('Unsafe repository path');
  return target;
}
export const accountKey = (email) => createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 24);

function fileExtension(meta = {}) {
  const ext = meta.fileName ? path.extname(meta.fileName) : '';
  if (/^\.[a-zA-Z0-9]{1,16}$/.test(ext)) return ext;
  return ({ 'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' })[meta.contentType?.split(';')[0].trim()] || '';
}

// Atomic replace in the target directory: write a temp sibling, flush it, then
// rename over the destination. A failed write never leaves a partial target.
export function atomicWrite(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}${TEMP_SUFFIX}`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx');
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}
export function atomicWriteJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2));
}

// Directory fsync is best effort: Windows does not always allow opening a
// directory for fsync, but the file contents are already flushed by atomicWrite.
function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* best effort */ }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}
function safeReaddir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function listingHash(listing) {
  return createHash('sha256').update(JSON.stringify([
    listing.updateTime ?? null,
    listing.title ?? null,
    listing.archived === true,
    listing.projectId ?? null,
    listing.projectName ?? null,
  ])).digest('hex');
}

export class BackupRepository {
  constructor(root, { faults } = {}) {
    this.root = root;
    this.dir = path.join(root, 'repository');
    // Test seam only: hooks throw synchronously to simulate ENOSPC/disconnect.
    this.faults = faults ?? {};
  }

  fault(name, detail) {
    const hook = this.faults?.[name];
    if (typeof hook === 'function') hook(detail);
  }

  ensure() {
    fs.mkdirSync(this.dir, { recursive: true });
    const schemaFile = resolveWithin(this.dir, 'schema.json');
    if (!fs.existsSync(schemaFile)) {
      const now = new Date().toISOString();
      atomicWriteJson(schemaFile, {
        schemaVersion: SCHEMA_VERSION,
        kind: 'chatliberate-backup-repository',
        createdAt: now,
        updatedAt: now,
        migration: { version: 0 },
      });
    }
    return schemaFile;
  }

  accountDir(email) {
    return resolveWithin(this.dir, 'accounts', accountKey(email));
  }

  openScope({ email, workspaceId, name } = {}) {
    if (typeof email !== 'string' || !email.trim()) throw new Error('Missing account identity');
    segment(workspaceId);
    this.ensure();
    const accountDir = this.accountDir(email);
    fs.mkdirSync(accountDir, { recursive: true });
    const accountFile = resolveWithin(accountDir, 'account.json');
    if (fs.existsSync(accountFile)) {
      const existing = readJson(accountFile);
      if (String(existing.email ?? '').trim().toLowerCase() !== email.trim().toLowerCase()) throw new Error('Repository account identity mismatch');
    } else {
      atomicWriteJson(accountFile, { schemaVersion: SCHEMA_VERSION, email: email.trim(), createdAt: new Date().toISOString() });
    }
    const workspacesDir = resolveWithin(accountDir, 'workspaces');
    fs.mkdirSync(workspacesDir, { recursive: true });
    const dir = resolveWithin(workspacesDir, workspaceId);
    fs.mkdirSync(dir, { recursive: true });
    const workspaceFile = resolveWithin(dir, 'workspace.json');
    if (fs.existsSync(workspaceFile)) {
      const existing = readJson(workspaceFile);
      if (String(existing.email ?? '').trim().toLowerCase() !== email.trim().toLowerCase() || existing.workspaceId !== workspaceId) throw new Error('Repository workspace identity mismatch');
    } else {
      atomicWriteJson(workspaceFile, { schemaVersion: SCHEMA_VERSION, email: email.trim(), workspaceId, name: typeof name === 'string' ? name : null, createdAt: new Date().toISOString() });
    }
    for (const rel of ['conversations', 'files', 'markdown', 'auxiliary']) fs.mkdirSync(resolveWithin(dir, rel), { recursive: true });
    fs.mkdirSync(resolveWithin(dir, 'files', '.quarantine'), { recursive: true });
    return { email: email.trim(), workspaceId, dir, accountDir };
  }

  scope(email, workspaceId) {
    if (typeof email !== 'string' || !email.trim()) throw new Error('Missing account identity');
    segment(workspaceId);
    const accountDir = this.accountDir(email);
    const workspaceFile = resolveWithin(accountDir, 'workspaces', workspaceId, 'workspace.json');
    if (!fs.existsSync(workspaceFile)) throw new Error('Repository workspace identity not found');
    const stored = readJson(workspaceFile);
    if (String(stored.email ?? '').trim().toLowerCase() !== email.trim().toLowerCase() || stored.workspaceId !== workspaceId) throw new Error('Repository workspace identity mismatch');
    const accountFile = resolveWithin(accountDir, 'account.json');
    if (fs.existsSync(accountFile)) {
      const account = readJson(accountFile);
      if (String(account.email ?? '').trim().toLowerCase() !== email.trim().toLowerCase()) throw new Error('Repository account identity mismatch');
    }
    return { email: stored.email ?? email.trim(), workspaceId, dir: path.dirname(workspaceFile), accountDir };
  }

  readFiles(scope) {
    const file = resolveWithin(scope.dir, 'files.json');
    if (!fs.existsSync(file)) return {};
    try {
      const value = readJson(file);
      if (value && value.schemaVersion === SCHEMA_VERSION && value.files && typeof value.files === 'object') return value.files;
    } catch { /* corrupt: rebuild from disk state */ }
    return {};
  }

  attachmentsFor(scopeDir, id, files) {
    const empty = { valid: 0, missing: 0, failed: 0, unverified: 0, corrupt: 0 };
    let conversation;
    try {
      conversation = readJson(resolveWithin(scopeDir, 'conversations', id, 'raw.json'));
    } catch { return empty; }
    let refs;
    try { refs = extractFileReferences(conversation) ?? []; } catch { return empty; }
    const seen = new Set();
    const counts = { ...empty };
    for (const ref of refs) {
      const fileId = ref?.fileId;
      if (typeof fileId !== 'string' || !fileId || seen.has(fileId)) continue;
      seen.add(fileId);
      const entry = files[fileId];
      if (!entry) counts.missing += 1;
      else if (entry.state === 'valid') counts.valid += 1;
      else if (entry.state === 'failed') counts.failed += 1;
      else if (entry.state === 'unverified') counts.unverified += 1;
      else if (entry.state === 'corrupt') counts.corrupt += 1;
      else counts.missing += 1;
    }
    return counts;
  }

  inventoryItem(meta, scopeDir, files) {
    if (!meta || typeof meta !== 'object') return null;
    if (typeof meta.id !== 'string' || !SAFE.test(meta.id)) return null;
    const listing = meta.listing && typeof meta.listing === 'object' ? meta.listing : {};
    return {
      id: meta.id,
      title: meta.title ?? listing.title ?? null,
      update_time: meta.updateTime ?? listing.updateTime ?? null,
      create_time: meta.createTime ?? null,
      archived: listing.archived === true,
      projectId: listing.projectId ?? null,
      projectName: listing.projectName ?? null,
      snapshotValid: meta.snapshot?.valid === true,
      rawSha256: meta.snapshot?.sha256 ?? null,
      rawBytes: meta.snapshot?.bytes ?? null,
      fetchedAt: meta.snapshot?.fetchedAt ?? null,
      freshnessTrusted: meta.freshness?.trusted === true,
      freshnessReason: meta.freshness?.reason ?? 'unknown',
      attachments: this.attachmentsFor(scopeDir, meta.id, files),
      markdownPath: meta.markdown?.path ?? null,
      cloudMissing: meta.cloudMissing ?? null,
    };
  }

  filesStateValid(scope) {
    const file = resolveWithin(scope.dir, 'files.json');
    if (!fs.existsSync(file)) return false;
    try {
      const value = readJson(file);
      return !!value && value.schemaVersion === SCHEMA_VERSION && !!value.files && typeof value.files === 'object';
    } catch { return false; }
  }

  // Rebuild files.json from the bytes on disk. Entries are explicitly marked
  // unverified: presence alone is not proof the download completed correctly.
  rebuildFiles(scope) {
    const files = {};
    const filesDir = resolveWithin(scope.dir, 'files');
    const now = new Date().toISOString();
    for (const entry of safeReaddir(filesDir)) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const dot = entry.name.indexOf('.');
      const id = dot > 0 ? entry.name.slice(0, dot) : entry.name;
      if (!SAFE.test(id)) continue;
      try {
        const data = fs.readFileSync(path.join(filesDir, entry.name));
        files[id] = {
          path: `files/${entry.name}`,
          bytes: data.length,
          sha256: createHash('sha256').update(data).digest('hex'),
          contentType: 'application/octet-stream',
          fileName: entry.name,
          state: 'unverified',
          fetchedAt: null,
          verifiedAt: null,
          recoveredAt: now,
        };
      } catch { /* unreadable bytes stay on disk as orphans, never invented */ }
    }
    atomicWriteJson(resolveWithin(scope.dir, 'files.json'), { schemaVersion: SCHEMA_VERSION, files });
    return files;
  }

  rebuildCatalog(scope) {
    const files = this.filesStateValid(scope) ? this.readFiles(scope) : this.rebuildFiles(scope);
    const conversations = {};
    const convRoot = resolveWithin(scope.dir, 'conversations');
    for (const entry of safeReaddir(convRoot)) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE.test(entry.name)) continue;
      const dir = resolveWithin(convRoot, entry.name);
      // Recover the pair first so a missing/corrupt metadata file is rebuilt
      // from raw and an invalid one is listed instead of silently dropped.
      this.recoverConversation(dir);
      const metaFile = resolveWithin(dir, 'meta.json');
      if (!fs.existsSync(metaFile)) continue;
      try {
        const meta = readJson(metaFile);
        const item = this.inventoryItem(meta, scope.dir, files);
        if (item) conversations[item.id] = item;
      } catch { /* unreadable metadata was not recoverable; never invent */ }
    }
    const catalog = { schemaVersion: SCHEMA_VERSION, email: scope.email, workspaceId: scope.workspaceId, rebuiltAt: new Date().toISOString(), conversations, files };
    atomicWriteJson(resolveWithin(scope.dir, 'catalog.json'), catalog);
    return catalog;
  }

  readCatalog(scope) {
    const file = resolveWithin(scope.dir, 'catalog.json');
    if (!fs.existsSync(file)) return this.rebuildCatalog(scope);
    try {
      const value = readJson(file);
      if (!value || value.schemaVersion !== SCHEMA_VERSION || value.email !== scope.email || value.workspaceId !== scope.workspaceId || !value.conversations || typeof value.conversations !== 'object') throw new Error('Invalid catalog');
      return value;
    } catch {
      return this.rebuildCatalog(scope);
    }
  }

  /* ---------- conversation transaction + recovery helpers ---------- */

  inspectConversationPair(rawFile, metaFile, id) {
    const issues = [];
    let raw = null;
    let meta = null;
    let rawBytes = null;
    let rawSha256 = null;
    let rawOk = false;
    let metaOk = false;
    if (fs.existsSync(rawFile)) {
      try {
        raw = readJson(rawFile);
        rawOk = !!raw && (raw.conversation_id ?? raw.id) === id && !!raw.mapping && typeof raw.mapping === 'object';
        if (!rawOk) issues.push('raw-invalid');
      } catch { raw = null; issues.push('raw-corrupt'); }
      if (raw) {
        try {
          const data = fs.readFileSync(rawFile);
          rawBytes = data.length;
          rawSha256 = createHash('sha256').update(data).digest('hex');
        } catch { raw = null; rawOk = false; issues.push('raw-corrupt'); }
      }
    } else issues.push('raw-missing');
    if (fs.existsSync(metaFile)) {
      try {
        meta = readJson(metaFile);
        metaOk = !!meta && meta.schemaVersion === SCHEMA_VERSION && meta.id === id;
        if (!metaOk) issues.push('meta-invalid');
      } catch { meta = null; issues.push('meta-corrupt'); }
    } else issues.push('meta-missing');
    if (rawOk && metaOk) {
      if (meta.snapshot?.bytes !== rawBytes) issues.push('raw-size-mismatch');
      if (meta.snapshot?.sha256 !== rawSha256) issues.push('raw-hash-mismatch');
      if (meta.snapshot?.valid !== true) issues.push('snapshot-invalid');
      if (meta.listing?.hash !== listingHash(meta.listing ?? {})) issues.push('listing-hash-mismatch');
    }
    return { issues, raw, meta, rawBytes, rawSha256, rawOk, metaOk, pairValid: rawOk && metaOk && issues.length === 0 };
  }

  derivedMetaFromRaw(id, raw, rawFile, rawBytes, rawSha256) {
    const listing = {
      updateTime: raw.update_time ?? null,
      title: raw.title ?? null,
      archived: raw.is_archived === true,
      projectId: raw._projectId ?? raw.gizmo_id ?? null,
      projectName: raw.projectName ?? null,
      seenAt: null,
    };
    let fetchedAt = new Date().toISOString();
    try { fetchedAt = fs.statSync(rawFile).mtime.toISOString(); } catch { /* keep now */ }
    return {
      schemaVersion: SCHEMA_VERSION,
      id,
      title: raw.title ?? null,
      createTime: raw.create_time ?? null,
      updateTime: raw.update_time ?? null,
      listing: { ...listing, hash: listingHash(listing) },
      snapshot: { sha256: rawSha256, bytes: rawBytes, fetchedAt, valid: true },
      freshness: { trusted: false, reason: 'missing-metadata' },
      cloudMissing: null,
      markdown: null,
      updatedAt: new Date().toISOString(),
    };
  }

  invalidMeta(id, existing, reason) {
    const base = existing && typeof existing === 'object' && existing.schemaVersion === SCHEMA_VERSION && existing.id === id ? existing : {
      schemaVersion: SCHEMA_VERSION,
      id,
      title: null,
      createTime: null,
      updateTime: null,
      listing: { updateTime: null, title: null, archived: false, projectId: null, projectName: null, hash: listingHash({}) },
      cloudMissing: null,
      markdown: null,
    };
    return {
      ...base,
      schemaVersion: SCHEMA_VERSION,
      id,
      snapshot: { ...(base.snapshot ?? {}), valid: false },
      freshness: { trusted: false, reason },
      updatedAt: new Date().toISOString(),
    };
  }

  removeStageArtifacts(dir) {
    let removed = 0;
    for (const entry of safeReaddir(dir)) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.commit-') || entry.name.startsWith('.staging-')) {
        fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
        removed += 1;
      }
    }
    return removed;
  }

  // Failure-time rollback. Only called once the previous pair was moved aside:
  // a valid previous pair is authoritative, otherwise the unacknowledged replacement
  // is removed so a first write can never look like a durable snapshot.
  restoreConversation(dir, { hadPrevious } = {}) {
    const id = path.basename(dir);
    const rawTarget = path.join(dir, 'raw.json');
    const metaTarget = path.join(dir, 'meta.json');
    const rawPrevious = path.join(dir, 'raw.previous.json');
    const metaPrevious = path.join(dir, 'meta.previous.json');
    const previousExists = fs.existsSync(rawPrevious) || fs.existsSync(metaPrevious);
    const previous = previousExists ? this.inspectConversationPair(rawPrevious, metaPrevious, id) : null;
    const had = hadPrevious ?? previousExists;
    this.removeStageArtifacts(dir);
    let restored = false;
    if (previous?.rawOk) {
      fs.rmSync(rawTarget, { force: true });
      fs.renameSync(rawPrevious, rawTarget);
      fs.rmSync(metaTarget, { force: true });
      if (previous.metaOk && previous.meta?.snapshot?.sha256 === previous.rawSha256 && previous.meta?.snapshot?.bytes === previous.rawBytes) {
        fs.renameSync(metaPrevious, metaTarget);
      } else fs.rmSync(metaPrevious, { force: true });
      restored = true;
    } else if (had) {
      fs.rmSync(rawTarget, { force: true });
      fs.rmSync(metaTarget, { force: true });
    }
    fs.rmSync(rawPrevious, { force: true });
    fs.rmSync(metaPrevious, { force: true });
    return restored;
  }

  // Crash recovery: keep a valid current pair, otherwise fall back to a valid
  // previous pair, otherwise derive/flag metadata without inventing freshness.
  recoverConversation(dir) {
    const id = path.basename(dir);
    if (!SAFE.test(id)) return { recovered: false, valid: false, ignored: 'unsafe-id' };
    const rawTarget = path.join(dir, 'raw.json');
    const metaTarget = path.join(dir, 'meta.json');
    const rawPrevious = path.join(dir, 'raw.previous.json');
    const metaPrevious = path.join(dir, 'meta.previous.json');
    this.removeStageArtifacts(dir);
    const rawExists = fs.existsSync(rawTarget);
    const metaExists = fs.existsSync(metaTarget);
    const current = this.inspectConversationPair(rawTarget, metaTarget, id);
    if (current.pairValid) {
      fs.rmSync(rawPrevious, { force: true });
      fs.rmSync(metaPrevious, { force: true });
      return { recovered: false, valid: true };
    }
    if (fs.existsSync(rawPrevious) || fs.existsSync(metaPrevious)) {
      const previous = this.inspectConversationPair(rawPrevious, metaPrevious, id);
      if (previous.pairValid) {
        fs.rmSync(rawTarget, { force: true });
        fs.rmSync(metaTarget, { force: true });
        fs.renameSync(rawPrevious, rawTarget);
        fs.renameSync(metaPrevious, metaTarget);
        return { recovered: true, valid: true, reason: 'restored-previous' };
      }
      fs.rmSync(rawPrevious, { force: true });
      fs.rmSync(metaPrevious, { force: true });
    }
    if (!rawExists && !metaExists) return { recovered: false, valid: false, ignored: 'empty' };
    if (current.rawOk && current.metaOk && current.meta.snapshot?.sha256 === current.rawSha256 && current.meta.snapshot?.bytes === current.rawBytes) {
      const listing = current.meta.listing ?? {};
      if (current.meta.snapshot?.valid !== true || listing.hash !== listingHash(listing)) {
        atomicWriteJson(metaTarget, { ...current.meta, listing: { ...listing, hash: listingHash(listing) }, snapshot: { ...current.meta.snapshot, valid: true }, updatedAt: new Date().toISOString() });
        return { recovered: true, valid: true, reason: 'healed-metadata' };
      }
    }
    // Raw is intact but metadata is missing or unreadable: derive it from the
    // durable bytes, keeping freshness explicitly untrusted.
    if (current.rawOk && !current.metaOk) {
      atomicWriteJson(metaTarget, this.derivedMetaFromRaw(id, current.raw, rawTarget, current.rawBytes, current.rawSha256));
      return { recovered: true, valid: true, reason: 'missing-metadata' };
    }
    const reason = !current.rawOk
      ? (current.issues.includes('raw-missing') ? 'raw-missing' : current.issues.includes('raw-corrupt') ? 'raw-corrupt' : 'raw-invalid')
      : 'raw-hash-mismatch';
    if (current.meta?.snapshot?.valid === false && current.meta?.freshness?.reason === reason) return { recovered: false, valid: false, reason };
    atomicWriteJson(metaTarget, this.invalidMeta(id, current.meta, reason));
    return { recovered: true, valid: false, reason };
  }

  // Cheap pass run by inventory: only pay for full recovery when the pair is
  // missing, has stale transaction artifacts, or no longer matches its byte size.
  refreshScope(scope) {
    let changed = false;
    const convRoot = resolveWithin(scope.dir, 'conversations');
    for (const entry of safeReaddir(convRoot)) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE.test(entry.name)) continue;
      const dir = path.join(convRoot, entry.name);
      const rawFile = path.join(dir, 'raw.json');
      const metaFile = path.join(dir, 'meta.json');
      let needs = !fs.existsSync(rawFile) || !fs.existsSync(metaFile)
        || fs.existsSync(path.join(dir, 'raw.previous.json')) || fs.existsSync(path.join(dir, 'meta.previous.json'));
      if (!needs) {
        try {
          const meta = readJson(metaFile);
          needs = !meta || meta.snapshot?.valid !== true || meta.snapshot?.bytes !== fs.statSync(rawFile).size;
        } catch { needs = true; }
      }
      if (!needs) continue;
      if (this.recoverConversation(dir).recovered) changed = true;
    }
    return changed;
  }

  commitConversation({ email, workspaceId, id, summary = {}, sha256, bytes, buffer } = {}) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    if (!Buffer.isBuffer(buffer)) throw new Error('Invalid conversation buffer');
    const digest = createHash('sha256').update(buffer).digest('hex');
    if (typeof sha256 !== 'string' || digest !== sha256.trim().toLowerCase()) throw new Error('Conversation hash mismatch');
    if (!Number.isInteger(bytes) || bytes !== buffer.length) throw new Error('Conversation size mismatch');
    const conversation = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
    if ((conversation.conversation_id ?? conversation.id) !== id || !conversation.mapping || typeof conversation.mapping !== 'object') throw new Error('Invalid conversation payload');

    const summaryValue = summary && typeof summary === 'object' ? summary : {};
    const listing = {
      updateTime: summaryValue.updateTime ?? summaryValue.update_time ?? conversation.update_time ?? null,
      title: summaryValue.title ?? conversation.title ?? null,
      archived: summaryValue.archived === true,
      projectId: summaryValue.projectId ?? summaryValue.project_id ?? null,
      projectName: summaryValue.projectName ?? summaryValue.project_name ?? null,
      seenAt: new Date().toISOString(),
    };
    listing.hash = listingHash(listing);

    const createTime = conversation.create_time ?? null;
    const updateTime = conversation.update_time ?? listing.updateTime ?? null;
    const fetchedAt = new Date().toISOString();
    const meta = {
      schemaVersion: SCHEMA_VERSION,
      id,
      title: listing.title,
      createTime,
      updateTime,
      listing,
      snapshot: { sha256: digest, bytes: buffer.length, fetchedAt, valid: true },
      freshness: { trusted: false, reason: 'pending-index-reconciliation' },
      cloudMissing: null,
      markdown: null,
      updatedAt: fetchedAt,
    };

    // Read shared state before staging: a catalog rebuild must never run after
    // the swap and delete the previous-version backup mid-transaction.
    const files = this.readFiles(scope);
    const catalog = this.readCatalog(scope);

    const conversationDir = resolveWithin(scope.dir, 'conversations', id);
    fs.mkdirSync(conversationDir, { recursive: true });
    const rawTarget = resolveWithin(conversationDir, 'raw.json');
    const metaTarget = resolveWithin(conversationDir, 'meta.json');
    const rawPrevious = resolveWithin(conversationDir, 'raw.previous.json');
    const metaPrevious = resolveWithin(conversationDir, 'meta.previous.json');
    const stageDir = resolveWithin(conversationDir, `.commit-${process.pid}-${randomBytes(6).toString('hex')}`);
    const stageRaw = resolveWithin(stageDir, 'raw.json');
    const stageMeta = resolveWithin(stageDir, 'meta.json');
    const hadPrevious = fs.existsSync(rawTarget) || fs.existsSync(metaTarget);
    let backupStarted = false;
    fs.mkdirSync(stageDir);
    try {
      this.fault('beforeStageRaw', { kind: 'conversation', id, file: stageRaw, phase: 'stage-raw' });
      atomicWrite(stageRaw, buffer);
      this.fault('afterStageRaw', { kind: 'conversation', id, file: stageRaw, phase: 'stage-raw' });
      atomicWriteJson(stageMeta, meta);
      fsyncDir(stageDir);
      const staged = this.inspectConversationPair(stageRaw, stageMeta, id);
      if (!staged.pairValid) throw new Error(`Staged conversation validation failed: ${staged.issues.join(', ')}`);

      fs.rmSync(rawPrevious, { force: true });
      fs.rmSync(metaPrevious, { force: true });
      backupStarted = true;
      if (fs.existsSync(rawTarget)) fs.renameSync(rawTarget, rawPrevious);
      if (fs.existsSync(metaTarget)) fs.renameSync(metaTarget, metaPrevious);
      fsyncDir(conversationDir);

      this.fault('beforeSwapRaw', { kind: 'conversation', id, file: rawTarget, phase: 'swap-raw' });
      fs.renameSync(stageRaw, rawTarget);
      this.fault('afterSwapRaw', { kind: 'conversation', id, file: rawTarget, phase: 'swap-raw' });

      this.fault('beforeSwapMeta', { kind: 'conversation', id, file: metaTarget, phase: 'swap-meta' });
      fs.renameSync(stageMeta, metaTarget);
      this.fault('afterSwapMeta', { kind: 'conversation', id, file: metaTarget, phase: 'swap-meta' });
      fsyncDir(conversationDir);

      const item = this.inventoryItem(meta, scope.dir, files);
      catalog.conversations[id] = item;
      this.fault('beforeCatalogWrite', { kind: 'conversation', id, file: resolveWithin(scope.dir, 'catalog.json'), phase: 'catalog' });
      atomicWriteJson(resolveWithin(scope.dir, 'catalog.json'), catalog);

      fs.rmSync(rawPrevious, { force: true });
      fs.rmSync(metaPrevious, { force: true });
      fs.rmSync(stageDir, { recursive: true, force: true });
      return item;
    } catch (error) {
      if (backupStarted) { try { this.restoreConversation(conversationDir, { hadPrevious }); } catch { /* best effort */ } }
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.rmSync(rawPrevious, { force: true });
      fs.rmSync(metaPrevious, { force: true });
      throw error;
    }
  }

  commitFile({ email, workspaceId, id, buffer, meta = {} } = {}) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    if (!Buffer.isBuffer(buffer)) throw new Error('Invalid file buffer');
    const metaValue = meta && typeof meta === 'object' ? meta : {};
    const ext = fileExtension(metaValue);
    const relative = `files/${id}${ext}`;
    const target = resolveWithin(scope.dir, 'files', `${id}${ext}`);
    const digest = createHash('sha256').update(buffer).digest('hex');
    const expectedSha = typeof metaValue.sha256 === 'string' ? metaValue.sha256.trim().toLowerCase() : null;
    const expectedBytes = Number.isInteger(metaValue.bytes) ? metaValue.bytes : null;
    if (expectedSha && expectedSha !== digest) throw new Error('File hash mismatch');
    if (expectedBytes !== null && expectedBytes !== buffer.length) throw new Error('File size mismatch');
    let previous = null;
    if (fs.existsSync(target)) previous = fs.readFileSync(target);
    const restorePrevious = () => {
      try {
        if (previous !== null) atomicWrite(target, previous);
        else fs.rmSync(target, { force: true });
      } catch { /* best effort: never lose the old bytes by accident */ }
    };
    try {
      this.fault('beforeRename', { kind: 'file', id, file: target, phase: 'write' });
      atomicWrite(target, buffer);
      const written = fs.readFileSync(target);
      if (written.length !== buffer.length || createHash('sha256').update(written).digest('hex') !== digest) throw new Error('File verification failed after write');
    } catch (error) {
      restorePrevious();
      throw error;
    }
    const now = new Date().toISOString();
    const filesFile = resolveWithin(scope.dir, 'files.json');
    let state = { schemaVersion: SCHEMA_VERSION, files: {} };
    if (fs.existsSync(filesFile)) {
      try {
        const existing = readJson(filesFile);
        if (existing && existing.schemaVersion === SCHEMA_VERSION && existing.files && typeof existing.files === 'object') state = existing;
      } catch { /* corrupt: rebuild unknown entries from what this write knows */ }
    }
    const entry = {
      path: relative,
      bytes: buffer.length,
      sha256: digest,
      contentType: metaValue.contentType ?? 'application/octet-stream',
      fileName: metaValue.fileName ?? path.basename(relative),
      state: 'valid',
      fetchedAt: now,
      verifiedAt: now,
    };
    try {
      this.fault('beforeFilesWrite', { kind: 'file', id, file: filesFile, phase: 'files' });
      atomicWriteJson(filesFile, { ...state, files: { ...state.files, [id]: entry } });
    } catch (error) {
      restorePrevious();
      throw error;
    }
    return entry;
  }

  inventory({ email, workspaceId, offset = 0, limit = 200 } = {}) {
    if (!Number.isInteger(offset) || offset < 0) throw new Error('Invalid inventory offset');
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid inventory limit');
    const scope = this.scope(email, workspaceId);
    let stale = this.refreshScope(scope);
    if (!this.filesStateValid(scope)) stale = true;
    const catalog = stale ? this.rebuildCatalog(scope) : this.readCatalog(scope);
    const items = Object.values(catalog.conversations).sort((a, b) => {
      const av = typeof a.update_time === 'number' ? a.update_time : -Infinity;
      const bv = typeof b.update_time === 'number' ? b.update_time : -Infinity;
      if (av !== bv) return bv - av;
      return String(a.id).localeCompare(String(b.id));
    });
    const page = items.slice(offset, offset + limit);
    const nextOffset = offset + page.length < items.length ? offset + page.length : null;
    return { items: page, nextOffset };
  }

  conversationCount(email, workspaceId) {
    const scope = this.scope(email, workspaceId);
    return Object.keys(this.readCatalog(scope).conversations).length;
  }

  readConversation(email, workspaceId, id) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    const file = resolveWithin(scope.dir, 'conversations', id, 'raw.json');
    if (!fs.existsSync(file)) throw new Error('Conversation not found');
    return readJson(file);
  }

  // Read-only integrity scan. Never rewrites raw, meta, catalog or files.json.
  verify({ email, workspaceId } = {}) {
    const scope = this.scope(email, workspaceId);
    const conversations = [];
    const convRoot = resolveWithin(scope.dir, 'conversations');
    for (const entry of safeReaddir(convRoot)) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE.test(entry.name)) continue;
      const dir = path.join(convRoot, entry.name);
      const rawFile = path.join(dir, 'raw.json');
      const metaFile = path.join(dir, 'meta.json');
      if (!fs.existsSync(rawFile) && !fs.existsSync(metaFile)) continue;
      const pair = this.inspectConversationPair(rawFile, metaFile, entry.name);
      conversations.push({
        id: entry.name,
        snapshotValid: pair.pairValid,
        issues: pair.issues,
        rawBytes: pair.rawBytes,
        rawSha256: pair.rawSha256,
        freshnessTrusted: pair.meta?.freshness?.trusted === true,
      });
    }
    const files = [];
    const filesFile = resolveWithin(scope.dir, 'files.json');
    let state = { schemaVersion: SCHEMA_VERSION, files: {} };
    let filesJsonValid = false;
    if (fs.existsSync(filesFile)) {
      try {
        const value = readJson(filesFile);
        if (value && value.schemaVersion === SCHEMA_VERSION && value.files && typeof value.files === 'object') { state = value; filesJsonValid = true; }
      } catch { /* corrupt state is reported through the disk entries below */ }
    }
    const seen = new Set();
    for (const [id, entry] of Object.entries(state.files)) {
      seen.add(id);
      const issues = [];
      let file = null;
      try { file = typeof entry?.path === 'string' ? resolveWithin(scope.dir, entry.path) : null; } catch { file = null; }
      const exists = !!file && fs.existsSync(file);
      if (!exists) issues.push('file-missing');
      else {
        try {
          const data = fs.readFileSync(file);
          if (entry.bytes !== data.length) issues.push('file-size-mismatch');
          if (entry.sha256 !== createHash('sha256').update(data).digest('hex')) issues.push('file-hash-mismatch');
        } catch { issues.push('file-missing'); }
      }
      if (entry?.state !== 'valid') issues.push('file-unverified');
      files.push({ id, state: entry?.state ?? 'missing', path: entry?.path ?? null, issues });
    }
    if (!filesJsonValid) {
      const filesDir = resolveWithin(scope.dir, 'files');
      for (const entry of safeReaddir(filesDir)) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const dot = entry.name.indexOf('.');
        const id = dot > 0 ? entry.name.slice(0, dot) : entry.name;
        if (!SAFE.test(id) || seen.has(id)) continue;
        seen.add(id);
        files.push({ id, state: 'unverified', path: `files/${entry.name}`, issues: ['file-unverified'] });
      }
    }
    return { conversations, files, filesJsonValid };
  }

  // Removes only transfer/atomic-write leftovers. Committed raw/meta/files and
  // quarantine originals are never candidates.
  cleanupScopeArtifacts(scopeDir) {
    let removed = 0;
    const rm = (file) => { try { fs.rmSync(file, { recursive: true, force: true }); removed += 1; } catch { /* leave for the next attempt */ } };
    const stageLike = (name) => name.startsWith('.commit-') || name.startsWith('.staging-');
    const atomicTemp = (name) => /\.\d+\.[0-9a-f]+\.tmp$/.test(name) || /\.\d+\.tmp$/.test(name);
    const convRoot = path.join(scopeDir, 'conversations');
    for (const entry of safeReaddir(convRoot)) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(convRoot, entry.name);
      for (const file of safeReaddir(dir)) {
        const full = path.join(dir, file.name);
        if (file.isDirectory()) { if (stageLike(file.name)) rm(full); }
        else if (file.name.endsWith('.part') || atomicTemp(file.name)) rm(full);
      }
    }
    const filesDir = path.join(scopeDir, 'files');
    for (const entry of safeReaddir(filesDir)) {
      const full = path.join(filesDir, entry.name);
      if (entry.isDirectory()) { if (stageLike(entry.name)) rm(full); }
      else if (atomicTemp(entry.name)) rm(full);
      else if (entry.name.startsWith('.') && (entry.name.endsWith('.part') || entry.name.endsWith('.tmp'))) rm(full);
    }
    for (const dir of [scopeDir, path.join(scopeDir, 'markdown'), path.join(scopeDir, 'auxiliary')]) {
      for (const entry of safeReaddir(dir)) {
        if (entry.isDirectory()) { if (stageLike(entry.name)) rm(path.join(dir, entry.name)); }
        else if (atomicTemp(entry.name)) rm(path.join(dir, entry.name));
      }
    }
    return removed;
  }

  cleanupTransfers(email, workspaceId) {
    const scope = this.scope(email, workspaceId);
    return this.cleanupScopeArtifacts(scope.dir);
  }

  // Called at repo-begin while the caller holds the exclusive lock. Leftovers
  // are removed and every conversation pair is reconciled with its bytes.
  recoverAll() {
    let removed = 0;
    let recovered = 0;
    const accountsDir = resolveWithin(this.dir, 'accounts');
    for (const account of safeReaddir(accountsDir)) {
      if (!account.isDirectory() || account.name.startsWith('.')) continue;
      const workspacesDir = path.join(accountsDir, account.name, 'workspaces');
      for (const workspace of safeReaddir(workspacesDir)) {
        if (!workspace.isDirectory() || workspace.name.startsWith('.')) continue;
        const scopeDir = path.join(workspacesDir, workspace.name);
        removed += this.cleanupScopeArtifacts(scopeDir);
        const convRoot = path.join(scopeDir, 'conversations');
        for (const entry of safeReaddir(convRoot)) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE.test(entry.name)) continue;
          if (this.recoverConversation(path.join(convRoot, entry.name)).recovered) recovered += 1;
        }
      }
    }
    return { removed, recovered };
  }

  writeReport(runId, report) {
    segment(runId);
    const file = resolveWithin(this.dir, 'reports', `${runId}.json`);
    atomicWriteJson(file, report);
    return file;
  }
}
