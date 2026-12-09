import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { unzipSync, zipSync } from 'fflate';
import {
  extractFileReferences,
  memoriesToMarkdown,
  customInstructionsToMarkdown,
  normalizeConversationSummary,
  conversationToMarkdown,
  markdownExportPath,
  buildExportIndexMarkdown,
  toOpenAIExportFormat,
} from '../packages/core/dist/index.js';
import { fileExtension, safeJoin as resolveWithin, segment } from './backup-shared.mjs';

export const SCHEMA_VERSION = 1;
const SAFE = /^[a-zA-Z0-9_-]{1,180}$/;
const TEMP_SUFFIX = '.tmp';
const IMPORT_SCHEMA_VERSION = 1;
const ZIP_LIMITS = { entryBytes: 50 * 1024 * 1024, totalBytes: 500 * 1024 * 1024, entries: 10000 };

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
export const accountKey = (email) => createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 24);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// Streaming file hash: large attachments are never held in memory just to
// decide whether a replaced payload needs quarantining.
function fileSha256(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
const sanitizeFailure = (value) => String(value ?? 'attachment transfer failed').replace(/https?:\/\/[^\s"']+/gi, '[url]').slice(0, 300);
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ZIP entry names must stay inside the extraction scope. Absolute paths, drive
// letters, backslashes (Windows traversal) and `..` segments are rejected before
// any bytes are decompressed.
function zipEntryNameSafe(name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  if (name.includes('\\')) return false;
  const parts = name.split('/');
  const last = parts.pop();
  if (last === '') return parts.length > 0 && parts.every(part => part !== '' && part !== '.' && part !== '..');
  return [last, ...parts].every(part => part !== '' && part !== '.' && part !== '..');
}

// Fingerprint of the files an import actually consumes. Markdown, reports and
// other derived run artifacts are deliberately excluded: they are large and do
// not carry snapshot identity. Directory mtime is never used as a timestamp.
function fingerprintPathIncluded(relative) {
  const parts = relative.split('/');
  if (parts.length === 1) return ['manifest.json', 'conversation-index.json', 'verification.json', 'export-stats.json'].includes(parts[0]);
  if (parts.length >= 3 && parts[1] === 'raw') return relative.endsWith('.json');
  if (parts.length >= 3 && parts[1] === 'files') return true;
  return false;
}
function fingerprintTree(baseDir) {
  const hash = createHash('sha256');
  const walk = (relative) => {
    const dir = relative ? path.join(baseDir, ...relative.split('/')) : baseDir;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      // Never follow symlinks out of the source tree.
      if (entry.isSymbolicLink()) continue;
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(childRelative); continue; }
      if (!entry.isFile() || !fingerprintPathIncluded(childRelative)) continue;
      const data = fs.readFileSync(path.join(baseDir, ...childRelative.split('/')));
      hash.update(`${childRelative}\0${data.length}\0`);
      hash.update(data);
    }
  };
  walk('');
  return hash.digest('hex');
}

// Entry name of an attachment inside an export ZIP: `<fileId><ext>`. The
// durable path is authoritative while it still names this exact file id;
// otherwise the recorded fileName/contentType supplies a safe extension.
function attachmentExportName(fileId, entry) {
  const base = typeof entry?.path === 'string' ? path.posix.basename(entry.path.replace(/\\/g, '/')) : '';
  if (new RegExp(`^${escapeRegExp(fileId)}(\\.[a-zA-Z0-9]{1,16})?$`).test(base)) return base;
  return `${fileId}${fileExtension({ fileName: entry?.fileName, contentType: entry?.contentType })}`;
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

// A reconcile that sees the same listing, freshness and cloud state must not
// rewrite meta/catalog just to refresh seenAt/updatedAt or to add listing
// fields that do not affect reuse. Those fields describe when the scan
// happened, not a durable change to the snapshot.
function reconcileMetaFingerprint(meta) {
  const listing = meta?.listing && typeof meta.listing === 'object' ? meta.listing : {};
  return {
    listing: {
      updateTime: listing.updateTime ?? null,
      title: listing.title ?? null,
      archived: listing.archived === true,
      projectId: listing.projectId ?? null,
      projectName: listing.projectName ?? null,
      hash: typeof listing.hash === 'string' ? listing.hash : null,
    },
    freshness: {
      trusted: meta?.freshness?.trusted === true,
      reason: typeof meta?.freshness?.reason === 'string' ? meta.freshness.reason : null,
    },
    cloudMissing: meta?.cloudMissing && typeof meta.cloudMissing === 'object',
    snapshot: {
      valid: meta?.snapshot?.valid === true,
      sha256: typeof meta?.snapshot?.sha256 === 'string' ? meta.snapshot.sha256 : null,
      bytes: Number.isInteger(meta?.snapshot?.bytes) ? meta.snapshot.bytes : null,
    },
    markdownPath: typeof meta?.markdown?.path === 'string' ? meta.markdown.path : null,
  };
}
function reconcileMetaChanged(previous, next) {
  return !isDeepStrictEqual(reconcileMetaFingerprint(previous), reconcileMetaFingerprint(next));
}

export function listingHash(listing) {
  return createHash('sha256').update(JSON.stringify([
    listing.updateTime ?? null,
    listing.title ?? null,
    listing.archived === true,
    listing.projectId ?? null,
    listing.projectName ?? null,
  ])).digest('hex');
}

// Deterministic JSON: object keys sorted recursively, array order preserved.
// Used for auxiliary hashes so key order from the API never causes a rewrite.
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol') ? 'null' : stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter(key => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol')
    .sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function canonicalHash(value) {
  return sha256(Buffer.from(stableStringify(value), 'utf8'));
}

const AUXILIARY_FILES = {
  memory: { json: 'memory.json', markdown: 'memory.md' },
  customInstructions: { json: 'custom-instructions.json', markdown: 'custom-instructions.md' },
};
const AUXILIARY_STATUSES = new Set(['updated', 'unchanged', 'unsupported', 'failed']);
const AUXILIARY_ERROR_LIMIT = 400;

// Auxiliary errors are logged and persisted: strip credentials, signed URLs and
// authorization values before they can reach state.json, reports or logs.
function sanitizeAuxiliaryError(value) {
  let text = typeof value === 'string'
    ? value
    : (value && typeof value === 'object' && typeof value.message === 'string' ? value.message : String(value ?? ''));
  text = text.replace(/\b(?:https?|wss?):\/\/\S+/gi, '[url]');
  text = text.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, '[redacted]');
  text = text.replace(/\b(?:sk|tok|pk|key|secret)[-_][A-Za-z0-9_-]{6,}\b/gi, '[redacted]');
  text = text.replace(/\b([A-Za-z_]*(?:token|key|secret|signature|sig|auth|password|session)[A-Za-z_]*)=([^\s&,;]+)/gi, '$1=[redacted]');
  text = text.replace(/\b\S*(?:token|secret|password|api[_-]?key)\S*/gi, '[redacted]');
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, AUXILIARY_ERROR_LIMIT);
}

function emptyAuxiliaryState() {
  const state = { schemaVersion: 1 };
  for (const kind of Object.keys(AUXILIARY_FILES)) state[kind] = { status: 'not-run', hash: null, bytes: null, at: null };
  return state;
}

function readAuxiliaryState(file) {
  const state = emptyAuxiliaryState();
  if (!fs.existsSync(file)) return state;
  try {
    const stored = readJson(file);
    if (!stored || typeof stored !== 'object') return state;
    for (const kind of Object.keys(AUXILIARY_FILES)) {
      const entry = stored[kind];
      if (!entry || typeof entry !== 'object') continue;
      state[kind] = {
        status: typeof entry.status === 'string' ? entry.status : 'not-run',
        hash: typeof entry.hash === 'string' ? entry.hash : null,
        bytes: Number.isInteger(entry.bytes) ? entry.bytes : null,
        at: typeof entry.at === 'string' ? entry.at : null,
      };
      if (typeof entry.error === 'string') state[kind].error = entry.error;
    }
    return state;
  } catch {
    // A corrupt state file is rebuilt from the next valid auxiliary write; the
    // content files are never touched by this fallback.
    return state;
  }
}

// Reduce any API/normalized summary (snake_case or camelCase aliases) to the
// five listing fields that participate in freshness comparison.
export function normalizeListing(summary) {
  const value = normalizeConversationSummary(summary ?? {});
  if (!value.id || !SAFE.test(value.id)) throw new Error('Unsafe or missing identifier');
  return {
    id: value.id,
    updateTime: value.update_time,
    createTime: value.create_time,
    title: value.title,
    archived: value.archived,
    projectId: value.projectId,
    projectName: value.projectName,
  };
}

// Same conversation id can appear on the ordinary, archived and project pages.
// Merge into one listing: newest update_time wins for time/title, project and
// archive annotations are filled from whichever page provided them.
export function mergeListing(existing, incoming) {
  const base = existing && typeof existing === 'object' ? existing : {};
  const next = incoming && typeof incoming === 'object' ? incoming : {};
  const baseTime = typeof base.updateTime === 'number' ? base.updateTime : null;
  const nextTime = typeof next.updateTime === 'number' ? next.updateTime : null;
  const newest = nextTime !== null && (baseTime === null || nextTime > baseTime) ? next : baseTime !== null ? base : next;
  return {
    id: next.id ?? base.id ?? null,
    updateTime: newest.updateTime ?? null,
    createTime: base.createTime ?? next.createTime ?? null,
    title: newest.title ?? base.title ?? next.title ?? null,
    archived: base.archived === true || next.archived === true,
    projectId: next.projectId ?? base.projectId ?? null,
    projectName: next.projectName ?? base.projectName ?? null,
  };
}

export function mergeIndexItems(items = []) {
  const merged = new Map();
  let duplicates = 0;
  for (const item of items) {
    const listing = normalizeListing(item);
    const existing = merged.get(listing.id);
    if (existing) {
      duplicates += 1;
      merged.set(listing.id, mergeListing(existing, listing));
    } else merged.set(listing.id, listing);
  }
  return { items: [...merged.values()], duplicates };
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
    fs.mkdirSync(resolveWithin(this.dir, 'imports'), { recursive: true });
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

  // Effective integrity state of one files.json entry. A `valid` entry is only
  // valid while the bytes on disk still match the recorded size/hash: presence
  // alone is not proof, and a same-size corruption must not stay reusable.
  // Every call re-hashes the bytes; size/mtime cannot prove unchanged content.
  fileState(scopeDir, entry) {
    if (!entry || typeof entry !== 'object') return 'missing';
    if (entry.state === 'failed') return 'failed';
    // A permanently unavailable attachment (404/410 from the cloud) is a
    // durable fact, not a transient failure: retrying it would never succeed.
    if (entry.state === 'unavailable') return 'unavailable';
    if (entry.state === 'unverified') return 'unverified';
    if (entry.state === 'corrupt') return 'corrupt';
    if (entry.state !== 'valid') return 'missing';
    if (typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !Number.isInteger(entry.bytes)) return 'corrupt';
    let file;
    try { file = resolveWithin(scopeDir, entry.path); } catch { return 'corrupt'; }
    let stat;
    try { stat = fs.statSync(file); } catch { return 'missing'; }
    if (!stat.isFile()) return 'missing';
    if (stat.size !== entry.bytes) return 'corrupt';
    // Hash every time: size and mtime can be preserved while the bytes change,
    // and `valid` must always mean the recorded hash still matches the disk.
    let data;
    try { data = fs.readFileSync(file); } catch { return 'missing'; }
    return data.length === entry.bytes && sha256(data) === entry.sha256 ? 'valid' : 'corrupt';
  }

  attachmentsFor(scopeDir, id, files) {
    const empty = { valid: 0, missing: 0, failed: 0, unverified: 0, corrupt: 0, unavailable: 0 };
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
      const state = this.fileState(scopeDir, files[fileId]);
      if (state === 'valid' || state === 'missing' || state === 'failed' || state === 'unverified' || state === 'corrupt' || state === 'unavailable') counts[state] += 1;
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

  readMetaInScope(scope, id) {
    segment(id);
    const file = resolveWithin(scope.dir, 'conversations', id, 'meta.json');
    if (!fs.existsSync(file)) return null;
    try {
      const value = readJson(file);
      return value && value.schemaVersion === SCHEMA_VERSION && value.id === id ? value : null;
    } catch { return null; }
  }

  readMeta(email, workspaceId, id) {
    segment(id);
    let scope;
    try { scope = this.scope(email, workspaceId); } catch { return null; }
    return this.readMetaInScope(scope, id);
  }

  /* ---------- incremental index reconciliation and planning ---------- */

  // Compare a complete cloud listing with the durable snapshots in one scope.
  // Only a complete listing may touch cloudMissing or grant freshness; an
  // incomplete scan leaves every previous flag and trust decision untouched.
  reconcileIndex({ email, workspaceId, items = [], runId, complete = false } = {}) {
    const scope = this.scope(email, workspaceId);
    const { items: listings, duplicates } = mergeIndexItems(items);
    const scanned = listings.length;
    if (complete !== true) return { scanned, duplicates, cloudMissing: 0, complete: false };
    const incoming = new Map(listings.map(item => [item.id, item]));
    const conversationsDir = resolveWithin(scope.dir, 'conversations');
    const files = this.readFiles(scope);
    const catalog = this.readCatalog(scope);
    const now = new Date().toISOString();
    let cloudMissing = 0;
    let catalogChanged = false;
    for (const entry of safeReaddir(conversationsDir)) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE.test(entry.name)) continue;
      const id = entry.name;
      const meta = this.readMetaInScope(scope, id);
      if (!meta) continue;
      const listing = incoming.get(id);
      let next;
      if (!listing) {
        cloudMissing += 1;
        next = {
          ...meta,
          cloudMissing: { at: now, runId: typeof runId === 'string' ? runId : null },
          freshness: { trusted: false, reason: 'cloud-missing' },
          updatedAt: now,
        };
      } else {
        const hash = listingHash(listing);
        const previous = meta.listing && typeof meta.listing === 'object' ? meta.listing : {};
        const previousHash = typeof previous.hash === 'string' ? previous.hash : listingHash(previous);
        const matched = previousHash === hash && (previous.updateTime ?? null) === listing.updateTime;
        const priorReason = typeof meta.freshness?.reason === 'string' && meta.freshness.reason.trim() ? meta.freshness.reason : 'unverified';
        let freshness;
        if (meta.snapshot?.valid !== true) freshness = { trusted: false, reason: 'local-snapshot-missing' };
        else if (matched && meta.freshness?.trusted === true) freshness = { trusted: true, reason: 'index-verified' };
        // Trust is maintained, never invented: a snapshot whose listing could not
        // be verified before stays untrusted until a detail refresh commits it.
        else if (matched) freshness = { trusted: false, reason: priorReason === 'cloud-missing' ? 'unverified' : priorReason };
        else freshness = { trusted: false, reason: 'listing-changed' };
        next = {
          ...meta,
          listing: { ...listing, hash, seenAt: now },
          freshness,
          cloudMissing: null,
          updatedAt: now,
        };
      }
      const changed = reconcileMetaChanged(meta, next);
      if (changed) atomicWriteJson(resolveWithin(conversationsDir, id, 'meta.json'), next);
      const item = this.inventoryItem(changed ? next : meta, scope.dir, files);
      if (item) {
        if (!isDeepStrictEqual(catalog.conversations[id], item)) {
          catalog.conversations[id] = item;
          catalogChanged = true;
        }
      } else if (id in catalog.conversations) {
        delete catalog.conversations[id];
        catalogChanged = true;
      }
    }
    if (catalogChanged) atomicWriteJson(resolveWithin(scope.dir, 'catalog.json'), catalog);
    return { scanned, duplicates, cloudMissing, complete: true };
  }

  // Attachments referenced by a stored raw snapshot, classified against
  // files.json. Read-only: no network and no reuse decision here.
  attachmentStates(scope, id, files) {
    const fileIds = { valid: [], missing: [], failed: [], corrupt: [], unverified: [], unavailable: [] };
    let raw;
    try { raw = readJson(resolveWithin(scope.dir, 'conversations', id, 'raw.json')); }
    catch { return { refs: [], fileIds }; }
    let refs = [];
    try { refs = extractFileReferences(raw) ?? []; } catch { refs = []; }
    const seen = new Set();
    for (const ref of refs) {
      const fileId = ref?.fileId;
      if (typeof fileId !== 'string' || !fileId || seen.has(fileId)) continue;
      seen.add(fileId);
      const category = this.fileState(scope.dir, files[fileId]);
      fileIds[category].push(fileId);
    }
    return { refs, fileIds };
  }

  attachmentSummary(email, workspaceId, id) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    return this.attachmentStates(scope, id, this.readFiles(scope));
  }

  planReason(scope, files, listing, { forceAll, forceIds }) {
    const id = listing.id;
    const conversationDir = resolveWithin(scope.dir, 'conversations', id);
    const meta = this.readMetaInScope(scope, id);
    if (!meta) return { reason: fs.existsSync(conversationDir) ? 'local-snapshot-missing' : 'new' };
    if (forceAll || forceIds.has(id)) return { reason: 'force' };
    // Metadata rebuilt from raw bytes (missing/corrupt meta) has no listing to
    // compare against, so it is treated as a missing local snapshot.
    if (meta.freshness?.reason === 'missing-metadata') return { reason: 'local-snapshot-missing' };
    const snapshot = meta.snapshot ?? {};
    const rawFile = resolveWithin(conversationDir, 'raw.json');
    const metaFile = resolveWithin(conversationDir, 'meta.json');
    // Hash the bytes, not only the size: same-size corruption must be repaired
    // from cloud rather than silently planned as unchanged.
    let pairValid = false;
    let pair = null;
    if (snapshot.valid === true && fs.existsSync(rawFile)) {
      try { pair = this.inspectConversationPair(rawFile, metaFile, id); pairValid = pair.pairValid; }
      catch { pair = null; pairValid = false; }
    }
    if (snapshot.valid !== true || !pairValid) return { reason: 'local-snapshot-missing' };
    const storedUpdate = typeof meta.updateTime === 'number' ? meta.updateTime : null;
    const incomingUpdate = typeof listing.updateTime === 'number' ? listing.updateTime : null;
    // Project conversation listings carry no timestamp; their raw detail still
    // has an authoritative update_time. A missing listing time is therefore not
    // uncertainty when title/project/hash agree.
    if (storedUpdate === null || (incomingUpdate !== null && incomingUpdate < storedUpdate)) return { reason: 'uncertain' };
    // Older builds wrote `listing-race` whenever any index page was missing,
    // even though the fetched detail matched its own listing, so whole runs were
    // re-downloaded forever. Repair that persisted falsehood once, and only
    // when the durable listing is self-consistent AND both the incoming listing
    // and the raw detail agree with it. Real facts stay untouched: imported
    // snapshots (`legacy-partial`/`legacy-zip`), `cloud-missing` and a real
    // `listing-changed` with its own timestamp are never promoted here.
    let repaired = false;
    const promotable = meta.freshness?.reason === 'listing-race'
      || (meta.freshness?.reason === 'listing-changed' && incomingUpdate === null);
    if (meta.freshness?.trusted !== true && promotable) {
      const stored = meta.listing ?? {};
      const storedHash = typeof stored.hash === 'string' ? stored.hash : null;
      const rawUpdate = typeof pair?.raw?.update_time === 'number' ? pair.raw.update_time : null;
      const rawTitle = typeof pair?.raw?.title === 'string' ? pair.raw.title : null;
      // Project listings have no updateTime; the raw detail is the only clock.
      // Otherwise listing, meta and raw must all agree on the same timestamp.
      const timesAgree = incomingUpdate === null
        ? rawUpdate !== null && (stored.updateTime === null || rawUpdate === stored.updateTime)
        : (meta.updateTime === stored.updateTime && rawUpdate === stored.updateTime);
      // The raw body is the authority for archive/project annotations; without
      // this an archive or project move would be "repaired" into a skip.
      const rawArchived = pair?.raw?.is_archived === true;
      const rawProject = pair?.raw?._projectId ?? pair?.raw?.gizmo_id ?? null;
      const annotationsAgree = (stored.archived !== true || rawArchived === true)
        && (stored.projectId === null || rawProject === null || rawProject === stored.projectId);
      const verified = storedHash !== null
        && storedHash === listingHash(stored)
        && (incomingUpdate === null || storedHash === listingHash(listing))
        && timesAgree
        && annotationsAgree
        && (meta.title ?? null) === (stored.title ?? null)
        && rawTitle === (stored.title ?? null);
      if (verified) {
        const freshness = { trusted: true, reason: 'verified-repaired' };
        // Older commits filled a project listing's missing clock with the raw
        // detail time; normalize it back to the listing's own value so the next
        // identical project page hashes the same.
        const listingValue = { ...stored, updateTime: incomingUpdate, hash: listingHash(listing), seenAt: stored.seenAt ?? new Date().toISOString() };
        atomicWriteJson(metaFile, { ...meta, listing: listingValue, freshness, updatedAt: new Date().toISOString() });
        meta.listing = listingValue;
        meta.freshness = freshness;
        repaired = true;
      }
    }
    if (meta.freshness?.trusted !== true) {
      return { reason: meta.freshness?.reason === 'listing-changed' ? 'changed' : 'uncertain' };
    }
    const hash = listingHash(listing);
    if ((incomingUpdate !== null && incomingUpdate !== storedUpdate) || hash !== (meta.listing?.hash ?? null)) return { reason: 'changed' };
    const states = this.attachmentStates(scope, id, files).fileIds;
    const broken = [...new Set([...states.missing, ...states.failed, ...states.corrupt, ...states.unverified])];
    if (broken.length) return { reason: 'attachment-repair', fileIds: broken, repaired };
    return { reason: null, repaired };
  }

  // Decide what actually needs a detail request. Only actionable items are
  // returned; every index entry is counted in stats.
  planWorkspace({ email, workspaceId, indexItems = [], runId, options = {} } = {}) {
    const scope = this.scope(email, workspaceId);
    const { items: listings, duplicates } = mergeIndexItems(indexItems);
    const files = this.readFiles(scope);
    const forceAll = options.forceAll === true;
    const forceIds = new Set(Array.isArray(options.forceConversationIds) ? options.forceConversationIds : []);
    const stats = { scanned: listings.length, new: 0, changed: 0, uncertain: 0, forced: 0, localSnapshotMissing: 0, attachmentRepair: 0, skipped: 0, duplicates };
    const key = {
      new: 'new',
      changed: 'changed',
      uncertain: 'uncertain',
      force: 'forced',
      'local-snapshot-missing': 'localSnapshotMissing',
      'attachment-repair': 'attachmentRepair',
    };
    const items = [];
    const repaired = [];
    for (const listing of listings) {
      const decision = this.planReason(scope, files, listing, { forceAll, forceIds });
      if (decision.repaired) repaired.push(listing.id);
      if (decision.reason === null) { stats.skipped += 1; continue; }
      stats[key[decision.reason]] += 1;
      const item = { id: listing.id, summary: listing, reason: decision.reason };
      if (decision.fileIds?.length) item.fileIds = decision.fileIds;
      items.push(item);
    }
    const time = (value) => (typeof value === 'number' ? value : -Infinity);
    items.sort((a, b) => time(b.summary.updateTime) - time(a.summary.updateTime) || a.id.localeCompare(b.id));
    // A repaired freshness is a durable state change: keep inventory honest
    // without rewriting the whole catalog on every run.
    if (repaired.length) {
      const catalog = this.readCatalog(scope);
      let changed = false;
      for (const id of repaired) {
        const meta = this.readMetaInScope(scope, id);
        const item = meta ? this.inventoryItem(meta, scope.dir, files) : null;
        if (item) catalog.conversations[id] = item;
        else delete catalog.conversations[id];
        changed = true;
      }
      if (changed) atomicWriteJson(resolveWithin(scope.dir, 'catalog.json'), catalog);
    }
    return { items, indexComplete: options.indexComplete !== false, stats };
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

  commitConversation({ email, workspaceId, id, summary = {}, sha256, bytes, buffer, freshness, importedFrom, listing: listingOverride, fetchedAt: fetchedAtOverride } = {}) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    if (!Buffer.isBuffer(buffer)) throw new Error('Invalid conversation buffer');
    const digest = createHash('sha256').update(buffer).digest('hex');
    if (typeof sha256 !== 'string' || digest !== sha256.trim().toLowerCase()) throw new Error('Conversation hash mismatch');
    if (!Number.isInteger(bytes) || bytes !== buffer.length) throw new Error('Conversation size mismatch');
    const conversation = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
    if ((conversation.conversation_id ?? conversation.id) !== id || !conversation.mapping || typeof conversation.mapping !== 'object') throw new Error('Invalid conversation payload');

    // Monotonic guard: a detail response can be older than the durable
    // snapshot (stale cache / listing race). Replacing a newer verified raw
    // with an older body would silently regress the backup, so the existing
    // conversation is kept untouched and the caller records `uncertain`.
    const existingMeta = this.readMetaInScope(scope, id);
    if (existingMeta && existingMeta.snapshot?.valid === true) {
      const durableUpdate = typeof existingMeta.updateTime === 'number'
        ? existingMeta.updateTime
        : (typeof existingMeta.listing?.updateTime === 'number' ? existingMeta.listing.updateTime : null);
      const incomingUpdate = typeof conversation.update_time === 'number' ? conversation.update_time : null;
      if (durableUpdate !== null && incomingUpdate !== null && durableUpdate > incomingUpdate) {
        const currentFiles = this.readFiles(scope);
        return {
          skipped: true,
          reason: 'stale-detail',
          item: this.inventoryItem(existingMeta, scope.dir, currentFiles),
        };
      }
    }

    const summaryValue = summary && typeof summary === 'object' ? summary : {};
    // An explicit null updateTime means the listing source (project page) has no
    // timestamp; it must not be replaced by the raw detail clock, or the next
    // identical project listing hashes differently and is re-downloaded.
    const summaryHasUpdate = Object.prototype.hasOwnProperty.call(summaryValue, 'updateTime')
      || Object.prototype.hasOwnProperty.call(summaryValue, 'update_time');
    const listing = {
      updateTime: summaryHasUpdate
        ? (summaryValue.updateTime ?? summaryValue.update_time ?? null)
        : (conversation.update_time ?? null),
      title: summaryValue.title ?? conversation.title ?? null,
      archived: summaryValue.archived === true,
      projectId: summaryValue.projectId ?? summaryValue.project_id ?? null,
      projectName: summaryValue.projectName ?? summaryValue.project_name ?? null,
      seenAt: new Date().toISOString(),
    };
    // Optional additive listing override (legacy import supplies index values).
    if (listingOverride && typeof listingOverride === 'object') {
      for (const [key, alias] of [['updateTime', 'update_time'], ['title', 'title'], ['archived', 'is_archived'], ['projectId', 'project_id'], ['projectName', 'project_name'], ['seenAt', 'seen_at']]) {
        const value = listingOverride[key] ?? listingOverride[alias];
        if (value === undefined) continue;
        listing[key] = key === 'archived' ? value === true : value;
      }
    }
    listing.hash = listingHash(listing);

    const createTime = conversation.create_time ?? null;
    const updateTime = conversation.update_time ?? listing.updateTime ?? null;
    const fetchedAt = typeof fetchedAtOverride === 'string' && fetchedAtOverride ? fetchedAtOverride : new Date().toISOString();
    const freshnessValue = freshness && typeof freshness === 'object' ? freshness : {};
    const trusted = freshnessValue.trusted === true;
    const reason = typeof freshnessValue.reason === 'string' && freshnessValue.reason.trim()
      ? freshnessValue.reason.trim()
      : (trusted ? 'verified' : 'pending-index-reconciliation');
    // Carry the previous derived location forward: Markdown is derived after the
    // raw commit, and only a recorded old path lets that pass remove the stale
    // derived file after writing and verifying the new one. Hashes stay stale on
    // purpose so the next derivation pass rewrites the content.
    const previousMarkdown = existingMeta?.markdown ?? null;
    const meta = {
      schemaVersion: SCHEMA_VERSION,
      id,
      title: listing.title,
      createTime,
      updateTime,
      listing,
      snapshot: { sha256: digest, bytes: buffer.length, fetchedAt, valid: true },
      freshness: { trusted, reason },
      cloudMissing: null,
      markdown: previousMarkdown,
      updatedAt: new Date().toISOString(),
    };
    // Additive provenance only: imported snapshots keep their normal snapshot
    // fields so the next cloud listing still reconciles them normally.
    if (importedFrom && typeof importedFrom === 'object') {
      meta.importedFrom = {
        kind: typeof importedFrom.kind === 'string' ? importedFrom.kind : 'legacy',
        source: typeof importedFrom.source === 'string' ? importedFrom.source : null,
        at: typeof importedFrom.at === 'string' ? importedFrom.at : new Date().toISOString(),
      };
    }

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

  commitFile({ email, workspaceId, id, buffer, meta = {}, verified } = {}) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    if (!Buffer.isBuffer(buffer)) throw new Error('Invalid file buffer');
    const metaValue = meta && typeof meta === 'object' ? meta : {};
    const ext = fileExtension(metaValue);
    const relative = `files/${id}${ext}`;
    const target = resolveWithin(scope.dir, 'files', `${id}${ext}`);
    const digest = createHash('sha256').update(buffer).digest('hex');
    const expectedSha = typeof metaValue.sha256 === 'string' && metaValue.sha256.trim() ? metaValue.sha256.trim().toLowerCase() : null;
    const expectedBytes = Number.isInteger(metaValue.bytes) ? metaValue.bytes : null;
    if (expectedSha && expectedSha !== digest) throw new Error('File hash mismatch');
    if (expectedBytes !== null && expectedBytes !== buffer.length) throw new Error('File size mismatch');
    const filesFile = resolveWithin(scope.dir, 'files.json');
    let state = { schemaVersion: SCHEMA_VERSION, files: {} };
    if (fs.existsSync(filesFile)) {
      try {
        const existing = readJson(filesFile);
        if (existing && existing.schemaVersion === SCHEMA_VERSION && existing.files && typeof existing.files === 'object') state = existing;
      } catch { /* corrupt: the committed entry below is all this write can attest */ }
    }
    const existing = state.files[id];
    // A healthy file with the same bytes is reused, never rewritten. This keeps
    // a repeated healthy download a no-op and leaves mtime/content untouched.
    if (existing && existing.state === 'valid' && existing.sha256 === digest && existing.bytes === buffer.length && this.fileState(scope.dir, existing) === 'valid') {
      return { ...existing, reused: true };
    }
    // Quarantine/restore use file copies, never an in-memory previous payload:
    // a 100 MB attachment must not double peak memory just to preserve old bytes.
    let targetExists = false;
    try { targetExists = fs.statSync(target).isFile(); } catch { /* missing target */ }
    let quarantinePath = null;
    let restorePath = null;
    if (targetExists) {
      const previousBytes = fs.statSync(target).size;
      const previousSha = fileSha256(target);
      if (!existing || existing.bytes !== previousBytes || existing.sha256 !== previousSha) {
        // Never destroy replaced bytes: an overwritten corrupt/old payload is
        // kept under files/.quarantine/ before the new bytes take its place.
        try {
          quarantinePath = resolveWithin(scope.dir, 'files', '.quarantine', `${id}-${Date.now()}-${randomBytes(4).toString('hex')}`);
          fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
          fs.copyFileSync(target, quarantinePath);
        } catch { quarantinePath = null; /* best effort; the new commit is still valid */ }
      } else {
        restorePath = resolveWithin(scope.dir, 'files', `.restore-${id}-${process.pid}-${randomBytes(6).toString('hex')}`);
        fs.copyFileSync(target, restorePath);
      }
    }
    const restorePrevious = () => {
      try {
        if (quarantinePath !== null) {
          fs.copyFileSync(quarantinePath, target);
          fs.rmSync(quarantinePath, { force: true });
        } else if (restorePath !== null) fs.renameSync(restorePath, target);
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
    if (restorePath !== null) { try { fs.rmSync(restorePath, { force: true }); } catch { /* best effort */ } }
    const now = new Date().toISOString();
    // A file is only `valid` when the caller supplied both a size and a hash and
    // the freshly written bytes match them. Presence/absence of metadata alone
    // never proves download integrity, so anything else stays `unverified`.
    const integrityVerified = verified !== false && expectedSha !== null && expectedBytes !== null && expectedSha === digest && expectedBytes === buffer.length;
    const entry = {
      path: relative,
      bytes: buffer.length,
      sha256: digest,
      contentType: metaValue.contentType ?? 'application/octet-stream',
      fileName: metaValue.fileName ?? path.basename(relative),
      state: integrityVerified ? 'valid' : 'unverified',
      fetchedAt: now,
      verifiedAt: integrityVerified ? now : null,
    };
    try {
      this.fault('beforeFilesWrite', { kind: 'file', id, file: filesFile, phase: 'files' });
      atomicWriteJson(filesFile, { ...state, files: { ...state.files, [id]: entry } });
    } catch (error) {
      restorePrevious();
      throw error;
    }
    return { ...entry, reused: false };
  }

  // Record an independent attachment failure without touching the conversation
  // snapshot. A previously valid and still-healthy file is never downgraded: an
  // extra failed attempt must not invalidate usable local bytes.
  markFileFailed({ email, workspaceId, id, error = null, meta = {} } = {}) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    const metaValue = meta && typeof meta === 'object' ? meta : {};
    const filesFile = resolveWithin(scope.dir, 'files.json');
    let state = { schemaVersion: SCHEMA_VERSION, files: {} };
    if (fs.existsSync(filesFile)) {
      try {
        const existing = readJson(filesFile);
        if (existing && existing.schemaVersion === SCHEMA_VERSION && existing.files && typeof existing.files === 'object') state = existing;
      } catch { /* corrupt state is replaced by the failure entry */ }
    }
    const previous = state.files[id] && typeof state.files[id] === 'object' ? state.files[id] : null;
    if (previous && previous.state === 'valid' && this.fileState(scope.dir, previous) === 'valid') return { ...previous };
    const ext = fileExtension(metaValue);
    const entry = {
      ...(previous ?? {}),
      path: typeof previous?.path === 'string' ? previous.path : `files/${id}${ext}`,
      bytes: Number.isInteger(previous?.bytes) ? previous.bytes : (Number.isInteger(metaValue.bytes) ? metaValue.bytes : null),
      sha256: typeof previous?.sha256 === 'string' ? previous.sha256 : (typeof metaValue.sha256 === 'string' && metaValue.sha256.trim() ? metaValue.sha256.trim().toLowerCase() : null),
      contentType: previous?.contentType ?? metaValue.contentType ?? 'application/octet-stream',
      fileName: previous?.fileName ?? metaValue.fileName ?? `${id}${ext}`,
      state: 'failed',
      fetchedAt: new Date().toISOString(),
      verifiedAt: null,
      error: sanitizeFailure(error),
    };
    atomicWriteJson(filesFile, { ...state, files: { ...state.files, [id]: entry } });
    return { ...entry };
  }

  // Record a permanent attachment failure (404/410 from the cloud). Unlike
  // `failed` this is a durable negative fact: the plan no longer treats the
  // reference as repairable, while reports/verifiers still surface it.
  markFileUnavailable({ email, workspaceId, id, reason = null, meta = {} } = {}) {
    const scope = this.scope(email, workspaceId);
    segment(id);
    const metaValue = meta && typeof meta === 'object' ? meta : {};
    const filesFile = resolveWithin(scope.dir, 'files.json');
    let state = { schemaVersion: SCHEMA_VERSION, files: {} };
    if (fs.existsSync(filesFile)) {
      try {
        const existing = readJson(filesFile);
        if (existing && existing.schemaVersion === SCHEMA_VERSION && existing.files && typeof existing.files === 'object') state = existing;
      } catch { /* corrupt state is replaced by the unavailable entry */ }
    }
    const previous = state.files[id] && typeof state.files[id] === 'object' ? state.files[id] : null;
    if (previous && previous.state === 'valid' && this.fileState(scope.dir, previous) === 'valid') return { ...previous };
    const ext = fileExtension(metaValue);
    const entry = {
      ...(previous ?? {}),
      path: typeof previous?.path === 'string' ? previous.path : `files/${id}${ext}`,
      bytes: Number.isInteger(previous?.bytes) ? previous.bytes : (Number.isInteger(metaValue.bytes) ? metaValue.bytes : null),
      sha256: typeof previous?.sha256 === 'string' ? previous.sha256 : null,
      contentType: previous?.contentType ?? metaValue.contentType ?? 'application/octet-stream',
      fileName: previous?.fileName ?? metaValue.fileName ?? `${id}${ext}`,
      state: 'unavailable',
      fetchedAt: new Date().toISOString(),
      verifiedAt: null,
      error: sanitizeFailure(reason),
    };
    atomicWriteJson(filesFile, { ...state, files: { ...state.files, [id]: entry } });
    return { ...entry };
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

  /* ---------- derived Markdown ---------- */

  // Extension of a stored attachment, taken from the recorded fileName/path.
  // Unknown extensions stay empty so the rendered link has no suffix until a
  // repair supplies one (which then changes layoutHash).
  attachmentExtension(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const name = typeof entry.fileName === 'string' && entry.fileName ? entry.fileName : entry.path;
    if (typeof name !== 'string' || !name) return '';
    const ext = path.extname(name);
    return /^\.[a-zA-Z0-9]{1,16}$/.test(ext) ? ext : '';
  }

  // Delete one old derived path after the replacement was written and recorded.
  // Only paths inside this scope's markdown/ tree are eligible, and a path that
  // another conversation's metadata still points at is left alone.
  removeDerivedPath(scope, markdownRoot, relative, keepId) {
    if (typeof relative !== 'string' || !relative.startsWith('markdown/')) return false;
    const parts = relative.split('/').slice(1);
    if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))) return false;
    for (const entry of safeReaddir(resolveWithin(scope.dir, 'conversations'))) {
      if (!entry.isDirectory() || entry.name === keepId || entry.name.startsWith('.') || !SAFE.test(entry.name)) continue;
      const other = this.readMetaInScope(scope, entry.name);
      if (other?.markdown?.path === relative) return false;
    }
    let target;
    try { target = resolveWithin(markdownRoot, ...parts); } catch { return false; }
    if (!fs.existsSync(target)) return false;
    fs.rmSync(target, { force: true });
    // Prune empty directories left behind by a move, never the markdown root.
    let dir = path.dirname(target);
    while (dir.startsWith(markdownRoot + path.sep)) {
      try {
        if (fs.readdirSync(dir).length) break;
        fs.rmdirSync(dir);
      } catch { break; }
      dir = path.dirname(dir);
    }
    return true;
  }

  // Derive markdown and INDEX.md for every conversation in one scope from the
  // authoritative raw bytes, listing annotations and recorded attachment
  // extensions. Unchanged files are neither rewritten nor mtime-touched. A
  // changed title/archive/project value writes the new path first, records it
  // in meta/catalog, then removes only the old derived path.
  deriveMarkdown({ email, workspaceId } = {}) {
    const scope = this.scope(email, workspaceId);
    const files = this.readFiles(scope);
    const catalog = this.readCatalog(scope);
    const convRoot = resolveWithin(scope.dir, 'conversations');
    const markdownRoot = resolveWithin(scope.dir, 'markdown');
    fs.mkdirSync(markdownRoot, { recursive: true });
    const counts = { markdownWritten: 0, markdownRepaired: 0, markdownUnchanged: 0 };
    const errors = [];
    const entries = [];
    let catalogChanged = false;
    const ids = safeReaddir(convRoot)
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && SAFE.test(entry.name))
      .map(entry => entry.name)
      .sort();
    for (const id of ids) {
      const meta = this.readMetaInScope(scope, id);
      if (!meta || meta.snapshot?.valid !== true) continue;
      let rawBytes;
      let raw;
      try {
        rawBytes = fs.readFileSync(resolveWithin(convRoot, id, 'raw.json'));
        raw = JSON.parse(rawBytes.toString('utf8').replace(/^\uFEFF/, ''));
      } catch { continue; }
      const listing = meta.listing && typeof meta.listing === 'object' ? meta.listing : {};
      const projectName = typeof listing.projectName === 'string' && listing.projectName ? listing.projectName : undefined;
      const archived = listing.archived === true || raw.is_archived === true;
      const pathInfo = markdownExportPath(raw, { projectName, archived });
      const fileExtMap = new Map();
      let refs = [];
      try { refs = extractFileReferences(raw) ?? []; } catch { refs = []; }
      for (const ref of refs) {
        const fileId = ref?.fileId;
        if (typeof fileId !== 'string' || !fileId || fileExtMap.has(fileId)) continue;
        const ext = this.attachmentExtension(files[fileId]);
        if (ext) fileExtMap.set(fileId, ext);
      }
      // Permanently unavailable attachments must not leave dangling image links:
      // their availability is part of the layout hash so the body is re-derived
      // when a valid file later becomes unavailable (or vice versa).
      const unavailableIds = refs
        .map(ref => ref?.fileId)
        .filter(fileId => typeof fileId === 'string' && fileId && this.fileState(scope.dir, files[fileId]) === 'unavailable');
      const layout = {
        path: pathInfo.path,
        filesRelPath: pathInfo.filesRelPath,
        projectName: pathInfo.projectName ?? null,
        archived: pathInfo.archived === true,
        extensions: [...fileExtMap.entries()].sort((a, b) => a[0].localeCompare(b[0])),
        unavailable: [...new Set(unavailableIds)].sort(),
      };
      const layoutHash = canonicalHash(layout);
      const sourceHash = sha256(rawBytes);
      const existing = meta.markdown && typeof meta.markdown === 'object' ? meta.markdown : null;
      const parts = pathInfo.path.split('/').slice(1);
      let target = null;
      try { target = resolveWithin(markdownRoot, ...parts); } catch { continue; }
      let diskHash = null;
      try { if (fs.existsSync(target)) diskHash = sha256(fs.readFileSync(target)); } catch { diskHash = null; }
      if (
        existing && existing.path === pathInfo.path && existing.sourceHash === sourceHash
        && existing.layoutHash === layoutHash && diskHash !== null && diskHash === existing.sha256
      ) {
        counts.markdownUnchanged += 1;
      } else {
        let content;
        try {
          content = conversationToMarkdown(raw, {
            includeAllBranches: true,
            fileExtMap,
            filesRelPath: pathInfo.filesRelPath,
            projectName: pathInfo.projectName,
          });
        } catch (error) {
          errors.push({ category: 'markdown', message: sanitizeFailure(error) });
          continue;
        }
        for (const fileId of layout.unavailable) {
          const ext = fileExtMap.get(fileId) ?? '';
          content = content.split(`![image](${pathInfo.filesRelPath}/${fileId}${ext})`)
            .join(`*[image ${fileId} permanently unavailable]*`);
        }
        const contentSha = sha256(Buffer.from(content, 'utf8'));
        let wrote = false;
        if (diskHash !== contentSha) {
          try {
            this.fault('beforeMarkdownWrite', { kind: 'markdown', id, file: target, phase: 'markdown' });
            atomicWrite(target, content);
            // Read back: only verified bytes may be recorded as the derived state.
            if (sha256(fs.readFileSync(target)) !== contentSha) throw new Error('Markdown read-back verification failed');
          } catch (error) {
            errors.push({ category: 'markdown', message: sanitizeFailure(error) });
            continue;
          }
          wrote = true;
        }
        const nextMeta = {
          ...meta,
          markdown: {
            path: pathInfo.path,
            sha256: contentSha,
            sourceHash,
            layoutHash,
            builtAt: new Date().toISOString(),
          },
          updatedAt: new Date().toISOString(),
        };
        try {
          atomicWriteJson(resolveWithin(convRoot, id, 'meta.json'), nextMeta);
        } catch (error) {
          errors.push({ category: 'markdown', message: sanitizeFailure(error) });
          continue;
        }
        // Only after the new path is written, verified and recorded may the
        // previous derived path go away. Raw and other conversations are untouched.
        if (existing && typeof existing.path === 'string' && existing.path !== pathInfo.path) {
          try { this.removeDerivedPath(scope, markdownRoot, existing.path, id); }
          catch (error) { errors.push({ category: 'markdown', message: sanitizeFailure(error) }); }
        }
        if (wrote) {
          if (existing) counts.markdownRepaired += 1;
          else counts.markdownWritten += 1;
        } else counts.markdownUnchanged += 1;
        const item = this.inventoryItem(nextMeta, scope.dir, files);
        if (item) catalog.conversations[id] = item;
        else delete catalog.conversations[id];
        catalogChanged = true;
      }
      entries.push({
        title: raw.title ?? listing.title ?? 'Untitled',
        id,
        path: pathInfo.path,
        createTime: raw.create_time ?? meta.createTime ?? null,
        updateTime: raw.update_time ?? listing.updateTime ?? null,
        projectName: pathInfo.projectName,
        archived: pathInfo.archived === true,
      });
    }
    // INDEX.md is deterministic: its timestamp is derived from the exported
    // conversations, so an unchanged scope reproduces identical bytes.
    const stamps = entries
      .map(entry => Number(entry.updateTime ?? entry.createTime ?? 0))
      .filter(value => Number.isFinite(value) && value > 0);
    const exportedAt = stamps.length ? new Date(Math.max(...stamps) * 1000).toISOString() : 'unknown';
    const projectCount = new Set(entries.map(entry => entry.projectName).filter(Boolean)).size;
    const indexMarkdown = buildExportIndexMarkdown(entries, {
      exportedAt,
      conversationCount: entries.length,
      projectCount,
    });
    const indexFile = resolveWithin(scope.dir, 'INDEX.md');
    let previousIndex = null;
    try { previousIndex = fs.readFileSync(indexFile, 'utf8'); } catch { previousIndex = null; }
    let indexUpdated = false;
    if (previousIndex !== indexMarkdown) {
      try {
        atomicWrite(indexFile, indexMarkdown);
        if (fs.readFileSync(indexFile, 'utf8') !== indexMarkdown) throw new Error('INDEX.md read-back verification failed');
        indexUpdated = true;
      } catch (error) {
        errors.push({ category: 'markdown', message: sanitizeFailure(error) });
      }
    }
    if (catalogChanged) {
      try { atomicWriteJson(resolveWithin(scope.dir, 'catalog.json'), catalog); }
      catch (error) { errors.push({ category: 'markdown', message: sanitizeFailure(error) }); }
    }
    return { ...counts, indexUpdated, errors };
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

  /* ---------- legacy import ---------- */

  readImportLedger(file) {
    if (fs.existsSync(file)) {
      try {
        const value = readJson(file);
        if (value && value.schemaVersion === IMPORT_SCHEMA_VERSION && value.sources && typeof value.sources === 'object') {
          return { schemaVersion: IMPORT_SCHEMA_VERSION, sources: { ...value.sources } };
        }
      } catch { /* unreadable ledger: start a fresh one */ }
    }
    return { schemaVersion: IMPORT_SCHEMA_VERSION, sources: {} };
  }

  readImportQuarantine(file) {
    if (!fs.existsSync(file)) return [];
    try {
      const value = readJson(file);
      if (Array.isArray(value)) return value.filter(item => item && typeof item.source === 'string' && typeof item.reason === 'string');
    } catch { /* unreadable list: rebuild from this run */ }
    return [];
  }

  // Keep the catalog consistent with a durable pair that the import chose not
  // to rewrite (for example after a crash between the pair swap and the catalog
  // update). This never changes the snapshot itself.
  syncCatalogEntry(scope, meta) {
    if (!meta) return;
    const item = this.inventoryItem(meta, scope.dir, this.readFiles(scope));
    if (!item) return;
    const catalog = this.readCatalog(scope);
    const existing = catalog.conversations[item.id];
    if (existing && JSON.stringify(existing) === JSON.stringify(item)) return;
    catalog.conversations[item.id] = item;
    atomicWriteJson(resolveWithin(scope.dir, 'catalog.json'), catalog);
  }

  // Import a snapshot only when it is strictly newer than a valid existing one.
  // Equal, unknown or older versions never overwrite durable data.
  importConversationIfNewer({ scope, id, buffer, raw, listing, freshness, importedFrom, fetchedAt }) {
    const digest = sha256(buffer);
    const conversationDir = resolveWithin(scope.dir, 'conversations', id);
    const existing = this.inspectConversationPair(resolveWithin(conversationDir, 'raw.json'), resolveWithin(conversationDir, 'meta.json'), id);
    if (existing.pairValid) {
      if (existing.rawSha256 === digest) {
        this.syncCatalogEntry(scope, existing.meta);
        return { status: 'skipped', reason: 'same-bytes' };
      }
      const existingUpdate = existing.meta?.updateTime;
      const incomingUpdate = raw?.update_time;
      if (typeof existingUpdate !== 'number' || typeof incomingUpdate !== 'number' || incomingUpdate <= existingUpdate) {
        this.syncCatalogEntry(scope, existing.meta);
        return { status: 'skipped', reason: 'not-newer' };
      }
    }
    this.commitConversation({
      email: scope.email,
      workspaceId: scope.workspaceId,
      id,
      summary: listing,
      sha256: digest,
      bytes: buffer.length,
      buffer,
      freshness,
      importedFrom,
      fetchedAt,
    });
    return { status: 'imported' };
  }

  verifiedAttachment(wsDir, info) {
    if (!info || typeof info.path !== 'string') return null;
    let file;
    try { file = resolveWithin(wsDir, info.path); } catch { return null; }
    let stat;
    try { stat = fs.statSync(file); } catch { return null; }
    if (!stat.isFile()) return null;
    let data;
    try { data = fs.readFileSync(file); } catch { return null; }
    if (!Number.isInteger(info.bytes) || info.bytes !== data.length) return null;
    if (typeof info.sha256 !== 'string' || info.sha256.trim().toLowerCase() !== sha256(data)) return null;
    return { data, fileName: path.basename(file) };
  }

  // Trust only attachments whose recorded size and hash match the disk bytes.
  // Unreferenced source files are counted and left untouched, never copied.
  importRunAttachments({ email, workspaceId, wsDir, scope, verificationFiles, referenced }) {
    const disk = new Map();
    for (const entry of safeReaddir(resolveWithin(wsDir, 'files'))) {
      if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const dot = entry.name.indexOf('.');
      const fileId = dot > 0 ? entry.name.slice(0, dot) : entry.name;
      if (!SAFE.test(fileId) || disk.has(fileId)) continue;
      disk.set(fileId, resolveWithin(wsDir, 'files', entry.name));
    }
    const repositoryFiles = this.readFiles(scope);
    const candidates = new Set([...Object.keys(verificationFiles), ...referenced]);
    const valid = new Set();
    const unverified = new Set();
    const missing = new Set();
    let imported = 0;
    let missingCount = 0;
    for (const fileId of candidates) {
      if (!SAFE.test(fileId)) { missing.add(fileId); missingCount += 1; continue; }
      const info = verificationFiles[fileId];
      let data = null;
      let fileName = null;
      let verified = false;
      if (info !== undefined) {
        const checked = this.verifiedAttachment(wsDir, info);
        if (!checked) { missing.add(fileId); missingCount += 1; continue; }
        data = checked.data;
        fileName = checked.fileName;
        verified = true;
      } else if (disk.has(fileId)) {
        try { data = fs.readFileSync(disk.get(fileId)); } catch { data = null; }
        if (!data) { missing.add(fileId); missingCount += 1; continue; }
        fileName = path.basename(disk.get(fileId));
      } else {
        missing.add(fileId); missingCount += 1; continue;
      }
      const digest = sha256(data);
      const existing = repositoryFiles[fileId];
      if (existing && existing.state === 'valid' && existing.sha256 === digest && existing.bytes === data.length) {
        valid.add(fileId);
        continue;
      }
      try {
        this.commitFile({
          email,
          workspaceId,
          id: fileId,
          buffer: data,
          meta: { fileName, contentType: 'application/octet-stream', bytes: data.length, sha256: digest },
          verified,
        });
        if (verified) valid.add(fileId); else unverified.add(fileId);
        imported += 1;
      } catch {
        missing.add(fileId);
        missingCount += 1;
      }
    }
    const orphanCount = [...disk.keys()].filter(fileId => !candidates.has(fileId)).length;
    return { valid, unverified, missing, imported, missingCount, orphanCount };
  }

  importRunSource({ source, runDir, email, report, ledger, record, saveLedger, saveQuarantine }) {
    let fingerprint;
    try { fingerprint = fingerprintTree(runDir); } catch {
      record(source, 'source-unreadable');
      ledger.sources[source] = { kind: 'run', fingerprint: null, status: 'failed', imported: 0, skipped: 0, at: new Date().toISOString() };
      saveLedger(); saveQuarantine();
      report.sources.push({ source, kind: 'run', status: 'failed', imported: 0, skipped: 0 });
      return;
    }
    let manifest = null;
    try { manifest = readJson(resolveWithin(runDir, 'manifest.json')); } catch { manifest = null; }
    if (!manifest || typeof manifest !== 'object' || typeof manifest.email !== 'string' || !manifest.email.trim()) {
      record(source, 'missing-identity');
      ledger.sources[source] = { kind: 'run', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
      saveLedger(); saveQuarantine();
      report.sources.push({ source, kind: 'run', status: 'quarantined', imported: 0, skipped: 0 });
      return;
    }
    if (manifest.email.trim().toLowerCase() !== email.toLowerCase()) {
      record(source, 'identity-mismatch');
      ledger.sources[source] = { kind: 'run', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
      saveLedger(); saveQuarantine();
      report.sources.push({ source, kind: 'run', status: 'quarantined', imported: 0, skipped: 0 });
      return;
    }
    const before = ledger.sources[source];
    if (before && before.fingerprint === fingerprint && before.status === 'complete') {
      let skippedCount = 0;
      const known = Array.isArray(manifest.accounts) ? manifest.accounts : Array.isArray(manifest.workspaces) ? manifest.workspaces : [];
      for (const account of known) {
        const workspaceId = typeof account === 'string' ? account : account?.id;
        if (typeof workspaceId !== 'string' || !SAFE.test(workspaceId)) continue;
        for (const entry of safeReaddir(resolveWithin(runDir, workspaceId, 'raw'))) {
          if (entry.isFile() && entry.name.endsWith('.json')) skippedCount += 1;
        }
      }
      report.skipped += skippedCount;
      report.sources.push({ source, kind: 'run', status: 'skipped', imported: 0, skipped: skippedCount });
      return;
    }
    const known = Array.isArray(manifest.accounts) ? manifest.accounts : Array.isArray(manifest.workspaces) ? manifest.workspaces : [];
    const scopes = [];
    for (const account of known) {
      const workspaceId = typeof account === 'string' ? account : account?.id;
      if (typeof workspaceId !== 'string' || !SAFE.test(workspaceId)) {
        record(source, 'unsafe-workspace-id');
        ledger.sources[source] = { kind: 'run', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
        saveLedger(); saveQuarantine();
        report.sources.push({ source, kind: 'run', status: 'quarantined', imported: 0, skipped: 0 });
        return;
      }
      scopes.push({ id: workspaceId, name: typeof account === 'object' && account && typeof account.name === 'string' ? account.name : null });
    }
    ledger.sources[source] = { kind: 'run', fingerprint, status: 'running', imported: 0, skipped: 0, at: new Date().toISOString() };
    saveLedger();
    let sourceImported = 0;
    let sourceSkipped = 0;
    let sourceQuarantined = false;
    let attachmentImported = 0;
    let attachmentMissing = 0;
    let orphanTotal = 0;
    for (const workspace of scopes) {
      let wsDir;
      try { wsDir = resolveWithin(runDir, workspace.id); } catch { continue; }
      if (!fs.existsSync(wsDir)) continue;
      let verification = null;
      try {
        const value = readJson(resolveWithin(wsDir, 'verification.json'));
        if (value && typeof value === 'object') verification = value;
      } catch { verification = null; }
      let index = [];
      try {
        const value = readJson(resolveWithin(wsDir, 'conversation-index.json'));
        if (Array.isArray(value)) index = value;
      } catch { index = []; }
      const indexMap = new Map();
      for (const item of index) {
        const id = item?.id;
        if (typeof id === 'string' && SAFE.test(id) && !indexMap.has(id)) indexMap.set(id, item);
      }
      const rawDir = resolveWithin(wsDir, 'raw');
      const records = [];
      for (const entry of safeReaddir(rawDir)) {
        if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
        const rawFile = resolveWithin(rawDir, entry.name);
        const id = entry.name.slice(0, -5);
        let buffer;
        let raw;
        try {
          buffer = fs.readFileSync(rawFile);
          raw = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
        } catch { record(`${source}/${workspace.id}/raw/${entry.name}`, 'raw-invalid'); sourceQuarantined = true; continue; }
        if (!SAFE.test(id) || !raw || typeof raw !== 'object' || (raw.conversation_id ?? raw.id) !== id || !raw.mapping || typeof raw.mapping !== 'object') {
          record(`${source}/${workspace.id}/raw/${entry.name}`, 'raw-invalid');
          sourceQuarantined = true;
          continue;
        }
        records.push({ id, raw, buffer, rawFile });
      }
      const verificationFiles = verification?.files && typeof verification.files === 'object' ? verification.files : {};
      const hasFiles = safeReaddir(resolveWithin(wsDir, 'files')).some(entry => entry.isFile() && !entry.name.startsWith('.'));
      if (!records.length && !Object.keys(verificationFiles).length && !hasFiles) continue;
      const scope = this.openScope({ email, workspaceId: workspace.id, name: workspace.name });
      const referenced = new Set();
      for (const item of records) {
        for (const ref of extractFileReferences(item.raw)) {
          if (ref && typeof ref.fileId === 'string') referenced.add(ref.fileId);
        }
      }
      const attachments = this.importRunAttachments({ email, workspaceId: workspace.id, wsDir, scope, verificationFiles, referenced });
      attachmentImported += attachments.imported;
      attachmentMissing += attachments.missingCount;
      orphanTotal += attachments.orphanCount;
      for (const item of records) {
        const refs = extractFileReferences(item.raw);
        const allAttachmentsValid = refs.every(ref => typeof ref.fileId === 'string' && attachments.valid.has(ref.fileId));
        const indexEntry = indexMap.get(item.id) ?? null;
        const indexUpdate = indexEntry
          ? (typeof indexEntry.update_time === 'number' ? indexEntry.update_time : (typeof indexEntry.updateTime === 'number' ? indexEntry.updateTime : null))
          : null;
        const indexTitle = indexEntry ? (indexEntry.title ?? null) : null;
        const indexMatch = !!indexEntry && typeof item.raw.update_time === 'number' && indexUpdate === item.raw.update_time && indexTitle === (item.raw.title ?? null);
        let freshness;
        if (manifest.state !== 'complete' || verification?.state !== 'complete') freshness = { trusted: false, reason: 'legacy-partial' };
        else if (!indexMatch || !allAttachmentsValid) freshness = { trusted: false, reason: 'legacy-untrusted' };
        else freshness = { trusted: true, reason: 'legacy-verified' };
        const listing = {
          updateTime: indexEntry ? indexUpdate : (item.raw.update_time ?? null),
          title: indexEntry ? indexTitle : (item.raw.title ?? null),
          archived: indexEntry ? indexEntry.is_archived === true : item.raw.is_archived === true,
          projectId: item.raw._projectId ?? item.raw.gizmo_id ?? null,
          projectName: item.raw.projectName ?? null,
        };
        let fetchedAt;
        try { fetchedAt = fs.statSync(item.rawFile).mtime.toISOString(); } catch { fetchedAt = undefined; }
        const outcome = this.importConversationIfNewer({
          scope,
          id: item.id,
          buffer: item.buffer,
          raw: item.raw,
          listing,
          freshness,
          importedFrom: { kind: 'run', source, at: new Date().toISOString() },
          fetchedAt,
        });
        if (outcome.status === 'imported') { report.imported += 1; sourceImported += 1; }
        else { report.skipped += 1; sourceSkipped += 1; }
      }
    }
    let after = null;
    try { after = fingerprintTree(runDir); } catch { after = null; }
    let status = 'complete';
    if (after === null) { record(source, 'source-unreadable'); status = 'partial'; }
    else if (after !== fingerprint) { record(source, 'source-changed'); status = 'quarantined'; }
    else if (sourceQuarantined || attachmentMissing > 0) status = 'partial';
    ledger.sources[source] = { kind: 'run', fingerprint, status, imported: sourceImported, skipped: sourceSkipped, at: new Date().toISOString() };
    saveLedger();
    saveQuarantine();
    report.sources.push({
      source,
      kind: 'run',
      status,
      imported: sourceImported,
      skipped: sourceSkipped,
      attachments: { imported: attachmentImported, missing: attachmentMissing },
      orphans: orphanTotal,
    });
  }

  importZipSource({ source, zipFile, email, mappings, report, ledger, record, saveLedger, saveQuarantine }) {
    let bytes;
    try { bytes = fs.readFileSync(zipFile); } catch {
      record(source, 'source-unreadable');
      ledger.sources[source] = { kind: 'zip', fingerprint: null, status: 'failed', imported: 0, skipped: 0, at: new Date().toISOString() };
      saveLedger(); saveQuarantine();
      report.sources.push({ source, kind: 'zip', status: 'failed', imported: 0, skipped: 0 });
      return;
    }
    const fingerprint = sha256(bytes);
    const before = ledger.sources[source];
    if (before && before.fingerprint === fingerprint && before.status === 'complete') {
      report.sources.push({ source, kind: 'zip', status: 'skipped', imported: 0, skipped: 0 });
      return;
    }
    ledger.sources[source] = { kind: 'zip', fingerprint, status: 'running', imported: 0, skipped: 0, at: new Date().toISOString() };
    saveLedger();
    let files = null;
    let unsafe = false;
    let parseError = false;
    let count = 0;
    let total = 0;
    try {
      files = unzipSync(new Uint8Array(bytes), {
        filter: (file) => {
          count += 1;
          if (count > ZIP_LIMITS.entries) { unsafe = true; return false; }
          if (!zipEntryNameSafe(file.name)) { unsafe = true; return false; }
          const size = Number(file.originalSize);
          if (!Number.isFinite(size) || size < 0 || size > ZIP_LIMITS.entryBytes) { unsafe = true; return false; }
          total += size;
          if (total > ZIP_LIMITS.totalBytes) { unsafe = true; return false; }
          return true;
        },
      });
    } catch { parseError = true; files = null; }
    if (!unsafe && files) {
      for (const name of Object.keys(files)) {
        if (!zipEntryNameSafe(name)) { unsafe = true; break; }
      }
    }
    if (unsafe || parseError || !files) {
      record(source, unsafe ? 'unsafe-zip-entry' : 'zip-invalid');
      ledger.sources[source] = { kind: 'zip', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
      saveLedger(); saveQuarantine();
      report.sources.push({ source, kind: 'zip', status: 'quarantined', imported: 0, skipped: 0 });
      return;
    }
    const readEntry = (name) => (files[name] ? Buffer.from(files[name]).toString('utf8').replace(/^\uFEFF/, '') : null);
    let manifest = null;
    const manifestText = readEntry('manifest.json');
    if (manifestText) {
      try { manifest = JSON.parse(manifestText); } catch { manifest = null; }
    }
    const manifestScope = manifest && typeof manifest === 'object'
      ? (manifest.scope && typeof manifest.scope === 'object' ? manifest.scope : manifest)
      : null;
    const manifestEmail = manifestScope && typeof manifestScope.email === 'string' ? manifestScope.email.trim() : null;
    const manifestWorkspace = manifestScope ? (manifestScope.workspaceId ?? manifestScope.workspace_id ?? null) : null;
    let workspaceId = null;
    if (manifestEmail && typeof manifestWorkspace === 'string' && manifestWorkspace) {
      if (manifestEmail.toLowerCase() !== email.toLowerCase() || !SAFE.test(manifestWorkspace)) {
        record(source, 'identity-mismatch');
        ledger.sources[source] = { kind: 'zip', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
        saveLedger(); saveQuarantine();
        report.sources.push({ source, kind: 'zip', status: 'quarantined', imported: 0, skipped: 0 });
        return;
      }
      workspaceId = manifestWorkspace;
    } else {
      const mapping = mappings.find(item => item.file === path.basename(zipFile));
      if (!mapping) {
        record(source, 'unknown-identity');
        ledger.sources[source] = { kind: 'zip', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
        saveLedger(); saveQuarantine();
        report.sources.push({ source, kind: 'zip', status: 'quarantined', imported: 0, skipped: 0 });
        return;
      }
      if (mapping.email.toLowerCase() !== email.toLowerCase() || !SAFE.test(mapping.workspaceId)) {
        record(source, 'identity-mismatch');
        ledger.sources[source] = { kind: 'zip', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
        saveLedger(); saveQuarantine();
        report.sources.push({ source, kind: 'zip', status: 'quarantined', imported: 0, skipped: 0 });
        return;
      }
      workspaceId = mapping.workspaceId;
    }
    const conversationsText = readEntry('conversations.json');
    let conversations = null;
    if (conversationsText) {
      try { conversations = JSON.parse(conversationsText); } catch { conversations = null; }
    }
    if (!Array.isArray(conversations)) {
      record(source, 'zip-invalid');
      ledger.sources[source] = { kind: 'zip', fingerprint, status: 'quarantined', imported: 0, skipped: 0, at: new Date().toISOString() };
      saveLedger(); saveQuarantine();
      report.sources.push({ source, kind: 'zip', status: 'quarantined', imported: 0, skipped: 0 });
      return;
    }
    const scope = this.openScope({ email, workspaceId, name: null });
    const zipFiles = new Map();
    for (const name of Object.keys(files)) {
      if (name.endsWith('/') || !name.startsWith('files/')) continue;
      const rest = name.slice('files/'.length);
      if (rest.includes('/')) continue;
      const dot = rest.indexOf('.');
      const fileId = dot > 0 ? rest.slice(0, dot) : rest;
      if (!SAFE.test(fileId) || zipFiles.has(fileId)) continue;
      zipFiles.set(fileId, { name, data: Buffer.from(files[name]) });
    }
    const records = [];
    let sourceQuarantined = false;
    for (const [offset, conversation] of conversations.entries()) {
      const id = conversation?.conversation_id ?? conversation?.id;
      if (!conversation || typeof conversation !== 'object' || typeof id !== 'string' || !SAFE.test(id) || !conversation.mapping || typeof conversation.mapping !== 'object') {
        record(`${source}#${typeof id === 'string' && SAFE.test(id) ? id : `entry-${offset}`}`, 'raw-invalid');
        sourceQuarantined = true;
        continue;
      }
      records.push({ id, raw: conversation, buffer: Buffer.from(JSON.stringify(conversation)) });
    }
    const referenced = new Set();
    for (const item of records) {
      for (const ref of extractFileReferences(item.raw)) {
        if (ref && typeof ref.fileId === 'string') referenced.add(ref.fileId);
      }
    }
    const repositoryFiles = this.readFiles(scope);
    const committed = new Set();
    const valid = new Set();
    const unverified = new Set();
    let attachmentImported = 0;
    let attachmentMissing = 0;
    for (const fileId of referenced) {
      if (!SAFE.test(fileId)) { attachmentMissing += 1; continue; }
      const entry = zipFiles.get(fileId);
      if (!entry) { attachmentMissing += 1; continue; }
      const digest = sha256(entry.data);
      const existing = repositoryFiles[fileId];
      if (existing && existing.state === 'valid' && existing.sha256 === digest && existing.bytes === entry.data.length) {
        valid.add(fileId);
        continue;
      }
      if (committed.has(fileId)) { unverified.add(fileId); continue; }
      try {
        this.commitFile({
          email,
          workspaceId,
          id: fileId,
          buffer: entry.data,
          meta: { fileName: path.basename(entry.name), contentType: 'application/octet-stream', bytes: entry.data.length, sha256: digest },
          verified: false,
        });
        committed.add(fileId);
        unverified.add(fileId);
        attachmentImported += 1;
      } catch { attachmentMissing += 1; }
    }
    let sourceImported = 0;
    let sourceSkipped = 0;
    for (const item of records) {
      const listing = {
        updateTime: item.raw.update_time ?? null,
        title: item.raw.title ?? null,
        archived: item.raw.is_archived === true,
        projectId: item.raw._projectId ?? item.raw.gizmo_id ?? null,
        projectName: item.raw.projectName ?? null,
      };
      const outcome = this.importConversationIfNewer({
        scope,
        id: item.id,
        buffer: item.buffer,
        raw: item.raw,
        listing,
        freshness: { trusted: false, reason: 'legacy-zip' },
        importedFrom: { kind: 'zip', source, at: new Date().toISOString() },
        fetchedAt: undefined,
      });
      if (outcome.status === 'imported') { report.imported += 1; sourceImported += 1; }
      else { report.skipped += 1; sourceSkipped += 1; }
    }
    let afterHash = null;
    try { afterHash = sha256(fs.readFileSync(zipFile)); } catch { afterHash = null; }
    let status = 'complete';
    if (afterHash === null) { record(source, 'source-unreadable'); status = 'partial'; }
    else if (afterHash !== fingerprint) { record(source, 'source-changed'); status = 'quarantined'; }
    else if (sourceQuarantined || attachmentMissing > 0) status = 'partial';
    ledger.sources[source] = { kind: 'zip', fingerprint, status, imported: sourceImported, skipped: sourceSkipped, at: new Date().toISOString() };
    saveLedger();
    saveQuarantine();
    report.sources.push({
      source,
      kind: 'zip',
      status,
      imported: sourceImported,
      skipped: sourceSkipped,
      attachments: { imported: attachmentImported, missing: attachmentMissing, unverified: unverified.size },
    });
  }

  // Synchronous, idempotent migration of legacy runs/ and import ZIPs. Source
  // directories are read-only: fingerprints are compared before and after and
  // a changed source is quarantined instead of being claimed as complete.
  // Legacy runs are optionally restricted to explicit run directories. The
  // automatic first-run migration passes only the latest-success run so a large
  // history cannot stall `repo-begin`; an explicit `repo-import` (no selection)
  // still scans every run. ZIPs are always scanned: they are a deliberate
  // user-supplied input, not an unbounded local history.
  importLegacy({ email, zipMappings = [], runIds, runPaths } = {}) {
    if (typeof email !== 'string' || !email.trim()) throw new Error('Missing account identity');
    const boundEmail = email.trim();
    this.ensure();
    const accountFile = resolveWithin(this.accountDir(boundEmail), 'account.json');
    if (fs.existsSync(accountFile)) {
      const account = readJson(accountFile);
      if (String(account.email ?? '').trim().toLowerCase() !== boundEmail.toLowerCase()) throw new Error('Repository account identity mismatch');
    }
    const importsDir = resolveWithin(this.dir, 'imports');
    fs.mkdirSync(importsDir, { recursive: true });
    const ledgerFile = resolveWithin(importsDir, 'ledger.json');
    const quarantineFile = resolveWithin(importsDir, 'quarantine.json');
    const ledger = this.readImportLedger(ledgerFile);
    const quarantineEntries = this.readImportQuarantine(quarantineFile);
    const quarantineKeys = new Set(quarantineEntries.map(item => `${item.source}\0${item.reason}`));
    const report = { imported: 0, skipped: 0, quarantine: [], sources: [] };
    const mappings = [];
    for (const entry of Array.isArray(zipMappings) ? zipMappings : []) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.file !== 'string' || typeof entry.email !== 'string' || typeof entry.workspaceId !== 'string') continue;
      mappings.push({ file: path.basename(entry.file), email: entry.email.trim(), workspaceId: entry.workspaceId });
    }
    const record = (source, reason) => {
      const key = `${source}\0${reason}`;
      if (!quarantineKeys.has(key)) {
        quarantineKeys.add(key);
        quarantineEntries.push({ source, reason, at: new Date().toISOString() });
      }
      report.quarantine.push({ source, reason });
    };
    const saveLedger = () => atomicWriteJson(ledgerFile, ledger);
    const saveQuarantine = () => atomicWriteJson(quarantineFile, quarantineEntries);
    const runsDir = resolveWithin(this.root, 'runs');
    const available = safeReaddir(runsDir)
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
      .map(entry => entry.name);
    const requested = Array.isArray(runIds) ? runIds : Array.isArray(runPaths) ? runPaths : null;
    const selected = [];
    const selectedNames = new Set();
    for (const value of requested ?? available) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const name = requested ? path.basename(path.resolve(this.root, value.trim())) : value;
      if (!/^[a-zA-Z0-9._-]{1,180}$/.test(name) || name === '.' || name === '..' || selectedNames.has(name)) continue;
      let runDir;
      try { runDir = resolveWithin(runsDir, name); } catch { continue; }
      let stat;
      try { stat = fs.lstatSync(runDir); } catch { continue; }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      selectedNames.add(name);
      selected.push({ name, runDir });
    }
    // Deferred runs stay untouched for an explicit `repo-import`; the count is
    // logged so a bounded first run is visible instead of silently partial.
    report.deferred = available.filter(name => !selectedNames.has(name)).length;
    for (const { name, runDir } of selected) {
      this.importRunSource({ source: `runs/${name}`, runDir, email: boundEmail, report, ledger, record, saveLedger, saveQuarantine });
    }
    for (const entry of safeReaddir(importsDir)) {
      if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      if (!entry.name.toLowerCase().endsWith('.zip')) continue;
      const zipFile = resolveWithin(importsDir, entry.name);
      this.importZipSource({ source: `repository/imports/${entry.name}`, zipFile, email: boundEmail, mappings, report, ledger, record, saveLedger, saveQuarantine });
    }
    // Persist the quarantine list even when every source was skipped.
    atomicWriteJson(quarantineFile, quarantineEntries);
    atomicWriteJson(ledgerFile, ledger);
    return report;
  }

  // Persist Memory / Custom Instructions. The JSON and Markdown files carry the
  // content; state.json only records status, canonical hash, size and time.
  writeAuxiliary({ email, workspaceId, kind, status, data, sha256: expectedSha, error } = {}) {
    if (!Object.prototype.hasOwnProperty.call(AUXILIARY_FILES, kind)) throw new Error('Invalid auxiliary kind');
    if (!AUXILIARY_STATUSES.has(status)) throw new Error('Invalid auxiliary status');
    const scope = this.scope(email, workspaceId);
    const auxDir = resolveWithin(scope.dir, 'auxiliary');
    const stateFile = resolveWithin(auxDir, 'state.json');
    const files = AUXILIARY_FILES[kind];
    const jsonFile = resolveWithin(auxDir, files.json);
    const markdownFile = resolveWithin(auxDir, files.markdown);
    const jsonPath = `auxiliary/${files.json}`;
    const markdownPath = `auxiliary/${files.markdown}`;
    const state = readAuxiliaryState(stateFile);
    const previous = state[kind];
    const at = new Date().toISOString();

    if (status === 'updated') {
      if (data === undefined || data === null) throw new Error('Missing auxiliary data');
      if (kind === 'memory' ? !Array.isArray(data) : (typeof data !== 'object' || Array.isArray(data))) throw new Error('Invalid auxiliary data');
      const canonical = stableStringify(data);
      const hash = canonicalHash(data);
      if (expectedSha !== undefined) {
        if (typeof expectedSha !== 'string' || !expectedSha.trim()) throw new Error('Invalid auxiliary hash');
        if (expectedSha.trim().toLowerCase() !== hash) throw new Error('Auxiliary hash mismatch');
      }
      const bytes = Buffer.byteLength(canonical, 'utf8');
      if (previous.hash === hash && fs.existsSync(jsonFile) && fs.existsSync(markdownFile)) {
        return { status: 'unchanged', kind, hash, bytes, path: jsonPath, markdownPath };
      }
      // Validate everything before creating or replacing any file.
      const parsed = JSON.parse(canonical);
      if (kind === 'memory' ? !Array.isArray(parsed) : (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('Invalid auxiliary data');
      const markdown = kind === 'memory' ? memoriesToMarkdown(data) : customInstructionsToMarkdown(data);
      if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('Auxiliary markdown is empty');
      fs.mkdirSync(auxDir, { recursive: true });
      atomicWrite(jsonFile, Buffer.from(canonical, 'utf8'));
      atomicWrite(markdownFile, markdown);
      // Read back what was persisted: a partial write must never be reported as success.
      JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
      if (!fs.readFileSync(markdownFile, 'utf8').trim()) throw new Error('Auxiliary markdown is empty');
      state[kind] = { status: 'updated', hash, bytes, at };
      atomicWriteJson(stateFile, state);
      return { status: 'updated', kind, hash, bytes, path: jsonPath, markdownPath };
    }

    if (status === 'unchanged') {
      let hash = typeof previous.hash === 'string' ? previous.hash : null;
      if (expectedSha !== undefined) {
        if (typeof expectedSha !== 'string' || !expectedSha.trim()) throw new Error('Invalid auxiliary hash');
        if (hash && expectedSha.trim().toLowerCase() !== hash) throw new Error('Auxiliary hash mismatch');
        hash = hash ?? expectedSha.trim().toLowerCase();
      }
      if (data !== undefined && data !== null) {
        const dataHash = canonicalHash(data);
        if (hash && hash !== dataHash) throw new Error('Auxiliary unchanged content mismatch');
        hash = hash ?? dataHash;
      }
      if (!hash) throw new Error('Missing auxiliary data');
      // No writes: the previous JSON/Markdown and state keep their bytes and mtimes.
      return { status: 'unchanged', kind, hash };
    }

    // unsupported / failed: keep the last good JSON and Markdown untouched,
    // record the sanitized reason and leave the old hash in place.
    const sanitized = sanitizeAuxiliaryError(error ?? status);
    state[kind] = {
      status,
      hash: typeof previous.hash === 'string' ? previous.hash : null,
      bytes: Number.isInteger(previous.bytes) ? previous.bytes : null,
      at,
      error: sanitized,
    };
    fs.mkdirSync(auxDir, { recursive: true });
    atomicWriteJson(stateFile, state);
    return { status, kind, error: sanitized };
  }

  /* ---------- offline ZIP export ---------- */

  // Enumerate every durable scope of one account. Only directories whose
  // workspace.json identity matches the requested account are returned; an
  // unreadable or mismatched scope is never exported.
  listScopes(email) {
    if (typeof email !== 'string' || !email.trim()) throw new Error('Missing account identity');
    const workspacesDir = resolveWithin(this.dir, 'accounts', accountKey(email), 'workspaces');
    const ids = [];
    for (const entry of safeReaddir(workspacesDir)) {
      if (!entry.isDirectory() || !SAFE.test(entry.name)) continue;
      try {
        const stored = readJson(resolveWithin(workspacesDir, entry.name, 'workspace.json'));
        if (stored && stored.workspaceId === entry.name
          && String(stored.email ?? '').trim().toLowerCase() === email.trim().toLowerCase()) ids.push(entry.name);
      } catch { /* a scope without readable identity is not exported */ }
    }
    ids.sort();
    if (!ids.length) throw new Error('No repository scopes to export');
    return ids;
  }

  // Offline export: one legacy-compatible ZIP per scope, built only from the
  // durable repository. Scopes are never merged and no network request is made.
  exportZip({ email, workspaceId } = {}) {
    if (typeof email !== 'string' || !email.trim()) throw new Error('Missing account identity');
    if (!fs.existsSync(resolveWithin(this.dir, 'schema.json'))) throw new Error('Repository is not initialized');
    const ids = workspaceId === undefined || workspaceId === null ? this.listScopes(email) : [segment(workspaceId)];
    const exportsDir = resolveWithin(this.root, 'exports');
    fs.mkdirSync(exportsDir, { recursive: true });
    return { exports: ids.map(id => this.exportScopeZip({ email: email.trim(), workspaceId: id, exportsDir })) };
  }

  exportScopeZip({ email, workspaceId, exportsDir }) {
    const scope = this.scope(email, workspaceId);
    const exportedAt = new Date().toISOString();
    const entries = new Map();
    const missing = [];
    const corrupt = [];
    const unverified = [];
    const cloudMissing = [];
    const conversations = [];
    const convRoot = resolveWithin(scope.dir, 'conversations');
    const files = this.readFiles(scope);

    const add = (name, data) => {
      if (!zipEntryNameSafe(name)) throw new Error('Unsafe export path');
      entries.set(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
    };
    // Conversation ids are unique, but two titles can still collide on the
    // date+slug+id8 filename. Keep entries deterministic and unique.
    const unique = (name) => {
      if (!entries.has(name)) return name;
      const stem = name.replace(/\.md$/i, '');
      for (let i = 2; ; i += 1) {
        const candidate = `${stem}-${i}.md`;
        if (!entries.has(candidate)) return candidate;
      }
    };

    // Read every raw snapshot and verify it against the recorded hash before it
    // can become part of the export. Invalid or missing bytes are reported and
    // omitted, never silently claimed as exported.
    const ids = safeReaddir(convRoot)
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && SAFE.test(entry.name))
      .map(entry => entry.name)
      .sort();
    for (const id of ids) {
      let rawBytes;
      try { rawBytes = fs.readFileSync(resolveWithin(convRoot, id, 'raw.json')); }
      catch { missing.push({ kind: 'conversation', id, reason: 'raw-missing' }); continue; }
      let raw;
      try { raw = JSON.parse(rawBytes.toString('utf8').replace(/^\uFEFF/, '')); }
      catch { corrupt.push({ kind: 'conversation', id, reason: 'raw-invalid' }); continue; }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.mapping || typeof raw.mapping !== 'object'
        || (raw.conversation_id ?? raw.id) !== id) {
        corrupt.push({ kind: 'conversation', id, reason: 'raw-invalid' });
        continue;
      }
      const meta = this.readMetaInScope(scope, id);
      const expected = typeof meta?.snapshot?.sha256 === 'string' ? meta.snapshot.sha256 : null;
      const digest = sha256(rawBytes);
      const snapshotValid = meta?.snapshot?.valid === true && expected !== null;
      if (snapshotValid && digest !== expected) { corrupt.push({ kind: 'conversation', id, reason: 'raw-hash-mismatch' }); continue; }
      // An unverified snapshot is reported and omitted: the offline export
      // contract is "verified bytes only", never a partial/unverified body.
      if (!snapshotValid) { unverified.push({ kind: 'conversation', id, reason: meta ? 'snapshot-unverified' : 'metadata-missing' }); continue; }
      if (meta?.cloudMissing !== null && meta?.cloudMissing !== undefined) cloudMissing.push(id);
      conversations.push({ id, raw, meta, digest });
    }

    // Only attachments referenced by an exported conversation are candidates;
    // each byte is re-read and re-hashed against the durable metadata.
    const includedFiles = new Map();
    const referenced = new Set();
    for (const conversation of conversations) {
      let refs = [];
      try { refs = extractFileReferences(conversation.raw) ?? []; } catch { refs = []; }
      conversation.refs = refs.filter(ref => ref && typeof ref.fileId === 'string' && SAFE.test(ref.fileId));
      for (const ref of conversation.refs) referenced.add(ref.fileId);
    }
    const readVerified = (entry) => {
      if (!entry || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !Number.isInteger(entry.bytes)) return null;
      let file;
      try { file = resolveWithin(scope.dir, entry.path); } catch { return null; }
      let data;
      try { data = fs.readFileSync(file); } catch { return null; }
      return data.length === entry.bytes && sha256(data) === entry.sha256 ? data : null;
    };
    for (const fileId of [...referenced].sort()) {
      const entry = files[fileId];
      if (!entry) { missing.push({ kind: 'attachment', id: fileId, reason: 'not-in-repository' }); continue; }
      const state = this.fileState(scope.dir, entry);
      if (state === 'valid') {
        const data = readVerified(entry);
        if (!data) { corrupt.push({ kind: 'attachment', id: fileId, reason: 'hash-or-size-mismatch' }); continue; }
        const name = attachmentExportName(fileId, entry);
        includedFiles.set(fileId, name);
        add(`files/${name}`, data);
      } else if (state === 'unverified') {
        // Provenance is unproven (e.g. rebuilt from disk): report, never export.
        unverified.push({ kind: 'attachment', id: fileId, reason: 'provenance-unverified' });
      } else if (state === 'corrupt') corrupt.push({ kind: 'attachment', id: fileId, reason: 'hash-or-size-mismatch' });
      else if (state === 'failed') missing.push({ kind: 'attachment', id: fileId, reason: 'download-failed' });
      else if (state === 'unavailable') missing.push({ kind: 'attachment', id: fileId, reason: 'permanently-unavailable' });
      else missing.push({ kind: 'attachment', id: fileId, reason: 'file-missing' });
    }

    // Markdown is re-derived from the durable raw so all branches are kept and
    // every relative link targets a file this ZIP actually contains. Image
    // links whose bytes are missing become explicit text instead of dangling.
    const fileExtMap = new Map();
    for (const [fileId, name] of includedFiles) {
      const ext = path.posix.extname(name);
      if (/^\.[a-zA-Z0-9]{1,16}$/.test(ext)) fileExtMap.set(fileId, ext);
    }
    const indexEntries = [];
    for (const conversation of conversations) {
      const { raw, meta } = conversation;
      const listing = meta?.listing && typeof meta.listing === 'object' ? meta.listing : {};
      const projectName = typeof listing.projectName === 'string' && listing.projectName ? listing.projectName : undefined;
      const archived = listing.archived === true || raw.is_archived === true;
      const pathInfo = markdownExportPath(raw, { projectName, archived });
      let content;
      try {
        content = conversationToMarkdown(raw, {
          includeAllBranches: true,
          fileExtMap,
          filesRelPath: pathInfo.filesRelPath,
          projectName: pathInfo.projectName,
        });
      } catch {
        corrupt.push({ kind: 'markdown', id: conversation.id, reason: 'markdown-derivation-failed' });
        continue;
      }
      const links = [];
      for (const ref of conversation.refs) {
        const name = includedFiles.get(ref.fileId);
        if (!name) {
          content = content.split(`![image](${pathInfo.filesRelPath}/${ref.fileId})`)
            .join(`*[image ${ref.fileId} unavailable in this offline export]*`);
          continue;
        }
        const local = path.posix.relative(path.posix.dirname(pathInfo.path), `files/${name}`);
        // Sandbox download links (`sandbox:/mnt/data/x.csv`) cannot resolve from
        // a ZIP; point them at the exported attachment instead.
        const sandboxPath = typeof ref.metadata?.sandboxPath === 'string' ? ref.metadata.sandboxPath : null;
        if (sandboxPath) content = content.split(`sandbox:${sandboxPath}`).join(local);
        const label = String(ref.metadata?.name ?? ref.metadata?.fileName ?? ref.fileId).replace(/[\[\]]/g, '_');
        links.push(`- [${label}](${local})`);
      }
      if (links.length) content += `\n\n## Attachments\n\n${links.join('\n')}\n`;
      const target = unique(pathInfo.path);
      add(target, content);
      indexEntries.push({
        title: raw.title ?? listing.title ?? 'Untitled',
        id: conversation.id,
        path: target,
        createTime: raw.create_time ?? meta?.createTime ?? null,
        updateTime: raw.update_time ?? listing.updateTime ?? null,
        projectName: pathInfo.projectName,
        archived: pathInfo.archived === true,
      });
    }

    add('conversations.json', JSON.stringify(toOpenAIExportFormat(conversations.map(conversation => conversation.raw)), null, 2));
    const projectCount = new Set(indexEntries.map(entry => entry.projectName).filter(Boolean)).size;
    add('INDEX.md', buildExportIndexMarkdown(indexEntries, {
      exportedAt,
      conversationCount: indexEntries.length,
      projectCount,
    }));

    // Auxiliary data is copied only when both JSON and Markdown are readable;
    // an acquisition that claimed success without files is a reported gap.
    const auxiliary = {};
    const auxDir = resolveWithin(scope.dir, 'auxiliary');
    const auxState = readAuxiliaryState(resolveWithin(auxDir, 'state.json'));
    for (const [kind, names] of Object.entries(AUXILIARY_FILES)) {
      const jsonFile = resolveWithin(auxDir, names.json);
      const markdownFile = resolveWithin(auxDir, names.markdown);
      let included = false;
      if (fs.existsSync(jsonFile) && fs.existsSync(markdownFile)) {
        try {
          const jsonBytes = fs.readFileSync(jsonFile);
          const markdownBytes = fs.readFileSync(markdownFile);
          JSON.parse(jsonBytes.toString('utf8').replace(/^\uFEFF/, ''));
          if (markdownBytes.length) {
            add(names.json, jsonBytes);
            add(names.markdown, markdownBytes);
            included = true;
          }
        } catch { /* unreadable auxiliary data is reported, never invented */ }
      }
      if (!included && auxState[kind]?.status === 'updated') missing.push({ kind: 'auxiliary', id: kind, reason: 'auxiliary-files-missing' });
      auxiliary[kind] = { status: auxState[kind]?.status ?? 'not-run', included };
    }

    const state = missing.length || corrupt.length || unverified.length ? 'partial' : 'complete';
    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      kind: 'chatliberate-offline-export',
      generatedBy: 'chatliberate',
      exportedAt,
      scope: { email: scope.email, workspaceId: scope.workspaceId },
      state,
      conversations: conversations.length,
      files: includedFiles.size,
      cloudMissing,
      missing,
      corrupt,
      unverified,
      auxiliary,
    };
    add('manifest.json', JSON.stringify(manifest, null, 2));

    // Sorted entry names plus one shared mtime keep the archive byte-stable for
    // identical content; nothing about the ZIP depends on filesystem order.
    const zippable = {};
    for (const name of [...entries.keys()].sort()) zippable[name] = [entries.get(name), { mtime: exportedAt }];
    const zipBytes = Buffer.from(zipSync(zippable, { level: 6 }));
    const filename = `chatliberate-${scope.workspaceId}-${exportedAt.replace(/[:.]/g, '-')}.zip`;
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(filename)) throw new Error('Unsafe export filename');
    const outPath = resolveWithin(exportsDir, filename);
    atomicWrite(outPath, zipBytes);
    return {
      workspaceId: scope.workspaceId,
      path: outPath,
      state,
      conversations: conversations.length,
      files: includedFiles.size,
      missing: missing.length,
      cloudMissing: cloudMissing.length,
      bytes: zipBytes.length,
    };
  }

  writeReport(runId, report) {
    segment(runId);
    const file = resolveWithin(this.dir, 'reports', `${runId}.json`);
    atomicWriteJson(file, report);
    return file;
  }
}
