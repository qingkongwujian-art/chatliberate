import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { BackupHost } from '../backup-host.mjs';
import { BackupRepository, accountKey } from '../backup-repository.mjs';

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

function conversationWithAttachment(id, extra = {}) {
  const payload = conversation(id, extra);
  payload.mapping.a.message = {
    author: { role: 'user' },
    content: { content_type: 'text', parts: ['here is a file'] },
    metadata: { attachments: [{ id: 'file-abc', name: 'a.txt' }] },
  };
  return payload;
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-recovery-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scopePath(root, workspaceId = 'personal') {
  return path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', workspaceId);
}

function enroll(host) {
  host.handle({ op: 'enroll', email: EMAIL, confirmEmail: EMAIL });
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('failed swap rejects the commit and keeps the previous snapshot readable', async t => {
  const root = tempRoot(t);
  const scopeDir = scopePath(root);
  const host = new BackupHost(root);
  enroll(host);
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  const sentV1 = sendConversation(host, 'personal', conversation('transacted', { title: 'Version One', update_time: 1700000100 }));
  const first = host.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'transacted', summary: { updateTime: 1700000100, title: 'Version One' }, ...sentV1 });
  assert.equal(first.item.title, 'Version One');
  host.handle({ op: 'workspace-finish', workspaceId: 'personal', errors: [] });
  host.handle({ op: 'run-finish' });

  const faults = { beforeSwapMeta: () => { throw new Error('simulated disconnect'); } };
  const failing = new BackupHost(root, { repositoryFaults: faults });
  failing.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  const sentV2 = sendConversation(failing, 'personal', conversation('transacted', { title: 'Version Two', update_time: 1700000200 }));
  assert.throws(() => failing.handle({
    op: 'conversation-commit', workspaceId: 'personal', id: 'transacted', summary: { updateTime: 1700000200, title: 'Version Two' }, ...sentV2,
  }), /simulated disconnect/);

  const rawAfter = JSON.parse(fs.readFileSync(path.join(scopeDir, 'conversations', 'transacted', 'raw.json'), 'utf8'));
  assert.equal(rawAfter.title, 'Version One');
  const metaAfter = JSON.parse(fs.readFileSync(path.join(scopeDir, 'conversations', 'transacted', 'meta.json'), 'utf8'));
  assert.equal(metaAfter.title, 'Version One');
  assert.equal(metaAfter.snapshot.valid, true);

  const inspector = new BackupHost(root);
  const inventory = inspector.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  assert.equal(inventory.items.length, 1);
  assert.equal(inventory.items[0].title, 'Version One');
  assert.equal(inventory.items[0].snapshotValid, true);
  assert.doesNotMatch(JSON.stringify(inventory.items), /Version Two/);
  assert.equal(fs.existsSync(path.join(scopeDir, 'conversations', 'transacted', 'raw.previous.json')), false);

  // A retry may resend the bytes from offset 0; the failed transfer must not
  // be left marked complete.
  sendConversation(failing, 'personal', conversation('transacted', { title: 'Version Two', update_time: 1700000200 }));

  delete faults.beforeSwapMeta;
  const retried = failing.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'transacted', summary: { updateTime: 1700000200, title: 'Version Two' }, ...sentV2 });
  assert.equal(retried.item.title, 'Version Two');
  const replaced = JSON.parse(fs.readFileSync(path.join(scopeDir, 'conversations', 'transacted', 'raw.json'), 'utf8'));
  assert.equal(replaced.title, 'Version Two');
  const replacedMeta = JSON.parse(fs.readFileSync(path.join(scopeDir, 'conversations', 'transacted', 'meta.json'), 'utf8'));
  assert.equal(replacedMeta.snapshot.valid, true);
  failing.handle({ op: 'abort', reason: 'test cleanup' });
});

test('partial conversation and file transfers are not counted and are cleaned', async t => {
  const root = tempRoot(t);
  const scopeDir = scopePath(root);
  const host = new BackupHost(root);
  enroll(host);
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });

  const payload = conversation('partial', {
    mapping: {
      root: { id: 'root', parent: null, children: ['a'], message: null },
      a: { id: 'a', parent: 'root', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['x'.repeat(150 * 1024)] } } },
    },
  });
  const bytes = Buffer.from(JSON.stringify(payload));
  assert.ok(bytes.length > CHUNK, 'conversation must span multiple chunks');
  host.handle({ op: 'chunk', workspaceId: 'personal', kind: 'conversation', id: 'partial', data: bytes.subarray(0, CHUNK).toString('base64'), offset: 0, last: false });
  const part = path.join(scopeDir, 'conversations', 'partial', '.raw.part');
  assert.equal(fs.existsSync(part), true);
  host.handle({ op: 'abort', reason: 'simulated disconnect' });
  assert.equal(fs.existsSync(part), false, 'abort must remove the partial transfer');
  assert.equal(fs.existsSync(path.join(scopeDir, 'conversations', 'partial', 'raw.json')), false);
  assert.equal(fs.existsSync(path.join(scopeDir, 'conversations', 'partial', 'meta.json')), false);

  const fresh = new BackupHost(root);
  fresh.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  assert.equal(fresh.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' }).items.length, 0);
  assert.equal(fs.existsSync(part), false);

  const fileBytes = Buffer.alloc(CHUNK + 10, 7);
  fresh.handle({ op: 'chunk', workspaceId: 'personal', kind: 'file', id: 'file-abc', data: fileBytes.subarray(0, CHUNK).toString('base64'), offset: 0, last: false });
  const filePart = path.join(scopeDir, 'files', '.file-abc.part');
  assert.equal(fs.existsSync(filePart), true);
  fresh.handle({ op: 'abort', reason: 'simulated disconnect' });
  assert.equal(fs.existsSync(filePart), false, 'abort must remove the partial file transfer');

  const again = new BackupHost(root);
  again.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  assert.equal(again.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' }).items.length, 0);
  const filesState = JSON.parse(fs.readFileSync(path.join(scopeDir, 'files.json'), 'utf8'));
  assert.equal(filesState.files['file-abc'], undefined, 'aborted file must not be recorded');
  again.handle({ op: 'abort', reason: 'test cleanup' });
});

test('catalog and metadata rebuild from durable raw without inventing freshness', async t => {
  const root = tempRoot(t);
  const scopeDir = scopePath(root);
  const host = new BackupHost(root);
  enroll(host);
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  const one = conversationWithAttachment('one', { title: 'One', update_time: 1700000300 });
  host.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'one', summary: { updateTime: 1700000300, title: 'One' }, ...sendConversation(host, 'personal', one) });
  const two = conversation('two', { title: 'Two', update_time: 1700000400 });
  host.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'two', summary: { updateTime: 1700000400, title: 'Two' }, ...sendConversation(host, 'personal', two) });
  const fileBytes = Buffer.from('attachment-bytes');
  host.handle({ op: 'chunk', workspaceId: 'personal', kind: 'file', id: 'file-abc', data: fileBytes.toString('base64'), offset: 0, last: true, meta: { fileName: 'a.txt', contentType: 'text/plain', bytes: fileBytes.length, sha256: createHash('sha256').update(fileBytes).digest('hex') } });
  host.handle({ op: 'workspace-finish', workspaceId: 'personal', errors: [] });
  host.handle({ op: 'run-finish' });

  fs.rmSync(path.join(scopeDir, 'catalog.json'));
  fs.rmSync(path.join(scopeDir, 'conversations', 'one', 'meta.json'));
  fs.writeFileSync(path.join(scopeDir, 'conversations', 'two', 'meta.json'), 'not json at all');

  const reopened = new BackupHost(root);
  const inventory = reopened.handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  assert.equal(inventory.items.length, 2);
  const byId = Object.fromEntries(inventory.items.map(item => [item.id, item]));
  assert.equal(byId.one.snapshotValid, true);
  assert.equal(byId.one.freshnessTrusted, false);
  assert.equal(byId.one.freshnessReason, 'missing-metadata');
  assert.equal(byId.one.attachments.valid, 1);
  assert.equal(byId.two.snapshotValid, true);
  assert.equal(byId.two.freshnessTrusted, false);
  assert.equal(byId.two.freshnessReason, 'missing-metadata');
  assert.equal(inventory.items.every(item => item.freshnessTrusted === false), true);

  fs.rmSync(path.join(scopeDir, 'files.json'));
  const afterFilesLoss = new BackupHost(root).handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  const oneItem = afterFilesLoss.items.find(item => item.id === 'one');
  assert.equal(oneItem.attachments.unverified, 1, 'rebuilt file entry is counted as unverified');
  const rebuiltFiles = JSON.parse(fs.readFileSync(path.join(scopeDir, 'files.json'), 'utf8'));
  const entry = rebuiltFiles.files['file-abc'];
  assert.equal(entry.state, 'unverified');
  assert.equal(entry.bytes, fileBytes.length);
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
});

test('verify locates raw and attachment corruption without modifying data', async t => {
  const root = tempRoot(t);
  const scopeDir = scopePath(root);
  const host = new BackupHost(root);
  enroll(host);
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  const rawy = conversation('rawy', { title: 'Raw One', update_time: 1700000500 });
  host.handle({ op: 'conversation-commit', workspaceId: 'personal', id: 'rawy', summary: { updateTime: 1700000500, title: 'Raw One' }, ...sendConversation(host, 'personal', rawy) });
  const fileBytes = Buffer.from('valid-file-bytes');
  host.handle({ op: 'chunk', workspaceId: 'personal', kind: 'file', id: 'file-abc', data: fileBytes.toString('base64'), offset: 0, last: true, meta: { fileName: 'a.txt', contentType: 'text/plain', bytes: fileBytes.length, sha256: createHash('sha256').update(fileBytes).digest('hex') } });
  host.handle({ op: 'workspace-finish', workspaceId: 'personal', errors: [] });
  host.handle({ op: 'run-finish' });

  const rawFile = path.join(scopeDir, 'conversations', 'rawy', 'raw.json');
  fs.appendFileSync(rawFile, '\n');
  const filesState = JSON.parse(fs.readFileSync(path.join(scopeDir, 'files.json'), 'utf8'));
  const storedFile = path.join(scopeDir, filesState.files['file-abc'].path);
  fs.writeFileSync(storedFile, 'corrupted-bytes');
  const metaBefore = fs.readFileSync(path.join(scopeDir, 'conversations', 'rawy', 'meta.json'), 'utf8');

  const repository = new BackupRepository(root);
  const verification = repository.verify({ email: EMAIL, workspaceId: 'personal' });
  const rawReport = verification.conversations.find(item => item.id === 'rawy');
  assert.ok(rawReport.issues.includes('raw-hash-mismatch'), `expected raw-hash-mismatch, got ${rawReport.issues.join(',')}`);
  assert.equal(rawReport.snapshotValid, false);
  const fileReport = verification.files.find(item => item.id === 'file-abc');
  assert.ok(fileReport.issues.includes('file-hash-mismatch'), `expected file-hash-mismatch, got ${fileReport.issues.join(',')}`);
  assert.equal(fs.readFileSync(path.join(scopeDir, 'conversations', 'rawy', 'meta.json'), 'utf8'), metaBefore, 'verify must not modify data');

  const inventory = new BackupHost(root).handle({ op: 'inventory', email: EMAIL, workspaceId: 'personal' });
  const item = inventory.items.find(entry => entry.id === 'rawy');
  assert.equal(item.snapshotValid, false);
  assert.equal(item.freshnessTrusted, false);
});

test('exclusive lock rejects concurrent hosts and recovers dead/stale locks', async t => {
  const root = tempRoot(t);
  const lockFile = path.join(root, 'backup.lock');
  const host = new BackupHost(root);
  enroll(host);

  const child = spawn(process.execPath, ['-e', 'const fs=require("fs");fs.writeFileSync(process.argv[1],String(process.pid));console.log("locked");setInterval(()=>{},1000);', lockFile], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { child.kill(); } catch { /* already gone */ } });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('error', reject);
  });
  assert.throws(() => host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] }), /Another backup process is running/);

  child.kill();
  await new Promise(resolve => child.once('close', resolve));
  for (let i = 0; i < 40; i++) {
    try { process.kill(child.pid, 0); await sleep(50); } catch { break; }
  }
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  assert.equal(fs.readFileSync(lockFile, 'utf8').trim(), String(process.pid));
  host.handle({ op: 'abort', reason: 'test cleanup' });
  assert.equal(fs.existsSync(lockFile), false, 'releaseLock removes its own lock');

  fs.writeFileSync(lockFile, '999999');
  host.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] });
  assert.equal(fs.readFileSync(lockFile, 'utf8').trim(), String(process.pid), 'stale pid is replaced');

  const second = new BackupHost(root);
  assert.throws(() => second.handle({ op: 'repo-begin', email: EMAIL, accounts: [{ id: 'personal' }] }), /Another backup process is running/);
  host.handle({ op: 'abort', reason: 'test cleanup' });
});

test('concurrent stale-lock reclaim yields exactly one lock holder', async t => {
  const root = tempRoot(t);
  const host = new BackupHost(root);
  enroll(host);
  const hostUrl = new URL('../backup-host.mjs', import.meta.url).href;
  const script = `import { BackupHost } from ${JSON.stringify(hostUrl)};
const host = new BackupHost(process.argv[1]);
try {
  host.handle({ op: 'repo-begin', email: '${EMAIL}', accounts: [{ id: 'personal' }] });
  console.log('HOLDER');
  setTimeout(() => { host.handle({ op: 'abort', reason: 'done' }); process.exit(0); }, 700);
} catch (error) {
  console.log('LOSER:' + error.message);
  process.exit(0);
}`;
  for (let round = 0; round < 3; round += 1) {
    // Every round starts with the same stale lock both hosts must reclaim.
    fs.writeFileSync(path.join(root, 'backup.lock'), '999999');
    const children = [0, 1].map(() => spawn(process.execPath, ['--input-type=module', '-e', script, root], { stdio: ['ignore', 'pipe', 'inherit'] }));
    const outputs = await Promise.all(children.map(child => new Promise((resolve, reject) => {
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.once('error', reject);
      child.once('close', () => resolve(output));
    })));
    const holders = outputs.filter(output => output.includes('HOLDER')).length;
    assert.equal(holders, 1, `round ${round}: exactly one host may hold the reclaimed lock (${outputs.join(' | ')})`);
    assert.ok(outputs.some(output => /LOSER:.*(Another backup process is running|Lock guard is busy)/.test(output)), `round ${round}: the loser must be refused (${outputs.join(' | ')})`);
    assert.equal(fs.existsSync(path.join(root, 'backup.lock')), false, 'the winner releases the lock');
    assert.equal(fs.existsSync(path.join(root, 'backup.lock.guard')), false, 'no guard is left behind');
  }
});
