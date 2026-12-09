import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BackupHost } from '../backup-host.mjs';
import { accountKey } from '../backup-repository.mjs';

// Ticket 06: derived Markdown and INDEX.md are rebuilt only for affected
// conversations. Every test drives the real host protocol (index-page / plan /
// conversation-commit / chunk / workspace-finish / run-finish) against a
// throwaway repository root.

const EMAIL = 'fixture@example.invalid';
const CHUNK = 96 * 1024;
const IMAGE_DATA = Buffer.from('fake-png-bytes-one\n');

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function conversation(id, { title = id, updateTime = 1700000001, createTime = 1700000000 } = {}) {
  return {
    conversation_id: id,
    title,
    create_time: createTime,
    update_time: updateTime,
    current_node: 'a',
    mapping: {
      root: { id: 'root', parent: null, children: ['a'], message: null },
      a: { id: 'a', parent: 'root', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['ANSWER'] } } },
    },
  };
}

// Image asset pointers are the link form the core renderer resolves through the
// fileId -> extension map, so a repair visibly changes the derived link.
function conversationWithImage(id, fileId, options) {
  const payload = conversation(id, options);
  payload.mapping.a.message = {
    author: { role: 'user' },
    content: { content_type: 'multimodal_text', parts: ['look', { content_type: 'image_asset_pointer', asset_pointer: `file-service://${fileId}` }] },
  };
  return payload;
}

function listing(id, { title = id, updateTime, archived = false, projectId = null, projectName = null } = {}) {
  return { id, title, update_time: updateTime, create_time: 1700000000, is_archived: archived, _projectId: projectId, _projectName: projectName };
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-markdown-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scopePath(root, workspaceId = 'personal') {
  return path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', workspaceId);
}

function readMeta(root, id, workspaceId = 'personal') {
  return JSON.parse(fs.readFileSync(path.join(scopePath(root, workspaceId), 'conversations', id, 'meta.json'), 'utf8'));
}

// Mirrors the core obsidianFilename + markdownExportPath layout rules so tests
// assert the observable tree, not a copy of an internal helper.
function mdName(title, id, createTime = 1700000000) {
  const date = new Date(createTime * 1000).toISOString().slice(0, 10);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  return `${date} ${slug} ${id.slice(0, 8)}.md`;
}
function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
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

function publishIndex(host, workspaceId, items) {
  const size = 200;
  for (let offset = 0; offset < items.length; offset += size) {
    const last = offset + size >= items.length;
    page(host, workspaceId, items.slice(offset, offset + size), { done: last, complete: last });
  }
  if (!items.length) page(host, workspaceId, [], { done: true, complete: true });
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

function sendFile(host, workspaceId, fileId, data, meta) {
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

function finish(host, workspaceId) {
  return host.handle({ op: 'workspace-finish', workspaceId, indexComplete: true, errors: [], stats: {} });
}

// Complete first run: publish the whole index, commit every planned payload.
// `complete` may be false when the fixture deliberately leaves an attachment
// missing (the body is still durable, the run is honestly partial).
function firstRun(root, items, payloads, { complete = true } = {}) {
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  publishIndex(host, 'personal', items);
  const planned = planAll(host, 'personal');
  for (const item of planned.items) {
    assert.ok(payloads.has(item.id), `missing payload for ${item.id}`);
    commit(host, 'personal', payloads.get(item.id), item.summary);
  }
  const finished = finish(host, 'personal');
  assert.equal(finished.state, complete ? 'complete' : 'partial');
  assert.equal(host.handle({ op: 'run-finish' }).state, complete ? 'complete' : 'partial');
  return { host, planned, finished };
}

function nextRun(root, items, payloads = new Map()) {
  const host = new BackupHost(root);
  begin(host);
  publishIndex(host, 'personal', items);
  const planned = planAll(host, 'personal');
  for (const item of planned.items) {
    if (payloads.has(item.id)) commit(host, 'personal', payloads.get(item.id), item.summary);
  }
  return { host, planned };
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function assertNoAggregates(root) {
  const scope = scopePath(root);
  assert.equal(fs.existsSync(path.join(scope, 'conversations.json')), false, 'routine runs must not write conversations.json');
  assert.equal(fs.existsSync(path.join(root, 'runs')), false, 'routine runs must not create legacy run directories');
  assert.deepEqual(walkFiles(root).filter(file => file.toLowerCase().endsWith('.zip')), [], 'routine runs must not create ZIPs');
}

function fileState(file) {
  const stat = fs.statSync(file);
  return { sha256: sha256(fs.readFileSync(file)), mtimeMs: stat.mtimeMs };
}

test('a new conversation produces markdown and INDEX.md under the scope', async t => {
  const root = tempRoot(t);
  const { finished } = firstRun(
    root,
    [listing('conv-a', { title: 'Alpha', updateTime: 1700000100 })],
    new Map([['conv-a', conversation('conv-a', { title: 'Alpha', updateTime: 1700000100 })]]),
  );
  assert.equal(finished.counts.markdownWritten, 1);
  assert.equal(finished.counts.markdownRepaired, 0);
  assert.equal(finished.counts.markdownUnchanged, 0);
  assert.equal(finished.counts.markdownIndexUpdated, true);

  const scope = scopePath(root);
  const expectedPath = `markdown/${mdName('Alpha', 'conv-a')}`;
  const meta = readMeta(root, 'conv-a');
  assert.equal(meta.markdown.path, expectedPath);
  assert.match(meta.markdown.sha256, /^[0-9a-f]{64}$/);
  assert.match(meta.markdown.layoutHash, /^[0-9a-f]{64}$/);
  assert.match(meta.markdown.builtAt, /^\d{4}-\d{2}-\d{2}T/);
  const rawBytes = fs.readFileSync(path.join(scope, 'conversations', 'conv-a', 'raw.json'));
  assert.equal(meta.markdown.sourceHash, sha256(rawBytes));

  const markdownFile = path.join(scope, ...expectedPath.split('/'));
  const markdown = fs.readFileSync(markdownFile, 'utf8');
  assert.equal(sha256(markdown), meta.markdown.sha256);
  assert.match(markdown, /^---\ntitle: "Alpha"/);
  assert.match(markdown, /# Alpha/);
  assert.match(markdown, /\*\*Assistant\*\*.*ANSWER/s);

  const index = fs.readFileSync(path.join(scope, 'INDEX.md'), 'utf8');
  assert.match(index, /^# ChatLiberate Export Index/);
  assert.match(index, new RegExp(expectedPath.split('/').map(part => encodeURIComponent(part)).join('/')));
  assert.match(index, /Alpha/);
  assertNoAggregates(root);
});

test('an unchanged second run does not rewrite markdown or INDEX.md', async t => {
  const root = tempRoot(t);
  const items = [listing('conv-a', { title: 'Alpha', updateTime: 1700000100 })];
  firstRun(root, items, new Map([['conv-a', conversation('conv-a', { title: 'Alpha', updateTime: 1700000100 })]]));
  const scope = scopePath(root);
  const meta = readMeta(root, 'conv-a');
  const markdownFile = path.join(scope, ...meta.markdown.path.split('/'));
  const indexFile = path.join(scope, 'INDEX.md');
  // A past mtime makes any accidental rewrite detectable.
  const past = new Date('2020-01-02T03:04:05.000Z');
  fs.utimesSync(markdownFile, past, past);
  fs.utimesSync(indexFile, past, past);
  const beforeMarkdown = fileState(markdownFile);
  const beforeIndex = fileState(indexFile);
  const beforeRaw = fileState(path.join(scope, 'conversations', 'conv-a', 'raw.json'));

  const { planned, host } = nextRun(root, items);
  assert.deepEqual(planned.items, []);
  const finished = finish(host, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.markdownWritten, 0);
  assert.equal(finished.counts.markdownRepaired, 0);
  assert.equal(finished.counts.markdownUnchanged, 1);
  assert.equal(finished.counts.markdownIndexUpdated, false);
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  assert.deepEqual(fileState(markdownFile), beforeMarkdown, 'unchanged markdown must keep bytes and mtime');
  assert.deepEqual(fileState(indexFile), beforeIndex, 'unchanged INDEX.md must keep bytes and mtime');
  assert.deepEqual(fileState(path.join(scope, 'conversations', 'conv-a', 'raw.json')), beforeRaw);
  assertNoAggregates(root);
});

test('a title rename writes the new path, removes the old one and never touches raw', async t => {
  const root = tempRoot(t);
  firstRun(
    root,
    [listing('conv-a', { title: 'Original', updateTime: 1700000100 })],
    new Map([['conv-a', conversation('conv-a', { title: 'Original', updateTime: 1700000100 })]]),
  );
  const scope = scopePath(root);
  const oldPath = `markdown/${mdName('Original', 'conv-a')}`;
  assert.equal(readMeta(root, 'conv-a').markdown.path, oldPath);
  const rawFile = path.join(scope, 'conversations', 'conv-a', 'raw.json');

  const renamed = conversation('conv-a', { title: 'Renamed', updateTime: 1700000100 });
  const { planned, host } = nextRun(
    root,
    [listing('conv-a', { title: 'Renamed', updateTime: 1700000100 })],
    new Map([['conv-a', renamed]]),
  );
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]), [['conv-a', 'changed']]);
  const rawAfterCommit = fileState(rawFile);
  const finished = finish(host, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.markdownRepaired, 1);
  assert.equal(finished.counts.markdownWritten, 0);
  assert.equal(finished.counts.markdownUnchanged, 0);

  const newPath = `markdown/${mdName('Renamed', 'conv-a')}`;
  assert.notEqual(newPath, oldPath);
  assert.equal(readMeta(root, 'conv-a').markdown.path, newPath);
  assert.equal(fs.existsSync(path.join(scope, ...oldPath.split('/'))), false, 'old derived path must be removed');
  assert.match(fs.readFileSync(path.join(scope, ...newPath.split('/')), 'utf8'), /# Renamed/);
  assert.deepEqual(fileState(rawFile), rawAfterCommit, 'deriving markdown must not modify raw.json');
  const index = fs.readFileSync(path.join(scope, 'INDEX.md'), 'utf8');
  assert.match(index, /Renamed/);
  assert.doesNotMatch(index, /Original/);
  assertNoAggregates(root);
});

test('archive and project moves relocate derived files without touching raw', async t => {
  const root = tempRoot(t);
  firstRun(
    root,
    [
      listing('conv-arch', { title: 'Archive Me', updateTime: 1700000100 }),
      listing('conv-proj', { title: 'Project Me', updateTime: 1700000200 }),
    ],
    new Map([
      ['conv-arch', conversation('conv-arch', { title: 'Archive Me', updateTime: 1700000100 })],
      ['conv-proj', conversation('conv-proj', { title: 'Project Me', updateTime: 1700000200 })],
    ]),
  );
  const scope = scopePath(root);
  const oldArch = `markdown/${mdName('Archive Me', 'conv-arch')}`;
  const oldProj = `markdown/${mdName('Project Me', 'conv-proj')}`;
  assert.equal(readMeta(root, 'conv-arch').markdown.path, oldArch);
  assert.equal(readMeta(root, 'conv-proj').markdown.path, oldProj);
  const rawArchFile = path.join(scope, 'conversations', 'conv-arch', 'raw.json');
  const rawProjFile = path.join(scope, 'conversations', 'conv-proj', 'raw.json');

  // The listing annotations change; the raw conversation bodies do not.
  const { planned, host } = nextRun(
    root,
    [
      listing('conv-arch', { title: 'Archive Me', updateTime: 1700000100, archived: true }),
      listing('conv-proj', { title: 'Project Me', updateTime: 1700000200, projectId: 'g-road', projectName: 'Roadmap' }),
    ],
    new Map([
      ['conv-arch', conversation('conv-arch', { title: 'Archive Me', updateTime: 1700000100 })],
      ['conv-proj', conversation('conv-proj', { title: 'Project Me', updateTime: 1700000200 })],
    ]),
  );
  assert.deepEqual(planned.items.map(item => [item.id, item.reason]).sort(), [
    ['conv-arch', 'changed'],
    ['conv-proj', 'changed'],
  ]);
  const rawArchAfter = fileState(rawArchFile);
  const rawProjAfter = fileState(rawProjFile);
  const finished = finish(host, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.markdownRepaired, 2);
  assert.equal(finished.counts.markdownUnchanged, 0);

  const newArch = `markdown/archived/${mdName('Archive Me', 'conv-arch')}`;
  const newProj = `markdown/projects/${slugify('Roadmap')}/${mdName('Project Me', 'conv-proj')}`;
  assert.equal(readMeta(root, 'conv-arch').markdown.path, newArch);
  assert.equal(readMeta(root, 'conv-proj').markdown.path, newProj);
  assert.equal(readMeta(root, 'conv-arch').listing.archived, true);
  assert.equal(readMeta(root, 'conv-proj').listing.projectName, 'Roadmap');
  assert.equal(fs.existsSync(path.join(scope, ...newArch.split('/'))), true);
  assert.equal(fs.existsSync(path.join(scope, ...newProj.split('/'))), true);
  assert.equal(fs.existsSync(path.join(scope, ...oldArch.split('/'))), false);
  assert.equal(fs.existsSync(path.join(scope, ...oldProj.split('/'))), false);
  assert.match(fs.readFileSync(path.join(scope, ...newProj.split('/')), 'utf8'), /^project: "Roadmap"$/m);
  const index = fs.readFileSync(path.join(scope, 'INDEX.md'), 'utf8');
  assert.match(index, /## Archived/);
  assert.match(index, /### Roadmap/);
  assert.deepEqual(fileState(rawArchFile), rawArchAfter);
  assert.deepEqual(fileState(rawProjFile), rawProjAfter);
  assertNoAggregates(root);
});

test('an attachment repair updates only the affected derived link', async t => {
  const root = tempRoot(t);
  const items = [
    listing('conv-image', { title: 'Picture', updateTime: 1700000100 }),
    listing('conv-plain', { title: 'Plain', updateTime: 1700000050 }),
  ];
  firstRun(
    root,
    items,
    new Map([
      ['conv-image', conversationWithImage('conv-image', 'file-img', { title: 'Picture', updateTime: 1700000100 })],
      ['conv-plain', conversation('conv-plain', { title: 'Plain', updateTime: 1700000050 })],
    ]),
    { complete: false },
  );
  const scope = scopePath(root);
  const imagePath = readMeta(root, 'conv-image').markdown.path;
  const plainPath = readMeta(root, 'conv-plain').markdown.path;
  const imageFile = path.join(scope, ...imagePath.split('/'));
  const plainFile = path.join(scope, ...plainPath.split('/'));
  assert.match(fs.readFileSync(imageFile, 'utf8'), /!\[image\]\(\.\.\/files\/file-img\)/, 'unknown extension before repair');
  const plainBefore = fileState(plainFile);

  const { planned, host } = nextRun(root, items);
  assert.deepEqual(planned.items.map(item => [item.id, item.reason, item.fileIds]), [
    ['conv-image', 'attachment-repair', ['file-img']],
  ]);
  const repaired = sendFile(host, 'personal', 'file-img', IMAGE_DATA, {
    fileName: 'file-img.png',
    contentType: 'image/png',
    bytes: IMAGE_DATA.length,
    sha256: sha256(IMAGE_DATA),
  });
  assert.equal(repaired.file.state, 'valid');
  const finished = finish(host, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.markdownRepaired, 1);
  assert.equal(finished.counts.markdownUnchanged, 1);
  assert.equal(finished.counts.markdownWritten, 0);

  assert.match(fs.readFileSync(imageFile, 'utf8'), /!\[image\]\(\.\.\/files\/file-img\.png\)/, 'repaired extension must appear in the link');
  assert.deepEqual(fileState(plainFile), plainBefore, 'an unrelated conversation must not be rewritten');
  assert.equal(readMeta(root, 'conv-plain').markdown.path, plainPath);
  assertNoAggregates(root);
});

test('a missing derived file is repaired at workspace finish', async t => {
  const root = tempRoot(t);
  firstRun(
    root,
    [listing('conv-a', { title: 'Alpha', updateTime: 1700000100 })],
    new Map([['conv-a', conversation('conv-a', { title: 'Alpha', updateTime: 1700000100 })]]),
  );
  const scope = scopePath(root);
  const metaBefore = readMeta(root, 'conv-a');
  const markdownFile = path.join(scope, ...metaBefore.markdown.path.split('/'));
  assert.equal(fs.existsSync(markdownFile), true);
  fs.rmSync(markdownFile);

  const { planned, host } = nextRun(root, [listing('conv-a', { title: 'Alpha', updateTime: 1700000100 })]);
  assert.deepEqual(planned.items, []);
  const finished = finish(host, 'personal');
  assert.equal(finished.state, 'complete');
  assert.equal(finished.counts.markdownRepaired, 1);
  assert.equal(finished.counts.markdownUnchanged, 0);
  assert.equal(finished.counts.markdownWritten, 0);
  assert.equal(fs.existsSync(markdownFile), true);
  assert.equal(sha256(fs.readFileSync(markdownFile)), metaBefore.markdown.sha256, 'repaired file must match the recorded hash');
  assert.equal(readMeta(root, 'conv-a').markdown.path, metaBefore.markdown.path);
  assertNoAggregates(root);
});
