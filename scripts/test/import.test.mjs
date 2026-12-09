import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { BackupHost } from '../backup-host.mjs';
import { accountKey } from '../backup-repository.mjs';

const EMAIL = 'fixture@example.invalid';
const CHUNK = 96 * 1024;

function conversation(id, extra = {}) {
  return {
    conversation_id: id,
    title: id,
    create_time: 1700000000,
    update_time: 1700000001,
    current_node: 'a',
    mapping: {
      root: { id: 'root', parent: null, children: ['a'], message: null },
      a: { id: 'a', parent: 'root', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['ANSWER'] } } },
    },
    ...extra,
  };
}

function withAttachments(payload, fileIds) {
  payload.mapping.a.message.metadata = { attachments: fileIds.map(id => ({ id })) };
  return payload;
}

const digest = (data) => createHash('sha256').update(data).digest('hex');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-import-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function enroll(host) {
  host.handle({ op: 'enroll', email: EMAIL, confirmEmail: EMAIL });
}

function scopeDir(root, workspaceId = 'personal') {
  return path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', workspaceId);
}

// Hash every regular file in a tree so tests can prove imported sources were
// read-only. Symlinks are never followed.
function treeHash(base) {
  const hash = createHash('sha256');
  const walk = (dir, relative) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, childRelative); continue; }
      if (!entry.isFile()) continue;
      const data = fs.readFileSync(full);
      hash.update(`${childRelative}\0${data.length}\0`);
      hash.update(data);
    }
  };
  walk(base, '');
  return hash.digest('hex');
}

function writeConversation(host, workspaceId, payload) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const id = payload.conversation_id;
  for (let offset = 0; offset < bytes.length || offset === 0; offset += CHUNK) {
    const chunk = bytes.subarray(offset, offset + CHUNK);
    host.handle({ op: 'chunk', workspaceId, kind: 'conversation', id, data: chunk.toString('base64'), offset, last: offset + CHUNK >= bytes.length });
  }
  return { sha256: digest(bytes), bytes: bytes.length };
}

function writeRun(root, {
  runId,
  email = EMAIL,
  state = 'complete',
  workspaceId = 'personal',
  conversations = [],
  files = [],
  orphans = [],
  verificationState = 'complete',
  indexTitles = {},
  // When false the index is left out of the run entirely.
  withIndex = true,
} = {}) {
  const runDir = path.join(root, 'runs', runId);
  const wsDir = path.join(runDir, workspaceId);
  fs.mkdirSync(path.join(wsDir, 'raw'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'files'), { recursive: true });
  const fileEntries = {};
  for (const file of files) {
    fs.writeFileSync(path.join(wsDir, 'files', file.name), file.data);
    fileEntries[file.id] = { path: `files/${file.name}`, bytes: file.data.length, sha256: digest(file.data) };
  }
  for (const orphan of orphans) fs.writeFileSync(path.join(wsDir, 'files', orphan.name), orphan.data);
  const index = [];
  for (const entry of conversations) {
    fs.writeFileSync(path.join(wsDir, 'raw', `${entry.id}.json`), JSON.stringify(entry.payload));
    if (withIndex) index.push({ id: entry.id, title: indexTitles[entry.id] ?? entry.payload.title, update_time: entry.payload.update_time });
  }
  if (withIndex) fs.writeFileSync(path.join(wsDir, 'conversation-index.json'), JSON.stringify(index));
  fs.writeFileSync(path.join(wsDir, 'verification.json'), JSON.stringify({
    state: verificationState,
    files: fileEntries,
    missingFiles: [],
    conversationCount: conversations.length,
  }));
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({
    state,
    email,
    accounts: [{ id: workspaceId, name: 'Personal' }],
    workspaces: [{ id: workspaceId }],
    startedAt: '2024-01-01T00:00:00.000Z',
    finishedAt: '2024-01-01T00:01:00.000Z',
  }));
  return runDir;
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('complete legacy run imports raw, verified attachment and trusted freshness without touching sources', async t => {
  const root = tempRoot(t);
  const payload = withAttachments(conversation('conv-a', { title: 'Conversation A', update_time: 1700001000 }), ['file-a']);
  const runDir = writeRun(root, {
    runId: 'run-1',
    conversations: [{ id: 'conv-a', payload }],
    files: [{ id: 'file-a', name: 'file-a.txt', data: Buffer.from('attachment-a') }],
    orphans: [{ name: 'file-orphan.bin', data: Buffer.from('orphan-bytes') }],
  });
  const sourceBefore = treeHash(runDir);
  const host = new BackupHost(root);
  enroll(host);

  const result = host.handle({ op: 'repo-import', email: EMAIL });
  assert.equal(result.imported, 1);
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.quarantine, []);

  const conversations = path.join(scopeDir(root), 'conversations', 'conv-a');
  assert.equal(fs.existsSync(path.join(conversations, 'raw.json')), true);
  assert.equal(fs.existsSync(path.join(conversations, 'meta.json')), true);
  const meta = readJsonFile(path.join(conversations, 'meta.json'));
  assert.equal(meta.snapshot.valid, true);
  assert.equal(meta.freshness.trusted, true);
  assert.equal(meta.importedFrom.kind, 'run');
  assert.equal(meta.importedFrom.source, 'runs/run-1');
  assert.equal(meta.listing.updateTime, 1700001000);
  assert.equal(meta.listing.title, 'Conversation A');
  assert.equal(meta.cloudMissing, null);

  const inventory = host.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  assert.equal(inventory.items.length, 1);
  assert.equal(inventory.items[0].attachments.valid, 1);
  assert.equal(inventory.items[0].freshnessTrusted, true);

  assert.equal(fs.existsSync(path.join(runDir, 'personal', 'files', 'file-orphan.bin')), true, 'orphan source file must remain');
  assert.equal(treeHash(runDir), sourceBefore, 'source hashes must not change');

  const ledgerFile = path.join(root, 'repository', 'imports', 'ledger.json');
  const ledgerBefore = readJsonFile(ledgerFile);
  assert.equal(ledgerBefore.sources['runs/run-1'].status, 'complete');

  // A second import must be a deterministic no-op: no duplicate entries and no
  // source mutation.
  const second = host.handle({ op: 'repo-import', email: EMAIL });
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 1);
  assert.equal(fs.readdirSync(path.join(scopeDir(root), 'conversations')).length, 1);
  const ledgerAfter = readJsonFile(ledgerFile);
  assert.equal(ledgerAfter.sources['runs/run-1'].fingerprint, ledgerBefore.sources['runs/run-1'].fingerprint);
  assert.equal(ledgerAfter.sources['runs/run-1'].status, 'complete');
  assert.equal(treeHash(runDir), sourceBefore);
  assert.equal(new BackupHost(root).handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' }).items.length, 1);
});

test('newest valid version wins, partial imports are untrusted and unknown identity is quarantined', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);

  // Seed a newer, valid repository snapshot through the normal host flow.
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  const newer = conversation('conflict', { title: 'Newer Title', update_time: 1700002000 });
  host.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'conflict', summary: { updateTime: 1700002000, title: 'Newer Title' }, ...writeConversation(host, 'personal', newer) });
  host.handle({ op: 'workspace-finish', workspaceId: 'personal', errors: [] });
  host.handle({ op: 'run-finish' });
  const seededMeta = readJsonFile(path.join(scopeDir(root), 'conversations', 'conflict', 'meta.json'));
  const seededRaw = fs.readFileSync(path.join(scopeDir(root), 'conversations', 'conflict', 'raw.json'));

  // Legacy run 1 carries an older version of the same conversation.
  writeRun(root, {
    runId: 'run-older',
    conversations: [{ id: 'conflict', payload: conversation('conflict', { title: 'Older Title', update_time: 1700001000 }) }],
  });
  // Legacy run 2 is partial and references an attachment that is not on disk.
  writeRun(root, {
    runId: 'run-partial',
    state: 'partial',
    verificationState: 'partial',
    conversations: [{ id: 'partial-one', payload: withAttachments(conversation('partial-one', { title: 'Partial One', update_time: 1700004000 }), ['file-missing']) }],
  });
  // Legacy run 3 belongs to a different account.
  writeRun(root, {
    runId: 'run-foreign',
    email: 'other@example.invalid',
    conversations: [{ id: 'foreign-conv', payload: conversation('foreign-conv', { title: 'Foreign', update_time: 1700005000 }) }],
  });

  const result = host.handle({ op: 'repo-import', email: EMAIL });
  assert.equal(result.imported, 1);
  assert.ok(result.skipped >= 1);
  assert.deepEqual(result.quarantine, [{ source: 'runs/run-foreign', reason: 'identity-mismatch' }]);

  const conflictRaw = fs.readFileSync(path.join(scopeDir(root), 'conversations', 'conflict', 'raw.json'));
  assert.deepEqual(conflictRaw, seededRaw, 'older legacy version must not overwrite a newer snapshot');
  const conflictMeta = readJsonFile(path.join(scopeDir(root), 'conversations', 'conflict', 'meta.json'));
  assert.equal(conflictMeta.title, 'Newer Title');
  assert.equal(conflictMeta.updateTime, 1700002000);
  assert.deepEqual(conflictMeta.snapshot, seededMeta.snapshot);

  const partialMeta = readJsonFile(path.join(scopeDir(root), 'conversations', 'partial-one', 'meta.json'));
  assert.equal(partialMeta.snapshot.valid, true);
  assert.equal(partialMeta.freshness.trusted, false);
  assert.equal(partialMeta.freshness.reason, 'legacy-partial');
  const partialItem = host.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' }).items.find(item => item.id === 'partial-one');
  assert.ok(partialItem.attachments.missing >= 1);
  assert.equal(fs.existsSync(path.join(root, 'runs', 'run-partial', 'personal', 'raw', 'partial-one.json')), true);

  assert.equal(fs.existsSync(path.join(scopeDir(root), 'conversations', 'foreign-conv')), false, 'foreign identity must never be written');
});

test('legacy ZIP import is identity-scoped, unverified, idempotent and rejects unsafe entries', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  const importsDir = path.join(root, 'repository', 'imports');
  fs.mkdirSync(importsDir, { recursive: true });

  const zipConversation = (id, updateTime, attachment) => {
    const payload = conversation(id, { title: `${id} title`, update_time: updateTime });
    return attachment ? withAttachments(payload, [attachment]) : payload;
  };
  const manifest = (email = EMAIL, workspaceId = 'personal') => strToU8(JSON.stringify({ email, workspaceId }));

  const legacyZip = zipSync({
    'conversations.json': strToU8(JSON.stringify([zipConversation('zip-conv', 1700003000, 'file-z')])),
    'files/file-z.txt': strToU8('zip-attachment'),
    'manifest.json': manifest(),
  });
  const legacyFile = path.join(importsDir, 'legacy.zip');
  fs.writeFileSync(legacyFile, legacyZip);
  const legacyHash = digest(fs.readFileSync(legacyFile));

  const noIdentityFile = path.join(importsDir, 'no-id.zip');
  fs.writeFileSync(noIdentityFile, zipSync({ 'conversations.json': strToU8(JSON.stringify([zipConversation('noid-conv', 1700003100)])) }));

  const mappedFile = path.join(importsDir, 'mapped.zip');
  fs.writeFileSync(mappedFile, zipSync({ 'conversations.json': strToU8(JSON.stringify([zipConversation('mapped-conv', 1700003200)])) }));

  const unsafeFile = path.join(importsDir, 'unsafe.zip');
  fs.writeFileSync(unsafeFile, zipSync({
    'conversations.json': strToU8(JSON.stringify([zipConversation('unsafe-conv', 1700003300)])),
    'manifest.json': manifest(),
    '../escape.txt': strToU8('escape'),
  }));
  const unsafeHash = digest(fs.readFileSync(unsafeFile));

  const first = host.handle({ op: 'repo-import', email: EMAIL });
  assert.equal(first.imported, 1);
  assert.ok(first.quarantine.some(item => item.source === 'repository/imports/no-id.zip' && item.reason === 'unknown-identity'));
  assert.ok(first.quarantine.some(item => item.source === 'repository/imports/mapped.zip' && item.reason === 'unknown-identity'));
  assert.ok(first.quarantine.some(item => item.source === 'repository/imports/unsafe.zip' && item.reason === 'unsafe-zip-entry'));

  const zipMeta = readJsonFile(path.join(scopeDir(root), 'conversations', 'zip-conv', 'meta.json'));
  assert.equal(zipMeta.snapshot.valid, true);
  assert.equal(zipMeta.freshness.trusted, false);
  assert.equal(zipMeta.freshness.reason, 'legacy-zip');
  assert.equal(zipMeta.importedFrom.kind, 'zip');
  const filesState = readJsonFile(path.join(scopeDir(root), 'files.json'));
  assert.equal(filesState.files['file-z'].state, 'unverified');
  assert.equal(fs.existsSync(path.join(scopeDir(root), 'files', 'file-z.txt')), true);
  assert.equal(fs.existsSync(path.join(scopeDir(root), 'conversations', 'noid-conv')), false);
  assert.equal(fs.existsSync(path.join(scopeDir(root), 'conversations', 'unsafe-conv')), false);
  assert.equal(fs.existsSync(path.join(root, 'escape.txt')), false, 'traversal entry must not write outside the root');
  assert.equal(fs.existsSync(path.join(path.dirname(root), 'escape.txt')), false);
  assert.equal(digest(fs.readFileSync(legacyFile)), legacyHash, 'source ZIP must not change');
  assert.equal(digest(fs.readFileSync(unsafeFile)), unsafeHash, 'quarantined ZIP must not change');

  // A rerun must not duplicate the imported ZIP conversation.
  const rerun = host.handle({ op: 'repo-import', email: EMAIL });
  assert.equal(rerun.imported, 0);
  assert.equal(new BackupHost(root).handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' }).items.filter(item => item.id === 'zip-conv').length, 1);

  // An explicit mapping supplies the missing identity for a trusted-account ZIP.
  const mapped = host.handle({ op: 'repo-import', email: EMAIL, zipMappings: [{ file: 'mapped.zip', email: EMAIL, workspaceId: 'personal' }] });
  assert.equal(mapped.imported, 1);
  const mappedMeta = readJsonFile(path.join(scopeDir(root), 'conversations', 'mapped-conv', 'meta.json'));
  assert.equal(mappedMeta.freshness.trusted, false);
  assert.equal(mappedMeta.freshness.reason, 'legacy-zip');
});

test('interrupted import is idempotent and completes on rerun without duplicating durable data', async t => {
  const root = tempRoot(t);
  const payload = conversation('crashy', { title: 'Crashy', update_time: 1700006000 });
  payload.mapping.a.message.metadata = { attachments: [{ id: 'file-crash' }] };
  const runDir = writeRun(root, {
    runId: 'run-crash',
    conversations: [{ id: 'crashy', payload }],
    files: [{ id: 'file-crash', name: 'file-crash.txt', data: Buffer.from('crash-attachment') }],
  });
  const sourceBefore = treeHash(runDir);
  const faults = { beforeCatalogWrite: () => { throw new Error('simulated catalog failure'); } };
  const host = new BackupHost(root, { repositoryFaults: faults });
  enroll(host);

  assert.throws(() => host.handle({ op: 'repo-import', email: EMAIL }), /simulated catalog failure/);
  assert.equal(fs.existsSync(path.join(root, 'backup.lock')), false, 'failed import must release the lock');

  delete faults.beforeCatalogWrite;
  const result = host.handle({ op: 'repo-import', email: EMAIL });
  // The failed transaction may have restored the complete pair before the
  // catalog write failed, so either the rerun imports it or recognizes it.
  assert.equal(result.imported + result.skipped, 1);

  const conversationDir = path.join(scopeDir(root), 'conversations', 'crashy');
  assert.deepEqual(fs.readdirSync(conversationDir).sort(), ['meta.json', 'raw.json'], 'no duplicate raw/meta or leftover stage files');
  const catalog = readJsonFile(path.join(scopeDir(root), 'catalog.json'));
  assert.equal(catalog.conversations.crashy.id, 'crashy');
  assert.equal(Object.keys(catalog.conversations).filter(id => id === 'crashy').length, 1);
  const ledger = readJsonFile(path.join(root, 'repository', 'imports', 'ledger.json'));
  assert.equal(ledger.sources['runs/run-crash'].status, 'complete');
  assert.equal(treeHash(runDir), sourceBefore, 'source must remain unchanged across the retry');
});

test('the first repository initialization imports a valid legacy run automatically and read-only', async t => {
  const root = tempRoot(t);
  writeRun(root, {
    runId: 'run-first',
    conversations: [{ id: 'legacy-first', payload: conversation('legacy-first', { title: 'Legacy First', update_time: 1700001000 }) }],
    files: [{ id: 'file-first', name: 'file-first.txt', data: Buffer.from('legacy-bytes') }],
  });
  const runDir = path.join(root, 'runs', 'run-first');
  const sourceBefore = treeHash(runDir);
  const host = new BackupHost(root);
  enroll(host);

  const started = host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }], trigger: 'manual' });
  assert.equal(started.scopes.length, 1, 'the new backup still opens its scopes');
  assert.equal(fs.existsSync(path.join(scopeDir(root), 'conversations', 'legacy-first', 'raw.json')), true, 'first run imports before opening scopes');
  const ledger = readJsonFile(path.join(root, 'repository', 'imports', 'ledger.json'));
  assert.equal(ledger.sources['runs/run-first'].status, 'complete');
  assert.equal(treeHash(runDir), sourceBefore, 'the legacy source stays read-only');
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('a broken legacy source cannot block the first repository initialization', async t => {
  const root = tempRoot(t);
  // A run without a manifest is unreadable: the importer must quarantine it and
  // the new backup must still start.
  const brokenDir = path.join(root, 'runs', 'run-broken');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{not json');
  const host = new BackupHost(root);
  enroll(host);
  const started = host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }], trigger: 'manual' });
  assert.equal(started.scopes.length, 1);
  assert.equal(fs.existsSync(path.join(root, 'repository', 'schema.json')), true);
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('the first run imports only the latest-success run and defers the rest untouched', async t => {
  const root = tempRoot(t);
  writeRun(root, {
    runId: 'run-000-reference',
    conversations: [{ id: 'referenced', payload: conversation('referenced', { title: 'Referenced', update_time: 1700001000 }) }],
  });
  // A large history: every other run is unreadable on purpose, so any full scan
  // would quarantine 40 sources. The bounded import must never open them.
  for (let i = 1; i <= 40; i += 1) {
    const name = `run-${String(i).padStart(3, '0')}-broken`;
    fs.mkdirSync(path.join(root, 'runs', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'runs', name, 'manifest.json'), '{not json');
  }
  // The pointer names the oldest run, so a newest-run fallback cannot explain a pass.
  fs.writeFileSync(path.join(root, 'latest-success.json'), JSON.stringify({ runDir: path.join(root, 'runs', 'run-000-reference'), finishedAt: '2024-01-01T00:00:00.000Z' }));
  const host = new BackupHost(root);
  enroll(host);

  const started = host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }], trigger: 'manual' });
  assert.equal(started.scopes.length, 1);
  assert.equal(fs.existsSync(path.join(scopeDir(root), 'conversations', 'referenced', 'raw.json')), true, 'the referenced run is imported');
  const ledger = readJsonFile(path.join(root, 'repository', 'imports', 'ledger.json'));
  assert.deepEqual(Object.keys(ledger.sources), ['runs/run-000-reference'], 'no other run was imported');
  const quarantine = readJsonFile(path.join(root, 'repository', 'imports', 'quarantine.json'));
  assert.deepEqual(quarantine, [], 'deferred runs are never opened or quarantined');
  const log = fs.readFileSync(path.join(root, 'backup.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const auto = log.find(entry => entry.event === 'repository-imported-auto');
  assert.equal(auto.run, 'run-000-reference');
  assert.equal(auto.deferred, 40, 'the deferred history is counted and logged');
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('an explicit import scans every legacy run by default and can be narrowed to specific runs', async t => {
  const root = tempRoot(t);
  for (const [runId, id, updateTime] of [['run-a', 'conv-a', 1700000100], ['run-b', 'conv-b', 1700000200], ['run-c', 'conv-c', 1700000300]]) {
    writeRun(root, { runId, conversations: [{ id, payload: conversation(id, { title: id, update_time: updateTime }) }] });
  }
  const host = new BackupHost(root);
  enroll(host);

  const narrowed = host.handle({ op: 'repo-import', email: EMAIL, runIds: ['run-b'] });
  assert.equal(narrowed.imported, 1);
  assert.equal(narrowed.deferred, 2, 'unselected runs are reported as deferred');
  assert.deepEqual(Object.keys(readJsonFile(path.join(root, 'repository', 'imports', 'ledger.json')).sources), ['runs/run-b']);

  // The default (no selection) is the explicit full migration documented for
  // `repo-import`: every remaining run is scanned.
  const full = host.handle({ op: 'repo-import', email: EMAIL });
  assert.equal(full.imported, 2);
  assert.equal(full.deferred, 0);
  const ledger = readJsonFile(path.join(root, 'repository', 'imports', 'ledger.json'));
  assert.deepEqual(Object.keys(ledger.sources).sort(), ['runs/run-a', 'runs/run-b', 'runs/run-c']);
  assert.equal(fs.existsSync(path.join(scopeDir(root), 'conversations', 'conv-a', 'raw.json')), true);
});
