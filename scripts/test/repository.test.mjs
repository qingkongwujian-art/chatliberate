import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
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

function sendConversation(host, workspaceId, payload) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const id = payload.conversation_id;
  for (let offset = 0; offset < bytes.length || offset === 0; offset += CHUNK) {
    const chunk = bytes.subarray(offset, offset + CHUNK);
    host.handle({ op: 'chunk', workspaceId, kind: 'conversation', id, data: chunk.toString('base64'), offset, last: offset + CHUNK >= bytes.length });
  }
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-repository-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function enroll(host) {
  host.handle({ op: 'enroll', email: EMAIL, confirmEmail: EMAIL });
}

test('repository persists raw snapshots across host restart and pages inventory', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  const begin = host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }, { id: 'team' }], trigger: 'manual' });
  assert.equal(begin.scopes.length, 2);
  assert.equal(begin.repositoryRoot, path.join(root, 'repository'));
  assert.equal(fs.existsSync(path.join(root, 'repository', 'schema.json')), true);

  const mapping = conversation('big', { title: 'Big Conversation', update_time: 1700000005, mapping: {
    root: { id: 'root', parent: null, children: ['a'], message: null },
    a: { id: 'a', parent: 'root', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['x'.repeat(150 * 1024)] } } },
  } }).mapping;
  const big = conversation('big', { title: 'Big Conversation', update_time: 1700000005, mapping });
  const sent = sendConversation(host, 'personal', big);
  assert.ok(sent.bytes > CHUNK, 'conversation must span multiple chunks');
  const commit = host.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'big', summary: { updateTime: 1700000005, title: 'Big Conversation' }, ...sent });
  assert.equal(commit.item.id, 'big');
  host.handle({ op: 'workspace-finish', workspaceId: 'personal', indexComplete: true, errors: [], stats: {} });

  const scopeDir = path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', 'personal');
  const raw = JSON.parse(fs.readFileSync(path.join(scopeDir, 'conversations', 'big', 'raw.json'), 'utf8'));
  assert.deepEqual(raw.mapping, mapping);
  const meta = JSON.parse(fs.readFileSync(path.join(scopeDir, 'conversations', 'big', 'meta.json'), 'utf8'));
  assert.equal(meta.schemaVersion, 1);
  assert.equal(meta.snapshot.valid, true);
  assert.match(meta.listing.hash, /^[0-9a-f]{64}$/);

  for (let i = 0; i < 450; i++) {
    const id = `conv-${String(i).padStart(4, '0')}`;
    const updateTime = 1700001000 + i;
    const sentSmall = sendConversation(host, 'team', conversation(id, { title: `Conversation ${i}`, update_time: updateTime }));
    host.handle({ op: 'conversation-commit', workspaceId: 'team', id, summary: { updateTime, title: `Conversation ${i}` }, ...sentSmall });
  }
  host.handle({ op: 'workspace-finish', workspaceId: 'team', indexComplete: true, errors: [], stats: {} });
  const finished = host.handle({ op: 'run-finish' });
  assert.equal(finished.state, 'complete');
  assert.equal(fs.existsSync(finished.reportPath), true);

  // A fresh host must be able to reopen the repository read-only.
  const reopened = new BackupHost(root);
  const personal = reopened.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  assert.equal(personal.items.length, 1);
  assert.equal(personal.items[0].id, 'big');
  assert.equal(personal.items[0].title, 'Big Conversation');
  // The client supplied the listing that triggered the fetch and the raw detail
  // agrees with it, so freshness is verified even without an index page.
  assert.equal(personal.items[0].freshnessTrusted, true);
  assert.equal(personal.items[0].freshnessReason, 'index-verified');

  const pages = [];
  let offset = 0;
  do {
    const page = reopened.handle({ op: 'inventory', email: EMAIL, workspaceId: 'team', offset, limit: 200 });
    assert.ok(JSON.stringify(page).length < 900 * 1024, 'inventory response must stay under the native response limit');
    pages.push(page);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(pages.map(p => p.items.length), [200, 200, 50]);
  assert.deepEqual(pages.map(p => p.nextOffset), [200, 400, null]);
});

test('same conversation id is isolated by account/workspace and identity mismatch is rejected', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }, { id: 'team' }] });

  for (const [workspaceId, title, updateTime] of [['personal', 'Personal Title', 1700000010], ['team', 'Team Title', 1700000020]]) {
    const payload = conversation('same-id', { title, update_time: updateTime });
    host.handle({ op: 'conversation-commit', workspaceId, id: 'same-id', summary: { updateTime, title }, ...sendConversation(host, workspaceId, payload) });
  }
  host.handle({ op: 'workspace-finish', workspaceId: 'personal', errors: [] });
  host.handle({ op: 'workspace-finish', workspaceId: 'team', errors: [] });
  host.handle({ op: 'run-finish' });

  const accountDir = path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces');
  const personalRaw = JSON.parse(fs.readFileSync(path.join(accountDir, 'personal', 'conversations', 'same-id', 'raw.json'), 'utf8'));
  const teamRaw = JSON.parse(fs.readFileSync(path.join(accountDir, 'team', 'conversations', 'same-id', 'raw.json'), 'utf8'));
  assert.equal(personalRaw.title, 'Personal Title');
  assert.equal(teamRaw.title, 'Team Title');
  const reopened = new BackupHost(root);
  assert.equal(reopened.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' }).items.length, 1);
  assert.equal(reopened.handle({ op: 'inventory', email: EMAIL, workspaceId: 'team' }).items.length, 1);

  assert.throws(() => reopened.handle({ op: 'repo-begin', email: 'other@example.invalid', accounts: [{ id: 'personal' }] }), /account|identity/i);
  const otherAccount = path.join(root, 'repository', 'accounts', accountKey('other@example.invalid'));
  assert.equal(fs.existsSync(otherAccount), false, 'rejected identity must not create repository data');
  assert.throws(() => reopened.handle({ op: 'inventory', email: EMAIL, workspaceId: 'unknown-workspace' }), /identity|workspace/i);
});

test('host rejects unsafe paths, unknown workspaces and bad transfers', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });

  assert.throws(() => host.handle({ op: 'chunk', workspaceId: 'personal', kind: 'conversation', id: '../escape', data: '', offset: 0, last: true }), /Unsafe/);
  assert.throws(() => host.handle({ op: 'chunk', workspaceId: 'personal', kind: 'conversation', id: 'safe-id', data: '', offset: 1, last: false }), /offset/);
  assert.throws(() => host.handle({ op: 'chunk', workspaceId: 'unknown-workspace', kind: 'conversation', id: 'safe-id', data: '', offset: 0, last: true }), /writable|workspace/i);

  const sent = sendConversation(host, 'personal', conversation('bad-hash'));
  assert.throws(() => host.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'bad-hash', summary: {}, sha256: 'deadbeef', bytes: sent.bytes }), /hash/i);
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('legacy flow still works and legacy/repository runs stay mutually exclusive', t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  assert.equal(fs.existsSync(path.join(root, 'repository')), false, 'construction must not create the repository');
  enroll(host);
  const began = host.handle({ op: 'begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  assert.ok(fs.existsSync(began.runDir));
  host.handle({ op: 'workspace', id: 'personal' });
  host.handle({ op: 'finish-workspace', workspaceId: 'personal', index: [], errors: [] });
  assert.equal(host.handle({ op: 'finish' }).state, 'complete');
  assert.ok(fs.existsSync(path.join(began.runDir, 'personal', 'verification.json')));

  host.handle({ op: 'begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  assert.throws(() => host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] }), /already running/);
  host.handle({ op: 'abort', reason: 'test cleanup' });

  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  assert.throws(() => host.handle({ op: 'begin', email: EMAIL, accounts: [{ id: 'personal' }] }), /already running/);
  host.handle({ op: 'abort', reason: 'test cleanup' });
});
