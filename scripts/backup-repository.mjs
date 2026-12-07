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
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, 'repository');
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
    const empty = { valid: 0, missing: 0, failed: 0 };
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

  rebuildCatalog(scope) {
    const files = this.readFiles(scope);
    const conversations = {};
    const convRoot = resolveWithin(scope.dir, 'conversations');
    if (fs.existsSync(convRoot)) {
      for (const entry of fs.readdirSync(convRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SAFE.test(entry.name)) continue;
        const metaFile = resolveWithin(convRoot, entry.name, 'meta.json');
        if (!fs.existsSync(metaFile)) continue;
        try {
          const meta = readJson(metaFile);
          const item = this.inventoryItem(meta, scope.dir, files);
          if (item) conversations[item.id] = item;
        } catch { /* unreadable/invalid metadata is ignored, never invented */ }
      }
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
      if (!value || value.schemaVersion !== SCHEMA_VERSION || !value.conversations || typeof value.conversations !== 'object') throw new Error('Invalid catalog');
      return value;
    } catch {
      return this.rebuildCatalog(scope);
    }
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
    const conversationDir = resolveWithin(scope.dir, 'conversations', id);
    fs.mkdirSync(conversationDir, { recursive: true });
    atomicWrite(resolveWithin(conversationDir, 'raw.json'), buffer);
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
    atomicWriteJson(resolveWithin(conversationDir, 'meta.json'), meta);

    const files = this.readFiles(scope);
    const item = this.inventoryItem(meta, scope.dir, files);
    const catalog = this.readCatalog(scope);
    catalog.conversations[id] = item;
    atomicWriteJson(resolveWithin(scope.dir, 'catalog.json'), catalog);
    return item;
  }

  commitFile({ email, workspaceId, id, buffer, meta = {} } = {}) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    if (!Buffer.isBuffer(buffer)) throw new Error('Invalid file buffer');
    const ext = fileExtension(meta ?? {});
    const relative = `files/${id}${ext}`;
    const target = resolveWithin(scope.dir, 'files', `${id}${ext}`);
    const digest = createHash('sha256').update(buffer).digest('hex');
    atomicWrite(target, buffer);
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
      contentType: meta?.contentType ?? 'application/octet-stream',
      fileName: meta?.fileName ?? path.basename(relative),
      state: 'valid',
      fetchedAt: now,
      verifiedAt: now,
    };
    state.files[id] = entry;
    atomicWriteJson(filesFile, state);
    return entry;
  }

  inventory({ email, workspaceId, offset = 0, limit = 200 } = {}) {
    if (!Number.isInteger(offset) || offset < 0) throw new Error('Invalid inventory offset');
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid inventory limit');
    const scope = this.scope(email, workspaceId);
    const catalog = this.readCatalog(scope);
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

  writeReport(runId, report) {
    segment(runId);
    const file = resolveWithin(this.dir, 'reports', `${runId}.json`);
    atomicWriteJson(file, report);
    return file;
  }
}
