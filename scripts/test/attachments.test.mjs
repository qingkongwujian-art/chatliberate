import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BackupHost } from '../backup-host.mjs';
import { accountKey } from '../backup-repository.mjs';

// Ticket 05: per-scope attachment dedupe, integrity verification, repair from
// local snapshot refs and independent missing/failed state. Every test drives
// the real host protocol against a throwaway repository root.

const EMAIL = 'fixture@example.invalid';
const CHUNK = 96 * 1024;
const ATTACHMENT_DATA = Buffer.from('attachment payload version one\n');

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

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

function conversationWithAttachment(id, fileId, extra = {}) {
  const payload = conversation(id, extra);
  payload.mapping.a.message = {
    author: { role: 'user' },
    content: { content_type: 'text', parts: ['here is a file'] },
    metadata: { attachments: [{ id: fileId, name: `${fileId}.txt` }] },
  };
  return payload;
}

function listing(id, { title = id, updateTime, archived = false, projectId = null, projectName = null } = {}) {
  return { id, title, update_time: updateTime, create_time: 1700000000, is_archived: archived, _projectId: projectId, _projectName: projectName };
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-attachments-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scopePath(root, workspaceId = 'personal') {
  return path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', workspaceId);
}

function readMeta(root, id, workspaceId = 'personal') {
  return JSON.parse(fs.readFileSync(path.join(scopePath(root, workspaceId), 'conversations', id, 'meta.json'), 'utf8'));
}

function readFiles(root, workspaceId = 'personal') {
  return JSON.parse(fs.readFileSync(path.join(scopePath(root, workspaceId), 'files.json'), 'utf8')).files;
}

function enroll(host) {
  host.handle({ op: 'enroll', email: EMAIL, confirmEmail: EMAIL });
}

function begin(host, accounts = [{ id: 'personal' }]) {
  return host.handle({ op: 'repo-begin', email: EMAIL, accounts, trigger: 'manual' });
}

function page(host, workspaceId, items, { done = false, complete = false } = {}) {
  return host.handle({ op: 'index-page', workspaceId, items, done, complete });
}

function send(host, workspaceId, payload) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const id = payload.conversation_id;
  for (let offset = 0; offset < bytes.length || offset === 0; offset += CHUNK) {
    const chunk = bytes.subarray(offset, offset + CHUNK);
    host.handle({ op: 'chunk', workspaceId, kind: 'conversation', id, data: chunk.toString('base64'), offset, last: offset + CHUNK >= bytes.length });
  }
  return { sha256: sha256(bytes), bytes: bytes.length };
}

function commit(host, workspaceId, payload, summary) {
  const sent = send(host, workspaceId, payload);
  return host.handle({ op: 'conversation-commit', workspaceId, id: payload.conversation_id, summary: summary ?? {}, ...sent });
}

function fileMeta(fileId, data, overrides = {}) {
  return { fileName: `${fileId}.txt`, contentType: 'text/plain', bytes: data.length, sha256: sha256(data), ...overrides };
}

// Transfer one attachment through the real chunk op. `meta` defaults to correct
// size/hash; tests override it to simulate a corrupt transfer.
function sendFile(host, workspaceId, fileId, data, meta = fileMeta(fileId, data)) {
  for (let offset = 0; offset < data.length || offset === 0; offset += CHUNK) {
    const chunk = data.subarray(offset, offset + CHUNK);
    const last = offset + CHUNK >= data.length;
    const result = host.handle({ op: 'chunk', workspaceId, kind: 'file', id: fileId, data: chunk.toString('base64'), offset, last, meta });
    if (last) return result;
  }
  return undefined;
}

function planAll(host, workspaceId) {
  const items = [];
  let offset = 0;
  for (;;) {
    const result = host.handle({ op: 'plan', workspaceId, offset, limit: 200 });
    items.push(...result.items);
    if (result.nextOffset === null) return { items, indexComplete: result.indexComplete };
    offset = result.nextOffset;
  }
}

function refs(host, workspaceId, id) {
  return host.handle({ op: 'conversation-refs', workspaceId, id }).refs;
}

function finish(host, workspaceId, { indexComplete = true, errors = [] } = {}) {
  return host.handle({ op: 'workspace-finish', workspaceId, indexComplete, errors, stats: {} });
}

function publishIndex(host, workspaceId, items) {
  const size = 200;
  for (let offset = 0; offset < items.length; offset += size) {
    const last = offset + size >= items.length;
    page(host, workspaceId, items.slice(offset, offset + size), { done: last, complete: last });
  }
  if (!items.length) page(host, workspaceId, [], { done: true, complete: true });
}

// First healthy run for one conversation + one attachment.
function seedAttachment(root, { id = 'conv-file', fileId = 'file-att', data = ATTACHMENT_DATA } = {}) {
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  publishIndex(host, 'personal', [listing(id, { title: 'File', updateTime: 1700000100 })]);
  const planned = planAll(host, 'personal');
  assert.equal(planned.items.length, 1);
  commit(host, 'personal', conversationWithAttachment(id, fileId, { title: 'File', update_time: 1700000100 }), planned.items[0].summary);
  const transferred = sendFile(host, 'personal', fileId, data);
  assert.equal(transferred.file.state, 'valid');
  const finished = finish(host, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');
  return { host, finished };
}

test('a healthy run stores a verified attachment and an identical second run requests nothing', async t => {
  const root = tempRoot(t);
  const { finished } = seedAttachment(root);
  assert.equal(finished.counts.attachmentsDownloaded, 1);
  assert.equal(finished.counts.attachmentsReused, 0);
  assert.equal(finished.counts.attachmentsFailed, 0);
  assert.equal(finished.counts.requests.attachment, 1);
  assert.equal(readFiles(root)['file-att'].state, 'valid');
  assert.equal(readMeta(root, 'conv-file').snapshot.valid, true);

  const second = new BackupHost(root);
  begin(second);
  assert.deepEqual(refs(second, 'personal', 'conv-file').map(ref => ref.state), ['valid']);
  publishIndex(second, 'personal', [listing('conv-file', { title: 'File', updateTime: 1700000100 })]);
  assert.deepEqual(planAll(second, 'personal').items, [], 'unchanged healthy records must plan nothing');
  const secondFinish = finish(second, 'personal');
  assert.equal(secondFinish.state, 'complete');
  assert.equal(secondFinish.counts.requests.detail, 0);
  assert.equal(secondFinish.counts.requests.attachment, 0);
  assert.equal(secondFinish.counts.attachmentsDownloaded, 0);
  assert.equal(secondFinish.counts.attachmentsReused, 0);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
});

test('a corrupted valid file plans attachment-repair, reports corrupt and is repaired without conversation detail', async t => {
  const root = tempRoot(t);
  seedAttachment(root);
  const entry = readFiles(root)['file-att'];
  const target = path.join(scopePath(root), entry.path);
  // Same length, different bytes: only a hash check can detect this.
  fs.writeFileSync(target, Buffer.from('attachment payload VERSION ONE\n'));
  const corruptedAt = new Date(Date.now() + 5000);
  fs.utimesSync(target, corruptedAt, corruptedAt);

  const second = new BackupHost(root);
  begin(second);
  publishIndex(second, 'personal', [listing('conv-file', { title: 'File', updateTime: 1700000100 })]);
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason, item.fileIds]), [
    ['conv-file', 'attachment-repair', ['file-att']],
  ]);
  const before = refs(second, 'personal', 'conv-file');
  assert.deepEqual(before.map(ref => [ref.fileId, ref.state]), [['file-att', 'corrupt']]);

  const repaired = sendFile(second, 'personal', 'file-att', ATTACHMENT_DATA);
  assert.equal(repaired.reused, false);
  assert.equal(repaired.file.state, 'valid');
  assert.deepEqual(refs(second, 'personal', 'conv-file').map(ref => ref.state), ['valid']);
  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.requests.detail, 0, 'attachment repair must not request conversation detail');
  assert.equal(finished.counts.attachmentsDownloaded, 1);
  assert.equal(finished.counts.deferred, 0);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
  assert.deepEqual(fs.readFileSync(target), ATTACHMENT_DATA);
  assert.equal(readMeta(root, 'conv-file').snapshot.valid, true);
});

test('missing and failed attachments are independent of the raw snapshot and retried next run', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  publishIndex(host, 'personal', [listing('conv-file', { title: 'File', updateTime: 1700000100 })]);
  const planned = planAll(host, 'personal');
  commit(host, 'personal', conversationWithAttachment('conv-file', 'file-att', { title: 'File', update_time: 1700000100 }), planned.items[0].summary);
  // No attachment transfer: the conversation body is committed and valid, but
  // the run is partial because a referenced attachment is still missing; the
  // next run plans only the attachment repair.
  const firstFinish = finish(host, 'personal');
  assert.equal(firstFinish.state, 'partial');
  assert.equal(firstFinish.counts.deferred, 1);
  assert.equal(firstFinish.counts.attachmentsDownloaded, 0);
  assert.equal(firstFinish.counts.attachmentsFailed, 0);
  assert.equal(host.handle({ op: 'run-finish' }).state, 'partial');
  assert.equal(fs.existsSync(path.join(root, 'latest-success.json')), false, 'a missing attachment blocks latest-success');
  assert.equal(readMeta(root, 'conv-file').snapshot.valid, true);
  assert.equal(fs.existsSync(path.join(scopePath(root), 'conversations', 'conv-file', 'raw.json')), true);
  assert.equal(readMeta(root, 'conv-file').freshness.trusted, true);

  const second = new BackupHost(root);
  begin(second);
  assert.deepEqual(refs(second, 'personal', 'conv-file').map(ref => ref.state), ['missing']);
  publishIndex(second, 'personal', [listing('conv-file', { title: 'File', updateTime: 1700000100 })]);
  const repairPlan = planAll(second, 'personal');
  assert.deepEqual(repairPlan.items.map(item => [item.id, item.reason]), [['conv-file', 'attachment-repair']]);

  // A transfer whose bytes disagree with the supplied hash is recorded as a
  // failed attachment; it must not write bytes or downgrade the raw snapshot.
  const failed = sendFile(second, 'personal', 'file-att', ATTACHMENT_DATA, fileMeta('file-att', ATTACHMENT_DATA, { sha256: '0'.repeat(64) }));
  assert.equal(failed.state, 'failed');
  assert.equal(readFiles(root)['file-att'].state, 'failed');
  assert.equal(readMeta(root, 'conv-file').snapshot.valid, true);
  assert.deepEqual(refs(second, 'personal', 'conv-file').map(ref => ref.state), ['failed']);
  assert.equal(fs.existsSync(path.join(scopePath(root), 'files', 'file-att.txt')), false);

  // Retrying only the failed file repairs it; no conversation detail is fetched.
  const repaired = sendFile(second, 'personal', 'file-att', ATTACHMENT_DATA);
  assert.equal(repaired.file.state, 'valid');
  const secondFinish = finish(second, 'personal');
  assert.equal(secondFinish.state, 'complete');
  assert.equal(secondFinish.counts.requests.detail, 0);
  assert.equal(secondFinish.counts.attachmentsFailed, 1);
  assert.equal(secondFinish.counts.attachmentsDownloaded, 1);
  assert.equal(readMeta(root, 'conv-file').snapshot.valid, true);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
});

test('the same file id in two workspaces stays isolated', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host, [{ id: 'personal' }, { id: 'team' }]);
  const personalData = Buffer.from('personal workspace bytes');
  const teamData = Buffer.from('team workspace bytes');

  for (const [workspaceId, id, data] of [
    ['personal', 'conv-personal', personalData],
    ['team', 'conv-team', teamData],
  ]) {
    publishIndex(host, workspaceId, [listing(id, { title: id, updateTime: 1700000100 })]);
    const planned = planAll(host, workspaceId);
    commit(host, workspaceId, conversationWithAttachment(id, 'same-file', { title: id, update_time: 1700000100 }), planned.items[0].summary);
    const transferred = sendFile(host, workspaceId, 'same-file', data);
    assert.equal(transferred.file.state, 'valid');
    assert.equal(finish(host, workspaceId).state, 'complete');
  }
  assert.deepEqual(refs(host, 'personal', 'conv-personal').map(ref => ref.state), ['valid']);
  assert.deepEqual(refs(host, 'team', 'conv-team').map(ref => ref.state), ['valid']);
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const personalEntry = readFiles(root, 'personal')['same-file'];
  const teamEntry = readFiles(root, 'team')['same-file'];
  assert.notEqual(personalEntry.path, null);
  assert.equal(personalEntry.bytes, personalData.length);
  assert.equal(teamEntry.bytes, teamData.length);
  assert.notEqual(personalEntry.sha256, teamEntry.sha256);
  assert.deepEqual(fs.readFileSync(path.join(scopePath(root, 'personal'), personalEntry.path)), personalData);
  assert.deepEqual(fs.readFileSync(path.join(scopePath(root, 'team'), teamEntry.path)), teamData);
});

test('a same-hash healthy file is reused, not rewritten, and orphans are never deleted', async t => {
  const root = tempRoot(t);
  seedAttachment(root);
  const entry = readFiles(root)['file-att'];
  const target = path.join(scopePath(root), entry.path);
  const contentBefore = fs.readFileSync(target);
  const statBefore = fs.statSync(target);

  const second = new BackupHost(root);
  begin(second);
  publishIndex(second, 'personal', [listing('conv-file', { title: 'File renamed', updateTime: 1700000200 })]);
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]), [['conv-file', 'changed']]);
  commit(second, 'personal', conversationWithAttachment('conv-file', 'file-att', { title: 'File renamed', update_time: 1700000200 }), planned.items[0].summary);

  // The client re-downloads the attachment after a changed detail; the host
  // recognizes the identical healthy bytes and reuses them.
  const reused = sendFile(second, 'personal', 'file-att', ATTACHMENT_DATA);
  assert.equal(reused.reused, true);
  assert.equal(reused.file.state, 'valid');
  assert.deepEqual(fs.readFileSync(target), contentBefore);
  assert.equal(fs.statSync(target).mtimeMs, statBefore.mtimeMs, 'reused bytes must not be rewritten');
  assert.deepEqual(refs(second, 'personal', 'conv-file').map(ref => ref.state), ['valid']);

  // The conversation no longer references the file: the orphan stays on disk.
  commit(second, 'personal', conversation('conv-file', { title: 'File renamed', update_time: 1700000300 }), { ...planned.items[0].summary, updateTime: 1700000300, title: 'File renamed' });
  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
  assert.equal(fs.existsSync(target), true, 'orphaned attachments must be retained');
  assert.equal(readFiles(root)['file-att'].state, 'valid');
});
