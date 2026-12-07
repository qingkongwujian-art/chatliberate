import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BackupHost } from '../backup-host.mjs';
import { accountKey, listingHash } from '../backup-repository.mjs';

// Ticket 04: incremental index reconciliation. Every test drives the real host
// protocol (index-page / plan / conversation-commit / workspace-finish /
// run-finish) against a throwaway repository root.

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

function conversationWithAttachment(id, fileId, extra = {}) {
  const payload = conversation(id, extra);
  payload.mapping.a.message = {
    author: { role: 'user' },
    content: { content_type: 'text', parts: ['here is a file'] },
    metadata: { attachments: [{ id: fileId, name: 'a.txt' }] },
  };
  return payload;
}

// One normalized-looking cloud listing entry (snake_case aliases included so the
// normalizer is exercised, not bypassed).
function listing(id, { title = id, updateTime, archived = false, projectId = null, projectName = null } = {}) {
  return { id, title, update_time: updateTime, create_time: 1700000000, is_archived: archived, _projectId: projectId, _projectName: projectName };
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-incremental-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scopePath(root, workspaceId = 'personal') {
  return path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', workspaceId);
}

function readMeta(root, id, workspaceId = 'personal') {
  return JSON.parse(fs.readFileSync(path.join(scopePath(root, workspaceId), 'conversations', id, 'meta.json'), 'utf8'));
}

function enroll(host) {
  host.handle({ op: 'enroll', email: EMAIL, confirmEmail: EMAIL });
}

function begin(host, options, accounts = [{ id: 'personal' }]) {
  const message = { op: 'repo-begin', email: EMAIL, accounts, trigger: 'manual' };
  if (options !== undefined) message.options = options;
  return host.handle(message);
}

function page(host, workspaceId, items, { done = false, complete = false, errors } = {}) {
  const message = { op: 'index-page', workspaceId, items, done, complete };
  if (errors !== undefined) message.errors = errors;
  return host.handle(message);
}

function send(host, workspaceId, payload) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const id = payload.conversation_id;
  for (let offset = 0; offset < bytes.length || offset === 0; offset += CHUNK) {
    const chunk = bytes.subarray(offset, offset + CHUNK);
    host.handle({ op: 'chunk', workspaceId, kind: 'conversation', id, data: chunk.toString('base64'), offset, last: offset + CHUNK >= bytes.length });
  }
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

function commit(host, workspaceId, payload, summary) {
  const sent = send(host, workspaceId, payload);
  return host.handle({ op: 'conversation-commit', workspaceId, id: payload.conversation_id, summary: summary ?? {}, ...sent });
}

function planAll(host, workspaceId) {
  const items = [];
  let offset = 0;
  for (;;) {
    const result = host.handle({ op: 'plan', workspaceId, offset, limit: 200 });
    assert.ok(JSON.stringify(result).length < 900 * 1024, 'plan response must stay under the native response limit');
    items.push(...result.items);
    if (result.nextOffset === null) return { items, indexComplete: result.indexComplete };
    offset = result.nextOffset;
  }
}

function finish(host, workspaceId, { indexComplete = true, errors = [] } = {}) {
  return host.handle({ op: 'workspace-finish', workspaceId, indexComplete, errors, stats: {} });
}

// Full pass: publish the index (one page unless paged), plan, fetch every
// actionable conversation, finish the workspace.
function run(host, workspaceId, indexItems, payloads = new Map()) {
  const size = 200;
  for (let offset = 0; offset < indexItems.length; offset += size) {
    const last = offset + size >= indexItems.length;
    page(host, workspaceId, indexItems.slice(offset, offset + size), { done: last, complete: last });
  }
  if (!indexItems.length) page(host, workspaceId, [], { done: true, complete: true });
  const plan = planAll(host, workspaceId);
  for (const item of plan.items) {
    if (!payloads.has(item.id)) continue;
    commit(host, workspaceId, payloads.get(item.id), item.summary);
  }
  return { plan, finish: finish(host, workspaceId) };
}

test('first run commits the whole index and a second identical run needs no detail requests', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  const started = begin(host, {}, [{ id: 'personal' }, { id: 'team' }]);
  assert.equal(started.scopes.length, 2);

  const items = [
    listing('conv-a', { title: 'A', updateTime: 1700000100 }),
    listing('conv-b', { title: 'B', updateTime: 1700000200, archived: true }),
    listing('conv-c', { title: 'C', updateTime: 1700000300, projectId: 'g-1', projectName: 'Project One' }),
    listing('conv-d', { title: 'D', updateTime: 1700000400 }),
    // Same conversation on the project page as well: must dedupe, not duplicate.
    listing('conv-c', { title: 'C', updateTime: 1700000300, projectId: 'g-1', projectName: 'Project One' }),
  ];
  const payloads = new Map([
    ['conv-a', conversation('conv-a', { title: 'A', update_time: 1700000100 })],
    ['conv-b', conversation('conv-b', { title: 'B', update_time: 1700000200, is_archived: true })],
    ['conv-c', conversation('conv-c', { title: 'C', update_time: 1700000300 })],
    ['conv-d', conversation('conv-d', { title: 'D', update_time: 1700000400 })],
  ]);

  page(host, 'personal', items.slice(0, 3));
  const done = page(host, 'personal', items.slice(3), { done: true, complete: true });
  assert.equal(done.complete, true);
  assert.equal(done.scanned, 4);
  assert.equal(done.duplicates, 1);

  const planned = planAll(host, 'personal');
  assert.deepEqual(planned.items.map(item => item.id), ['conv-d', 'conv-c', 'conv-b', 'conv-a']);
  assert.ok(planned.items.every(item => item.reason === 'new'));
  for (const item of planned.items) commit(host, 'personal', payloads.get(item.id), item.summary);

  const personalFinish = finish(host, 'personal');
  assert.equal(personalFinish.state, 'complete');
  assert.equal(personalFinish.counts.committed, 4);
  assert.equal(personalFinish.counts.requests.detail, 4);
  assert.equal(personalFinish.counts.cloudMissing, 0);

  page(host, 'team', [], { done: true, complete: true });
  assert.equal(finish(host, 'team').state, 'complete');
  const firstRun = host.handle({ op: 'run-finish' });
  assert.equal(firstRun.state, 'complete');
  assert.equal(firstRun.fullRange, true);
  const firstSuccess = JSON.parse(fs.readFileSync(path.join(root, 'latest-success.json'), 'utf8'));

  const personalDir = scopePath(root);
  assert.equal(readMeta(root, 'conv-a').freshness.trusted, true);
  assert.equal(readMeta(root, 'conv-a').freshness.reason, 'index-verified');
  assert.equal(readMeta(root, 'conv-b').listing.archived, true);
  assert.equal(readMeta(root, 'conv-c').listing.projectName, 'Project One');
  const catalogBefore = fs.readFileSync(path.join(personalDir, 'catalog.json'), 'utf8');
  const metaFileA = path.join(personalDir, 'conversations', 'conv-a', 'meta.json');
  const metaBytesBefore = fs.readFileSync(metaFileA);
  const metaMtimeBefore = fs.statSync(metaFileA).mtimeMs;

  const second = new BackupHost(root);
  begin(second, {}, [{ id: 'personal' }, { id: 'team' }]);
  page(second, 'personal', items.slice(0, 3));
  page(second, 'personal', items.slice(3), { done: true, complete: true });
  const secondPlan = planAll(second, 'personal');
  assert.deepEqual(secondPlan.items, [], 'an identical index must plan nothing');
  const secondFinish = finish(second, 'personal');
  assert.equal(secondFinish.state, 'complete');
  assert.equal(secondFinish.counts.committed, 0);
  assert.equal(secondFinish.counts.requests.detail, 0);
  page(second, 'team', [], { done: true, complete: true });
  finish(second, 'team');
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
  assert.equal(fs.readFileSync(path.join(personalDir, 'catalog.json'), 'utf8'), catalogBefore, 'catalog must not churn');
  assert.deepEqual(fs.readFileSync(metaFileA), metaBytesBefore, 'an unchanged reconcile must not rewrite meta.json');
  assert.equal(fs.statSync(metaFileA).mtimeMs, metaMtimeBefore, 'an unchanged reconcile must leave meta.json mtime untouched');
  const secondSuccess = JSON.parse(fs.readFileSync(path.join(root, 'latest-success.json'), 'utf8'));
  assert.notEqual(secondSuccess.runId, firstSuccess.runId);
});

test('only changed and new conversations are fetched', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const seed = [
    listing('conv-a', { title: 'A', updateTime: 1700000100 }),
    listing('conv-b', { title: 'B', updateTime: 1700000200 }),
  ];
  run(host, 'personal', seed, new Map([
    ['conv-a', conversation('conv-a', { title: 'A', update_time: 1700000100 })],
    ['conv-b', conversation('conv-b', { title: 'B', update_time: 1700000200 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const second = new BackupHost(root);
  begin(second);
  // a unchanged, b renamed without an update_time change, c brand new.
  const next = [
    listing('conv-a', { title: 'A', updateTime: 1700000100 }),
    listing('conv-b', { title: 'B renamed', updateTime: 1700000200 }),
    listing('conv-c', { title: 'C', updateTime: 1700000300 }),
  ];
  page(second, 'personal', next, { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.deepEqual(
    planned.items.map(item => [item.id, item.reason]).sort(),
    [['conv-b', 'changed'], ['conv-c', 'new']],
  );
  commit(second, 'personal', conversation('conv-b', { title: 'B renamed', update_time: 1700000200 }), planned.items.find(i => i.id === 'conv-b').summary);
  commit(second, 'personal', conversation('conv-c', { title: 'C', update_time: 1700000300 }), planned.items.find(i => i.id === 'conv-c').summary);
  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.requests.detail, 2);
  assert.equal(finished.counts.updated, 1);
  assert.equal(finished.counts.new, 1);
  assert.equal(finished.counts.skipped, 1);
});

test('archive move, project move and a real raw update each plan as changed', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [
    listing('conv-archive', { title: 'Archive', updateTime: 1700000100 }),
    listing('conv-project', { title: 'Project', updateTime: 1700000200 }),
    listing('conv-edit', { title: 'Edit', updateTime: 1700000300 }),
  ], new Map([
    ['conv-archive', conversation('conv-archive', { title: 'Archive', update_time: 1700000100 })],
    ['conv-project', conversation('conv-project', { title: 'Project', update_time: 1700000200 })],
    ['conv-edit', conversation('conv-edit', { title: 'Edit', update_time: 1700000300 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [
    // Same timestamps, different annotations: update_time alone is not enough.
    listing('conv-archive', { title: 'Archive', updateTime: 1700000100, archived: true }),
    listing('conv-project', { title: 'Project', updateTime: 1700000200, projectId: 'g-9', projectName: 'Moved' }),
    listing('conv-edit', { title: 'Edit', updateTime: 1700000400 }),
  ], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]).sort(), [
    ['conv-archive', 'changed'],
    ['conv-edit', 'changed'],
    ['conv-project', 'changed'],
  ]);
  for (const item of planned.items) {
    const payload = conversation(item.id, {
      title: item.id === 'conv-edit' ? 'Edit' : item.summary.title,
      update_time: item.summary.updateTime,
    });
    commit(second, 'personal', payload, item.summary);
  }
  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.requests.detail, 3);
  assert.equal(readMeta(root, 'conv-archive').listing.archived, true);
  assert.equal(readMeta(root, 'conv-project').listing.projectId, 'g-9');
});

test('an incomplete index never reconciles cloud state and keeps the run partial', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [listing('keep', { title: 'Keep', updateTime: 1700000100 })], new Map([
    ['keep', conversation('keep', { title: 'Keep', update_time: 1700000100 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');
  const successBefore = fs.readFileSync(path.join(root, 'latest-success.json'), 'utf8');

  const second = new BackupHost(root);
  begin(second);
  const scanned = page(second, 'personal', [listing('keep', { title: 'Keep', updateTime: 1700000100 })], { done: true, complete: false });
  assert.equal(scanned.complete, false);
  assert.equal(finish(second, 'personal', { indexComplete: false }).state, 'partial');
  assert.equal(second.handle({ op: 'run-finish' }).state, 'partial');
  assert.equal(fs.readFileSync(path.join(root, 'latest-success.json'), 'utf8'), successBefore, 'a partial run must not update latest-success');
  assert.equal(readMeta(root, 'keep').cloudMissing, null);
  assert.equal(readMeta(root, 'keep').freshness.trusted, true, 'an incomplete scan must not revoke trust either');
  const inventory = second.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  assert.equal(inventory.items[0].cloudMissing, null);

  // An index error makes the scan incomplete even when the client says complete.
  const third = new BackupHost(root);
  begin(third);
  const errored = page(third, 'personal', [], { done: true, complete: true, errors: [{ message: 'page failed' }] });
  assert.equal(errored.complete, false);
  assert.equal(finish(third, 'personal', { indexComplete: false }).state, 'partial');
  assert.equal(third.handle({ op: 'run-finish' }).state, 'partial');

  // An empty page before the end is rejected.
  const fourth = new BackupHost(root);
  begin(fourth);
  assert.throws(() => page(fourth, 'personal', [], { done: false }), /empty-index-page/);
  fourth.handle({ op: 'abort', reason: 'test cleanup' });
});

test('duplicate pages merge by id with the newest update_time winning', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  page(host, 'personal', [
    listing('dup', { title: 'Older', updateTime: 1700000100 }),
    listing('other', { title: 'Other', updateTime: 1700000050 }),
  ]);
  const done = page(host, 'personal', [
    listing('dup', { title: 'Newer', updateTime: 1700000200 }),
    listing('third', { title: 'Third', updateTime: 1700000300 }),
  ], { done: true, complete: true });
  assert.equal(done.scanned, 3);
  assert.equal(done.duplicates, 1);
  const planned = planAll(host, 'personal');
  assert.deepEqual(planned.items.map(item => item.id), ['third', 'dup', 'other']);
  assert.equal(planned.items.find(item => item.id === 'dup').summary.updateTime, 1700000200);
  assert.equal(planned.items.find(item => item.id === 'dup').summary.title, 'Newer');
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('cloud-missing snapshots are flagged, retained and cleared when the conversation returns', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [
    listing('keep', { title: 'Keep', updateTime: 1700000100 }),
    listing('gone', { title: 'Gone', updateTime: 1700000200 }),
  ], new Map([
    ['keep', conversation('keep', { title: 'Keep', update_time: 1700000100 })],
    ['gone', conversation('gone', { title: 'Gone', update_time: 1700000200 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [listing('keep', { title: 'Keep', updateTime: 1700000100 })], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items, [], 'a deleted conversation must not be re-fetched');
  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.cloudMissing, 1);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');

  const goneMeta = readMeta(root, 'gone');
  assert.ok(goneMeta.cloudMissing && typeof goneMeta.cloudMissing.at === 'string');
  assert.equal(goneMeta.freshness.trusted, false);
  assert.equal(goneMeta.freshness.reason, 'cloud-missing');
  assert.equal(fs.existsSync(path.join(scopePath(root), 'conversations', 'gone', 'raw.json')), true, 'raw must be retained');
  const inventory = second.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  const goneItem = inventory.items.find(item => item.id === 'gone');
  assert.ok(goneItem.cloudMissing, 'inventory must expose cloudMissing');
  assert.equal(goneItem.update_time, 1700000200);

  const third = new BackupHost(root);
  begin(third);
  page(third, 'personal', [
    listing('keep', { title: 'Keep', updateTime: 1700000100 }),
    listing('gone', { title: 'Gone again', updateTime: 1700000300 }),
  ], { done: true, complete: true });
  const returned = readMeta(root, 'gone');
  assert.equal(returned.cloudMissing, null);
  assert.equal(returned.freshness.trusted, false);
  assert.equal(returned.freshness.reason, 'listing-changed');
  const replanned = planAll(third, 'personal');
  assert.deepEqual(replanned.items.map(item => [item.id, item.reason]), [['gone', 'changed']]);
  commit(third, 'personal', conversation('gone', { title: 'Gone again', update_time: 1700000300 }), replanned.items[0].summary);
  assert.equal(finish(third, 'personal').state, 'complete');
  assert.equal(readMeta(root, 'gone').freshness.trusted, true);
  assert.equal(readMeta(root, 'gone').cloudMissing, null);
  third.handle({ op: 'abort', reason: 'test cleanup' });
});

test('untrusted, unknown and older listings plan as uncertain', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [
    listing('imported', { title: 'Imported', updateTime: 1700000100 }),
    listing('no-time', { title: 'No time' }),
    listing('older', { title: 'Older', updateTime: 1700000500 }),
  ], new Map([
    ['imported', conversation('imported', { title: 'Imported', update_time: 1700000100 })],
    ['no-time', conversation('no-time', { title: 'No time', update_time: null })],
    ['older', conversation('older', { title: 'Older', update_time: 1700000500 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  // Simulate a legacy-imported snapshot: raw bytes exist but freshness was never verified.
  const importedMeta = readMeta(root, 'imported');
  fs.writeFileSync(
    path.join(scopePath(root), 'conversations', 'imported', 'meta.json'),
    JSON.stringify({ ...importedMeta, freshness: { trusted: false, reason: 'legacy-partial' } }),
  );

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [
    listing('imported', { title: 'Imported', updateTime: 1700000100 }),
    listing('no-time', { title: 'No time', updateTime: 1700000200 }),
    listing('older', { title: 'Older', updateTime: 1700000400 }),
  ], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]).sort(), [
    ['imported', 'uncertain'],
    ['no-time', 'uncertain'],
    ['older', 'uncertain'],
  ]);
  second.handle({ op: 'abort', reason: 'test cleanup' });
});

test('a missing local snapshot plans as local-snapshot-missing', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [
    listing('lost-raw', { title: 'Lost raw', updateTime: 1700000100 }),
    listing('lost-meta', { title: 'Lost meta', updateTime: 1700000200 }),
  ], new Map([
    ['lost-raw', conversation('lost-raw', { title: 'Lost raw', update_time: 1700000100 })],
    ['lost-meta', conversation('lost-meta', { title: 'Lost meta', update_time: 1700000200 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  fs.rmSync(path.join(scopePath(root), 'conversations', 'lost-raw', 'raw.json'));
  fs.rmSync(path.join(scopePath(root), 'conversations', 'lost-meta', 'meta.json'));

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [
    listing('lost-raw', { title: 'Lost raw', updateTime: 1700000100 }),
    listing('lost-meta', { title: 'Lost meta', updateTime: 1700000200 }),
  ], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]).sort(), [
    ['lost-meta', 'local-snapshot-missing'],
    ['lost-raw', 'local-snapshot-missing'],
  ]);
  second.handle({ op: 'abort', reason: 'test cleanup' });
});

test('a listing race keeps the snapshot untrusted and replans it as uncertain', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [listing('racing', { title: 'Version one', updateTime: 1700000100 })], new Map([
    ['racing', conversation('racing', { title: 'Version one', update_time: 1700000100 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [listing('racing', { title: 'Version two', updateTime: 1700000200 })], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.equal(planned.items[0].reason, 'changed');
  // The index moved on but the fetched raw is the stale version: never trust it.
  commit(second, 'personal', conversation('racing', { title: 'Version one', update_time: 1700000100 }), planned.items[0].summary);
  const raced = readMeta(root, 'racing');
  assert.equal(raced.freshness.trusted, false);
  assert.equal(raced.freshness.reason, 'listing-race');
  assert.equal(finish(second, 'personal').state, 'complete');
  second.handle({ op: 'abort', reason: 'test cleanup' });

  const third = new BackupHost(root);
  begin(third);
  page(third, 'personal', [listing('racing', { title: 'Version two', updateTime: 1700000200 })], { done: true, complete: true });
  const replanned = planAll(third, 'personal');
  assert.deepEqual(replanned.items.map(item => [item.id, item.reason]), [['racing', 'uncertain']]);
  third.handle({ op: 'abort', reason: 'test cleanup' });
});

test('a failed detail commit keeps the old snapshot and leaves the workspace partial', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [listing('kept', { title: 'Version one', updateTime: 1700000100 })], new Map([
    ['kept', conversation('kept', { title: 'Version one', update_time: 1700000100 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');
  const rawBefore = fs.readFileSync(path.join(scopePath(root), 'conversations', 'kept', 'raw.json'));

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [listing('kept', { title: 'Version two', updateTime: 1700000200 })], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.equal(planned.items[0].reason, 'changed');
  const sent = send(second, 'personal', conversation('kept', { title: 'Version two', update_time: 1700000200 }));
  assert.throws(() => second.handle({
    op: 'conversation-commit', workspaceId: 'personal', id: 'kept', summary: planned.items[0].summary, sha256: 'deadbeef', bytes: sent.bytes,
  }), /hash/i);

  assert.deepEqual(fs.readFileSync(path.join(scopePath(root), 'conversations', 'kept', 'raw.json')), rawBefore);
  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'partial', 'an uncommitted planned conversation must keep the workspace partial');
  assert.equal(finished.counts.requests.detail, 1, 'a failed commit still counts the detail response that was sent');
  assert.equal(second.handle({ op: 'run-finish' }).state, 'partial');
  assert.equal(fs.existsSync(path.join(root, 'latest-success.json')), true, 'previous success marker is kept, not deleted');

  const third = new BackupHost(root);
  begin(third);
  page(third, 'personal', [listing('kept', { title: 'Version two', updateTime: 1700000200 })], { done: true, complete: true });
  const replanned = planAll(third, 'personal');
  assert.deepEqual(replanned.items.map(item => [item.id, item.reason]), [['kept', 'changed']]);
  third.handle({ op: 'abort', reason: 'test cleanup' });
});

test('plan pages 450 new conversations as 200/200/50', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const items = Array.from({ length: 450 }, (_, i) => listing(`conv-${String(i).padStart(4, '0')}`, { updateTime: 1700001000 + i }));
  page(host, 'personal', items.slice(0, 200));
  page(host, 'personal', items.slice(200, 400));
  const done = page(host, 'personal', items.slice(400), { done: true, complete: true });
  assert.equal(done.scanned, 450);

  const sizes = [];
  const offsets = [];
  let offset = 0;
  for (;;) {
    const result = host.handle({ op: 'plan', workspaceId: 'personal', offset, limit: 200 });
    assert.ok(JSON.stringify(result).length < 900 * 1024);
    sizes.push(result.items.length);
    offsets.push(result.nextOffset);
    if (result.nextOffset === null) break;
    offset = result.nextOffset;
  }
  assert.deepEqual(sizes, [200, 200, 50]);
  assert.deepEqual(offsets, [200, 400, null]);
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('broken attachment references plan as attachment-repair without a detail request', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [listing('with-file', { title: 'With file', updateTime: 1700000100 })], new Map([
    ['with-file', conversationWithAttachment('with-file', 'file-missing', { title: 'With file', update_time: 1700000100 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'partial');
  assert.equal(fs.existsSync(path.join(root, 'latest-success.json')), false);

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [listing('with-file', { title: 'With file', updateTime: 1700000100 })], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason, item.fileIds]), [
    ['with-file', 'attachment-repair', ['file-missing']],
  ]);

  const refs = second.handle({ op: 'conversation-refs', workspaceId: 'personal', id: 'with-file' });
  assert.deepEqual(refs.refs.map(ref => [ref.fileId, ref.type, ref.conversationId]), [['file-missing', 'attachment', 'with-file']]);

  // Ticket 04 defers attachment work: the workspace stays partial and reports it.
  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'partial');
  assert.equal(finished.counts.deferred, 1);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'partial');
});

test('the same conversation id in two workspaces fails the run', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host, {}, [{ id: 'personal' }, { id: 'team' }]);
  for (const workspaceId of ['personal', 'team']) {
    page(host, workspaceId, [listing('shared-id', { title: 'Shared', updateTime: 1700000100 })], { done: true, complete: true });
    const planned = planAll(host, workspaceId);
    commit(host, workspaceId, conversation('shared-id', { title: 'Shared', update_time: 1700000100 }), planned.items[0].summary);
    assert.equal(finish(host, workspaceId).state, 'complete');
  }
  const finished = host.handle({ op: 'run-finish' });
  assert.equal(finished.state, 'partial');
  assert.equal(fs.existsSync(path.join(root, 'latest-success.json')), false);
  const report = JSON.parse(fs.readFileSync(finished.reportPath, 'utf8'));
  assert.equal(report.state, 'partial');
  assert.ok(report.errors.some(error => error.category === 'workspace-overlap'));
  assert.ok(report.scopes.every(scope => scope.indexComplete === true));
});

test('a stale detail response cannot replace a newer durable snapshot', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  run(host, 'personal', [listing('guarded', { title: 'Newest', updateTime: 1700000200 })], new Map([
    ['guarded', conversation('guarded', { title: 'Newest', update_time: 1700000200 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');
  const rawBefore = fs.readFileSync(path.join(scopePath(root), 'conversations', 'guarded', 'raw.json'));
  const metaBefore = readMeta(root, 'guarded');
  const markdownBefore = fs.readFileSync(path.join(scopePath(root), ...metaBefore.markdown.path.split('/')));

  // The cloud listing now serves an older update_time than the durable raw.
  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [listing('guarded', { title: 'Stale', updateTime: 1700000100 })], { done: true, complete: true });
  const planned = planAll(second, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]), [['guarded', 'uncertain']]);
  const sent = send(second, 'personal', conversation('guarded', { title: 'Stale', update_time: 1700000100 }));
  const committed = second.handle({
    op: 'conversation-commit', workspaceId: 'personal', id: 'guarded', summary: planned.items[0].summary, ...sent,
  });
  assert.equal(committed.ok, true);
  assert.equal(committed.skipped, true);
  assert.equal(committed.reason, 'stale-detail');
  assert.equal(committed.item.id, 'guarded');

  assert.deepEqual(fs.readFileSync(path.join(scopePath(root), 'conversations', 'guarded', 'raw.json')), rawBefore, 'newer raw survives');
  const metaAfter = readMeta(root, 'guarded');
  assert.deepEqual(metaAfter.snapshot, metaBefore.snapshot, 'newer snapshot survives');
  assert.equal(metaAfter.updateTime, 1700000200, 'durable updateTime is not regressed');
  assert.equal(metaAfter.title, 'Newest');
  assert.deepEqual(fs.readFileSync(path.join(scopePath(root), ...metaBefore.markdown.path.split('/'))), markdownBefore, 'derived body survives');

  const finished = finish(second, 'personal');
  assert.equal(finished.state, 'complete', 'a stale detail response is accounted for, not uncommitted');
  assert.equal(finished.counts.skipped, 1);
  assert.equal(finished.counts.uncertain, 2, 'the uncertain plan item and the skipped stale commit are both counted');
  assert.equal(finished.counts.updated, 0);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
  assert.equal(fs.existsSync(path.join(root, 'latest-success.json')), true);
});

test('a permanently unavailable attachment is surfaced without blocking a complete run', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  page(host, 'personal', [listing('with-gone', { title: 'Gone', updateTime: 1700000100 })], { done: true, complete: true });
  const planned = planAll(host, 'personal');
  commit(host, 'personal', conversationWithAttachment('with-gone', 'file-gone', { title: 'Gone', update_time: 1700000100 }), planned.items[0].summary);

  const unavailable = host.handle({ op: 'file-unavailable', workspaceId: 'personal', id: 'file-gone', reason: 'http-404' });
  assert.equal(unavailable.ok, true);
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.file.state, 'unavailable');

  const refs = host.handle({ op: 'conversation-refs', workspaceId: 'personal', id: 'with-gone' });
  assert.deepEqual(refs.refs.map(ref => [ref.fileId, ref.state]), [['file-gone', 'unavailable']]);

  const finished = finish(host, 'personal');
  assert.equal(finished.state, 'complete', 'a permanent 404 is a durable fact, not a pending gap');
  assert.equal(finished.counts.attachmentsUnavailable, 1);
  const runFinish = host.handle({ op: 'run-finish' });
  assert.equal(runFinish.state, 'complete');
  assert.equal(fs.existsSync(path.join(root, 'latest-success.json')), true, 'unavailable attachment does not block latest-success');

  const report = JSON.parse(fs.readFileSync(runFinish.reportPath, 'utf8'));
  const scope = report.scopes.find(item => item.workspaceId === 'personal');
  assert.equal(scope.attachmentsUnavailable, 1);
  assert.equal(scope.state, 'complete');

  // A later run with an unchanged index has nothing to plan: unavailable files
  // are a reported fact, never a blocking broken reference.
  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', [listing('with-gone', { title: 'Gone', updateTime: 1700000100 })], { done: true, complete: true });
  assert.deepEqual(planAll(second, 'personal').items, []);
  assert.equal(finish(second, 'personal').state, 'complete');
  second.handle({ op: 'abort', reason: 'test cleanup' });
});

test('enroll is refused while a repository run is active', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  assert.throws(() => host.handle({ op: 'enroll', email: 'other@example.invalid', confirmEmail: 'other@example.invalid' }), /already running/i);
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('an incomplete index does not write a false listing race, so the next run skips everything', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const items = [
    listing('conv-a', { title: 'A', updateTime: 1700000100 }),
    listing('conv-b', { title: 'B', updateTime: 1700000200 }),
  ];
  const payloads = new Map([
    ['conv-a', conversation('conv-a', { title: 'A', update_time: 1700000100 })],
    ['conv-b', conversation('conv-b', { title: 'B', update_time: 1700000200 })],
  ]);
  // Production case: one index page/workspace failed, so the index ended
  // incomplete, yet every fetched detail matched its own listing exactly.
  page(host, 'personal', items, { done: true, complete: false, errors: [{ category: 'index', message: 'projects page failed' }] });
  const planned = planAll(host, 'personal');
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]), [['conv-b', 'new'], ['conv-a', 'new']]);
  for (const item of planned.items) commit(host, 'personal', payloads.get(item.id), item.summary);
  // Trust comes from comparing the detail with its listing, not from global
  // index completeness.
  assert.deepEqual(readMeta(root, 'conv-a').freshness, { trusted: true, reason: 'index-verified' });
  assert.deepEqual(readMeta(root, 'conv-b').freshness, { trusted: true, reason: 'index-verified' });
  assert.equal(finish(host, 'personal').state, 'partial', 'an incomplete index still keeps the run partial');
  assert.equal(host.handle({ op: 'run-finish' }).state, 'partial');

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', items, { done: true, complete: true });
  assert.deepEqual(planAll(second, 'personal').items, [], 'matches written under an incomplete index must stay trusted');
  const secondFinish = finish(second, 'personal');
  assert.equal(secondFinish.state, 'complete');
  assert.equal(secondFinish.counts.requests.detail, 0, 'the second run must not re-fetch details');
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
});

test('a false listing race written by an older build is repaired once and never re-fetched', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const items = [
    listing('conv-a', { title: 'A', updateTime: 1700000100 }),
    listing('conv-b', { title: 'B', updateTime: 1700000200 }),
  ];
  run(host, 'personal', items, new Map([
    ['conv-a', conversation('conv-a', { title: 'A', update_time: 1700000100 })],
    ['conv-b', conversation('conv-b', { title: 'B', update_time: 1700000200 })],
  ]));
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  // Reproduce the durable state the buggy build left behind: a complete,
  // self-consistent snapshot wrongly marked as raced.
  for (const id of ['conv-a', 'conv-b']) {
    const meta = readMeta(root, id);
    fs.writeFileSync(
      path.join(scopePath(root), 'conversations', id, 'meta.json'),
      JSON.stringify({ ...meta, freshness: { trusted: false, reason: 'listing-race' } }),
    );
  }

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', items, { done: true, complete: true });
  assert.deepEqual(planAll(second, 'personal').items, [], 'the false race is repaired instead of re-planned');
  assert.deepEqual(readMeta(root, 'conv-a').freshness, { trusted: true, reason: 'verified-repaired' }, 'the repair is persisted');
  const inventory = second.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  assert.equal(inventory.items.find(item => item.id === 'conv-a').freshnessTrusted, true, 'inventory reflects the repair without a rebuild');
  const secondFinish = finish(second, 'personal');
  assert.equal(secondFinish.state, 'complete');
  assert.equal(secondFinish.counts.requests.detail, 0);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');

  // Idempotent: a third run must not need another repair or any detail request.
  const third = new BackupHost(root);
  begin(third);
  page(third, 'personal', items, { done: true, complete: true });
  assert.deepEqual(planAll(third, 'personal').items, []);
  assert.equal(readMeta(root, 'conv-a').freshness.trusted, true, 'trust survives later reconciliation');
  assert.equal(finish(third, 'personal').counts.requests.detail, 0);
  third.handle({ op: 'abort', reason: 'test cleanup' });
});

test('status reports current/total from the workspace index on the first and a fully skipped run', async t => {
  const root = tempRoot(t);
  const statusFile = path.join(root, 'status.json');
  const readStatus = () => JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const items = [];
  const payloads = new Map();
  for (let i = 0; i < 93; i += 1) {
    const id = `conv-${String(i).padStart(3, '0')}`;
    const updateTime = 1700000000 + i;
    items.push(listing(id, { title: `Conversation ${i}`, updateTime }));
    payloads.set(id, conversation(id, { title: `Conversation ${i}`, update_time: updateTime }));
  }
  page(host, 'personal', items, { done: true, complete: true });
  const planned = planAll(host, 'personal');
  assert.equal(readStatus().total, 93, 'the plan publishes the denominator');
  for (const item of planned.items) commit(host, 'personal', payloads.get(item.id), item.summary);
  host.handle({ op: 'progress', phase: 'downloading', current: 93 });
  assert.deepEqual([readStatus().current, readStatus().total], [93, 93], 'progress must not wipe the denominator');
  assert.equal(finish(host, 'personal').state, 'complete');
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');
  assert.deepEqual([readStatus().current, readStatus().total], [93, 93], 'the first run reports 93/93');

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', items, { done: true, complete: true });
  planAll(second, 'personal');
  assert.equal(readStatus().total, 93, 'an unchanged run still knows its total');
  const secondFinish = finish(second, 'personal');
  assert.equal(secondFinish.counts.requests.detail, 0);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
  assert.deepEqual([readStatus().current, readStatus().total], [93, 93], 'the skipped run reports 93/93');
});

test('project listings without timestamps stay trusted and annotation-only changes still refresh', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const firstItems = [
    listing('normal', { title: 'Normal', updateTime: 1700000100 }),
    listing('projected', { title: 'Projected', updateTime: null, projectId: 'g-1', projectName: 'Project One' }),
  ];
  page(host, 'personal', firstItems, { done: true, complete: true });
  const firstPlan = planAll(host, 'personal');
  assert.deepEqual(firstPlan.items.map(item => item.id).sort(), ['normal', 'projected']);
  for (const item of firstPlan.items) commit(host, 'personal', conversation(item.id, { title: item.summary.title, ...(item.summary.updateTime === null ? {} : { update_time: item.summary.updateTime }) }), item.summary);
  assert.equal(readMeta(root, 'projected').freshness.trusted, true, 'a project detail with no listing time is trusted');
  assert.equal(finish(host, 'personal').state, 'complete');
  host.handle({ op: 'run-finish' });

  // Reproduce an older build: a project listing's missing clock was filled
  // with the raw detail time, so the next project page looked changed.
  const projectMetaFile = path.join(scopePath(root), 'conversations', 'projected', 'meta.json');
  const stale = JSON.parse(fs.readFileSync(projectMetaFile, 'utf8'));
  stale.listing.updateTime = stale.updateTime;
  stale.listing.hash = listingHash(stale.listing);
  stale.freshness = { trusted: false, reason: 'listing-changed' };
  fs.writeFileSync(projectMetaFile, JSON.stringify(stale));

  const second = new BackupHost(root);
  begin(second);
  page(second, 'personal', firstItems, { done: true, complete: true });
  const secondPlan = planAll(second, 'personal');
  assert.deepEqual(secondPlan.items, [], 'the project conversation must not be re-downloaded');
  const secondFinish = finish(second, 'personal');
  assert.equal(secondFinish.counts.requests.detail, 0);
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');

  const third = new BackupHost(root);
  begin(third);
  const archivedItems = [
    listing('normal', { title: 'Normal', updateTime: 1700000100 }),
    listing('projected', { title: 'Projected', updateTime: null, projectId: 'g-1', projectName: 'Project One', archived: true }),
  ];
  page(third, 'personal', archivedItems, { done: true, complete: true });
  const thirdPlan = planAll(third, 'personal');
  assert.deepEqual(thirdPlan.items.map(item => [item.id, item.reason]), [['projected', 'changed']], 'archive changes are real work, not a timestamp repair');
});
