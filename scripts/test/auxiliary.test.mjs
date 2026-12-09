import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BackupHost } from '../backup-host.mjs';
import { accountKey, stableStringify, canonicalHash } from '../backup-repository.mjs';

const EMAIL = 'fixture@example.invalid';
const WAIT = 40;

const MEMORIES = [
  { id: 'mem-1', content: 'I prefer dark mode.', enabled: true, updated_at: 1700000000 },
  { id: 'mem-2', content: 'Always cite sources.', enabled: false, updated_at: 1700000001 },
];
const MEMORIES_CHANGED = [
  { id: 'mem-1', content: 'I prefer light mode.', enabled: true, updated_at: 1700000002 },
  { id: 'mem-2', content: 'Always cite sources.', enabled: false, updated_at: 1700000001 },
];
const INSTRUCTIONS = { about_user: 'Fixture user.', about_model: 'Answer briefly.' };

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-auxiliary-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scopeDir(root, workspaceId = 'personal') {
  return path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', workspaceId);
}

function auxiliaryDir(root, workspaceId = 'personal') {
  return path.join(scopeDir(root, workspaceId), 'auxiliary');
}

function startHost(t, accounts = [{ id: 'personal' }]) {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  host.handle({ op: 'enroll', email: EMAIL, confirmEmail: EMAIL });
  host.handle({ op: 'repo-begin', email: EMAIL, accounts });
  t.after(() => { try { host.handle({ op: 'abort', reason: 'test cleanup' }); } catch { /* already released */ } });
  return { root, host };
}

function snapshot(dir, names) {
  return Object.fromEntries(names.map(name => {
    const file = path.join(dir, name);
    return [name, { bytes: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs }];
  }));
}

function sleep(ms = WAIT) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('aux updated persists memory JSON/Markdown and a canonical state hash', async t => {
  const { root, host } = startHost(t);
  const result = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES, sha256: canonicalHash(MEMORIES) });
  const hash = createHash('sha256').update(stableStringify(MEMORIES)).digest('hex');
  assert.equal(result.status, 'updated');
  assert.equal(result.kind, 'memory');
  assert.equal(result.hash, hash);
  assert.equal(result.bytes, Buffer.byteLength(stableStringify(MEMORIES)));

  const dir = auxiliaryDir(root);
  assert.equal(fs.existsSync(path.join(dir, 'memory.json')), true);
  assert.equal(fs.existsSync(path.join(dir, 'memory.md')), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'memory.json'), 'utf8')), MEMORIES);
  const markdown = fs.readFileSync(path.join(dir, 'memory.md'), 'utf8');
  assert.match(markdown, /# ChatGPT Memories/);
  assert.match(markdown, /dark mode/);

  const stateFile = path.join(dir, 'state.json');
  const stateText = fs.readFileSync(stateFile, 'utf8');
  const state = JSON.parse(stateText);
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.memory.status, 'updated');
  assert.equal(state.memory.hash, hash);
  assert.equal(state.memory.bytes, Buffer.byteLength(stableStringify(MEMORIES)));
  assert.equal(typeof state.memory.at, 'string');
  assert.equal(state.customInstructions.status, 'not-run');
  assert.equal(stateText.includes('dark mode'), false, 'state must not store memory content');
});

test('identical memory is unchanged and rewrites neither content nor state', async t => {
  const { root, host } = startHost(t);
  host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES, sha256: canonicalHash(MEMORIES) });
  const dir = auxiliaryDir(root);
  const names = ['memory.json', 'memory.md', 'state.json'];
  await sleep();
  const before = snapshot(dir, names);

  const byData = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES });
  assert.equal(byData.status, 'unchanged');
  await sleep();
  const bySha = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'unchanged', sha256: canonicalHash(MEMORIES) });
  assert.equal(bySha.status, 'unchanged');

  const after = snapshot(dir, names);
  for (const name of names) {
    assert.deepEqual(after[name].bytes, before[name].bytes, `${name} bytes must not change`);
    assert.equal(after[name].mtimeMs, before[name].mtimeMs, `${name} must not be rewritten`);
  }
});

test('changed memory updates the files and hash only for the changed scope', async t => {
  const { root, host } = startHost(t, [{ id: 'personal' }, { id: 'team' }]);
  const first = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES });
  const changed = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES_CHANGED });

  assert.equal(changed.status, 'updated');
  assert.notEqual(changed.hash, first.hash);
  const dir = auxiliaryDir(root, 'personal');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'memory.json'), 'utf8')), MEMORIES_CHANGED);
  assert.match(fs.readFileSync(path.join(dir, 'memory.md'), 'utf8'), /light mode/);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(state.memory.hash, changed.hash);
  assert.equal(state.memory.status, 'updated');

  assert.equal(fs.existsSync(path.join(auxiliaryDir(root, 'team'), 'memory.md')), false, 'other scopes must not be written');
});

test('custom instructions update, then remain unchanged byte-for-byte', async t => {
  const { root, host } = startHost(t);
  const first = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'customInstructions', status: 'updated', data: INSTRUCTIONS, sha256: canonicalHash(INSTRUCTIONS) });
  assert.equal(first.status, 'updated');
  const dir = auxiliaryDir(root);
  const jsonFile = path.join(dir, 'custom-instructions.json');
  const mdFile = path.join(dir, 'custom-instructions.md');
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonFile, 'utf8')), INSTRUCTIONS);
  const markdown = fs.readFileSync(mdFile, 'utf8');
  assert.match(markdown, /# Custom Instructions/);
  assert.match(markdown, /Fixture user\./);

  await sleep();
  const before = snapshot(dir, ['custom-instructions.json', 'custom-instructions.md', 'state.json']);
  const repeat = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'customInstructions', status: 'unchanged', data: INSTRUCTIONS });
  assert.equal(repeat.status, 'unchanged');
  await sleep();
  const after = snapshot(dir, ['custom-instructions.json', 'custom-instructions.md', 'state.json']);
  for (const name of Object.keys(before)) {
    assert.deepEqual(after[name].bytes, before[name].bytes);
    assert.equal(after[name].mtimeMs, before[name].mtimeMs);
  }
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(state.customInstructions.hash, first.hash);
  assert.equal(state.customInstructions.status, 'updated');
});

test('failed and unsupported keep the last good JSON/Markdown and report a sanitized error', async t => {
  const { root, host } = startHost(t);
  const good = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES });
  const dir = auxiliaryDir(root);
  const names = ['memory.json', 'memory.md'];
  await sleep();
  const before = snapshot(dir, names);
  const stateBefore = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));

  const failed = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'failed', error: 'GET https://chatgpt.com/backend-api/memories?token=FIXTURE-TOKEN-0123456789 returned 500 authorization: Bearer fixture-bearer-token-9876543210' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.includes('FIXTURE-TOKEN'), false);
  assert.equal(failed.error.includes('fixture-bearer-token'), false);
  assert.equal(failed.error.includes('https://'), false);
  assert.ok(failed.error.length <= 400);
  await sleep();
  const afterFailed = snapshot(dir, names);
  for (const name of names) {
    assert.deepEqual(afterFailed[name].bytes, before[name].bytes, `${name} must keep the last good bytes`);
    assert.equal(afterFailed[name].mtimeMs, before[name].mtimeMs, `${name} must not be rewritten`);
  }
  const failedState = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(failedState.memory.status, 'failed');
  assert.equal(failedState.memory.hash, stateBefore.memory.hash, 'old hash must be kept');
  assert.equal(failedState.memory.bytes, good.bytes);
  assert.equal(failedState.memory.error.includes('FIXTURE-TOKEN'), false);

  const unsupported = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'unsupported', error: 'endpoint is not available for this account' });
  assert.equal(unsupported.status, 'unsupported');
  await sleep();
  const afterUnsupported = snapshot(dir, names);
  for (const name of names) assert.deepEqual(afterUnsupported[name].bytes, before[name].bytes);
  const unsupportedState = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(unsupportedState.memory.status, 'unsupported');
  assert.equal(unsupportedState.memory.hash, stateBefore.memory.hash);

  const recovered = host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES_CHANGED });
  assert.equal(recovered.status, 'updated');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'memory.json'), 'utf8')), MEMORIES_CHANGED);
});

test('aux rejects wrong workspaces, invalid kinds/statuses and hash mismatches without writing', async t => {
  const { root, host } = startHost(t, [{ id: 'personal' }]);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'team', kind: 'memory', status: 'updated', data: MEMORIES }), /workspace/i);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'unknown-workspace', kind: 'memory', status: 'updated', data: MEMORIES }), /workspace/i);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'personal', kind: 'notes', status: 'updated', data: MEMORIES }), /Invalid auxiliary kind/);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'ok', data: MEMORIES }), /Invalid auxiliary status/);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES, sha256: 'deadbeef' }), /Auxiliary hash mismatch/);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES, sha256: 42 }), /Invalid auxiliary hash/);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: { memories: MEMORIES } }), /Invalid auxiliary data/);
  assert.throws(() => host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'unchanged' }), /Missing auxiliary data/);

  const dir = auxiliaryDir(root);
  assert.equal(fs.existsSync(path.join(dir, 'memory.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'memory.md')), false);
  assert.equal(fs.existsSync(path.join(auxiliaryDir(root, 'team'))), false, 'rejected workspace must not be created');
});

test('state, Markdown and reports contain no tokens, URLs or instruction content', async t => {
  const { root, host } = startHost(t);
  const token = 'FIXTURE-TOKEN-0123456789';
  host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'updated', data: MEMORIES });
  host.handle({ op: 'aux', workspaceId: 'personal', kind: 'customInstructions', status: 'updated', data: INSTRUCTIONS });
  host.handle({ op: 'aux', workspaceId: 'personal', kind: 'customInstructions', status: 'failed', error: `https://chatgpt.com/backend-api/user_system_messages?token=${token} failed; Bearer ${token}` });
  host.handle({ op: 'aux', workspaceId: 'personal', kind: 'memory', status: 'failed', error: 'failure '.repeat(100) });

  const dir = auxiliaryDir(root);
  const stateText = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  assert.equal(stateText.includes(token), false);
  assert.equal(stateText.includes('https://'), false);
  assert.equal(stateText.includes('Fixture user.'), false, 'state must not store instruction content');
  const state = JSON.parse(stateText);
  assert.ok(state.memory.error.length <= 400);
  assert.ok(state.customInstructions.error.length <= 400);
  assert.equal(state.customInstructions.hash, canonicalHash(INSTRUCTIONS), 'failed refresh keeps the old hash');

  for (const name of ['memory.md', 'custom-instructions.md']) {
    const markdown = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(markdown.includes(token), false);
    assert.equal(markdown.includes('https://'), false);
  }

  host.handle({ op: 'workspace-finish', workspaceId: 'personal', errors: [] });
  const finished = host.handle({ op: 'run-finish' });
  const reportText = fs.readFileSync(finished.reportPath, 'utf8');
  assert.equal(reportText.includes(token), false);
  assert.equal(reportText.includes('Fixture user.'), false);
  const report = JSON.parse(reportText);
  assert.equal(report.scopes[0].auxiliary.memory, 'failed');
  assert.equal(report.scopes[0].auxiliary.customInstructions, 'failed');
  assert.equal(report.scopes[0].requests.auxiliary, 2, 'only successful writes count as auxiliary requests');
});
