import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { BackupHost } from '../backup-host.mjs';
import { accountKey, canonicalHash } from '../backup-repository.mjs';

// Ticket 11: on-demand offline ZIP export from the verified repository. Every
// test drives the real host protocol against a throwaway root, disables the
// network and inspects the ZIP with fflate.

const EMAIL = 'fixture@example.invalid';
const CHUNK = 96 * 1024;
const MEMORIES = [{ id: 'mem-1', content: 'I prefer dark mode.', enabled: true, updated_at: 1700000000 }];
const INSTRUCTIONS = { about_user: 'Fixture user.', about_model: 'Answer briefly.' };

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-zip-export-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Any network attempt during an export is a failure, not just an error to catch.
function offline(t) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    throw new Error('network disabled in offline export test');
  };
  t.after(() => { globalThis.fetch = original; });
  return () => calls;
}

function scopePath(root, workspaceId = 'personal') {
  return path.join(root, 'repository', 'accounts', accountKey(EMAIL), 'workspaces', workspaceId);
}

function enroll(host) {
  host.handle({ op: 'enroll', email: EMAIL, confirmEmail: EMAIL });
}

function begin(host, accounts = [{ id: 'personal' }]) {
  return host.handle({ op: 'repo-begin', email: EMAIL, accounts, trigger: 'manual' });
}

function listing(spec) {
  return {
    id: spec.id,
    title: spec.title,
    create_time: spec.updateTime - 100,
    update_time: spec.updateTime,
    is_archived: spec.archived === true,
    _projectId: spec.projectId ?? null,
    _projectName: spec.projectName ?? null,
  };
}

function buildConversation(spec) {
  const mapping = {
    root: { id: 'root', parent: null, children: ['u'], message: null },
    u: {
      id: 'u',
      parent: 'root',
      children: ['a', 'b'],
      message: {
        author: { role: 'user' },
        content: { content_type: 'text', parts: ['QUESTION'] },
        ...(spec.ordinary
          ? { metadata: { attachments: [{ id: spec.ordinary.fileId, name: spec.ordinary.fileName }] } }
          : {}),
      },
    },
    a: {
      id: 'a',
      parent: 'u',
      children: [],
      message: {
        author: { role: 'assistant' },
        content: {
          content_type: 'text',
          parts: [spec.generated ? `ANSWER-A [download](sandbox:/mnt/data/${spec.generated.fileName})` : 'ANSWER-A'],
        },
      },
    },
    b: {
      id: 'b',
      parent: 'u',
      children: [],
      message: {
        author: { role: 'assistant' },
        content: spec.image
          ? {
            content_type: 'multimodal_text',
            parts: [{ content_type: 'image_asset_pointer', asset_pointer: `file-service://${spec.image.fileId}` }, 'IMAGE ANSWER'],
          }
          : { content_type: 'text', parts: ['ANSWER-B'] },
      },
    },
  };
  return {
    conversation_id: spec.id,
    title: spec.title,
    create_time: spec.updateTime - 100,
    update_time: spec.updateTime,
    current_node: 'b',
    mapping,
    ...(spec.archived ? { is_archived: true } : {}),
    ...(spec.projectName ? { _projectName: spec.projectName } : {}),
    ...(spec.projectId ? { gizmo_id: spec.projectId } : {}),
  };
}

function publishIndex(host, workspaceId, items) {
  for (let offset = 0; offset < items.length; offset += 200) {
    const last = offset + 200 >= items.length;
    host.handle({ op: 'index-page', workspaceId, items: items.slice(offset, offset + 200), done: last, complete: last });
  }
  if (!items.length) host.handle({ op: 'index-page', workspaceId, items: [], done: true, complete: true });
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

function sendFile(host, workspaceId, fileId, data, meta) {
  for (let offset = 0; offset < data.length || offset === 0; offset += CHUNK) {
    const chunk = data.subarray(offset, offset + CHUNK);
    const last = offset + CHUNK >= data.length;
    const result = host.handle({ op: 'chunk', workspaceId, kind: 'file', id: fileId, data: chunk.toString('base64'), offset, last, meta });
    if (last) return result;
  }
  return undefined;
}

function conversationRefs(host, workspaceId, id) {
  return host.handle({ op: 'conversation-refs', workspaceId, id }).refs;
}

// Commit one conversation from a spec, then transfer the attachments discovered
// from its raw snapshot. This mirrors a real run: the host decides file ids.
function commitSpec(host, workspaceId, spec) {
  const raw = buildConversation(spec);
  const sent = send(host, workspaceId, raw);
  host.handle({ op: 'conversation-commit', workspaceId, id: raw.conversation_id, summary: listing(spec), ...sent });
  const refs = conversationRefs(host, workspaceId, raw.conversation_id);
  const expected = [spec.ordinary, spec.image, spec.generated].filter(Boolean).length;
  assert.equal(refs.length, expected, `${spec.id} must expose the fixture attachments`);
  const files = [];
  for (const ref of refs) {
    const file = ref.type === 'image' ? spec.image : (ref.metadata?.sandboxPath ? spec.generated : spec.ordinary);
    assert.ok(file, `unexpected attachment reference ${ref.fileId} in ${spec.id}`);
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
    const meta = { fileName: file.fileName, contentType: file.contentType, bytes: data.length, sha256: sha256(data) };
    const result = sendFile(host, workspaceId, ref.fileId, data, meta);
    assert.equal(result.file.state, 'valid');
    files.push({ fileId: ref.fileId, data, zipName: `files/${ref.fileId}${path.extname(file.fileName)}` });
  }
  return { raw, files };
}

function seedScope(host, workspaceId, specs, auxiliary = {}) {
  publishIndex(host, workspaceId, specs.map(listing));
  const committed = new Map();
  for (const spec of specs) committed.set(spec.id, commitSpec(host, workspaceId, spec));
  if (auxiliary.memory) {
    host.handle({ op: 'aux', workspaceId, kind: 'memory', status: 'updated', data: auxiliary.memory });
  }
  if (auxiliary.customInstructions) {
    host.handle({ op: 'aux', workspaceId, kind: 'customInstructions', status: 'updated', data: auxiliary.customInstructions });
  }
  const finished = host.handle({ op: 'workspace-finish', workspaceId, indexComplete: true, errors: [], stats: {} });
  assert.equal(finished.state, 'complete');
  return committed;
}

function exportZip(host, options = {}) {
  const result = host.handle({ op: 'repo-export-zip', email: EMAIL, ...options });
  return new Map(result.exports.map(item => [item.workspaceId, item]));
}

function readZip(item) {
  return unzipSync(new Uint8Array(fs.readFileSync(item.path)));
}

function markdownLinks(markdown) {
  return [...markdown.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]);
}

function resolveLink(fromEntry, link) {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromEntry), link));
}

// Fixture scopes shared by the first tests.
const PERSONAL_SPECS = [
  {
    id: 'c-branch',
    title: 'Branchy',
    updateTime: 1700000100,
    ordinary: { fileId: 'file-ordinary', fileName: 'notes.txt', contentType: 'text/plain', data: Buffer.from('ordinary attachment\n') },
    image: { fileId: 'file-image', fileName: 'file-image.png', contentType: 'image/png', data: Buffer.from('PNG-BYTES') },
    generated: { fileName: 'generated.csv', contentType: 'text/csv', data: Buffer.from('a,b\n1,2\n') },
  },
  {
    id: 'c-project',
    title: 'Project Chat',
    updateTime: 1700000200,
    projectName: 'My Project',
    projectId: 'gizmo-1',
    ordinary: { fileId: 'file-project', fileName: 'brief.txt', contentType: 'text/plain', data: Buffer.from('project brief\n') },
  },
  {
    id: 'c-archived',
    title: 'Archived Chat',
    updateTime: 1700000300,
    archived: true,
    ordinary: { fileId: 'file-archived', fileName: 'old.txt', contentType: 'text/plain', data: Buffer.from('archived bytes\n') },
  },
];

const TEAM_SPECS = [
  {
    id: 'c-team',
    title: 'Team Branchy',
    updateTime: 1700000500,
    ordinary: { fileId: 'file-team', fileName: 'team.txt', contentType: 'text/plain', data: Buffer.from('team-only bytes\n') },
  },
];

test('offline export writes a scope-isolated legacy ZIP and never touches the network', async t => {
  const root = tempRoot(t);
  const networkCalls = offline(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host, [{ id: 'personal' }, { id: 'team' }]);
  const personal = seedScope(host, 'personal', PERSONAL_SPECS, { memory: MEMORIES, customInstructions: INSTRUCTIONS });
  const team = seedScope(host, 'team', TEAM_SPECS);
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  // Routine backups must not create aggregates, ZIPs or an exports directory.
  assert.equal(fs.existsSync(path.join(root, 'exports')), false);
  assert.equal(fs.existsSync(path.join(scopePath(root, 'personal'), 'conversations.json')), false);
  assert.equal(fs.existsSync(path.join(scopePath(root, 'personal'), 'export-stats.json')), false);

  // A second complete listing that omits the archived chat marks it cloud-missing.
  const second = new BackupHost(root);
  begin(second, [{ id: 'personal' }, { id: 'team' }]);
  publishIndex(second, 'personal', [listing(PERSONAL_SPECS[0]), listing(PERSONAL_SPECS[1])]);
  publishIndex(second, 'team', TEAM_SPECS.map(listing));
  assert.equal(second.handle({ op: 'workspace-finish', workspaceId: 'personal', indexComplete: true, errors: [], stats: {} }).state, 'complete');
  assert.equal(second.handle({ op: 'workspace-finish', workspaceId: 'team', indexComplete: true, errors: [], stats: {} }).state, 'complete');
  assert.equal(second.handle({ op: 'run-finish' }).state, 'complete');
  assert.equal(networkCalls(), 0);

  const exports = exportZip(second);
  assert.deepEqual([...exports.keys()].sort(), ['personal', 'team']);

  const personalExport = exports.get('personal');
  assert.ok(personalExport.path.startsWith(path.join(root, 'exports') + path.sep), 'export stays inside <root>/exports');
  assert.equal(personalExport.state, 'complete');
  assert.equal(personalExport.conversations, 3);
  assert.equal(personalExport.files, 5);
  assert.equal(personalExport.cloudMissing, 1);
  assert.equal(personalExport.missing, 0);
  assert.ok(personalExport.bytes > 0);
  assert.equal(networkCalls(), 0, 'reading the repository must not request anything');

  const zip = readZip(personalExport);
  const names = Object.keys(zip);
  assert.deepEqual(names, [...names].sort(), 'ZIP entries are sorted');
  for (const name of names) {
    assert.match(name, /^(INDEX\.md|manifest\.json|conversations\.json|memory\.(json|md)|custom-instructions\.(json|md)|files\/[A-Za-z0-9._-]+|markdown\/.+)$/);
  }

  const expectedFiles = new Map();
  for (const committed of personal.values()) for (const file of committed.files) expectedFiles.set(file.zipName, file.data);
  assert.deepEqual([...expectedFiles.keys()].sort(), names.filter(name => name.startsWith('files/')).sort());
  for (const [name, data] of expectedFiles) assert.deepEqual(Buffer.from(zip[name]), data);

  // conversations.json keeps the raw OpenAI shape and every branch node.
  const conversations = JSON.parse(Buffer.from(zip['conversations.json']).toString('utf8'));
  assert.equal(conversations.length, 3);
  const branchy = conversations.find(conv => conv.conversation_id === 'c-branch');
  assert.deepEqual(branchy.mapping, personal.get('c-branch').raw.mapping);
  assert.deepEqual(branchy.mapping.u.children, ['a', 'b']);
  assert.equal(branchy.mapping.b.message.content.parts[1], 'IMAGE ANSWER');
  const archived = conversations.find(conv => conv.conversation_id === 'c-archived');
  assert.equal(archived.is_archived, true, 'cloud-missing retained records stay in the export');

  // INDEX.md classifies projects/archived like the repository scope and every
  // link resolves to a Markdown entry this ZIP actually contains.
  const index = Buffer.from(zip['INDEX.md']).toString('utf8');
  assert.match(index, /## Projects/);
  assert.match(index, /### My Project/);
  assert.match(index, /## Archived/);
  assert.match(index, /## Chats/);
  const indexLinks = markdownLinks(index);
  assert.ok(indexLinks.length >= 3);
  for (const link of indexLinks) {
    const target = decodeURIComponent(link);
    assert.equal(Object.hasOwn(zip, target), true, `INDEX link ${target} must exist in the ZIP`);
  }
  assert.ok(indexLinks.some(link => decodeURIComponent(link).startsWith('markdown/projects/my-project/')));
  assert.ok(indexLinks.some(link => decodeURIComponent(link).startsWith('markdown/archived/')));

  // Markdown keeps both branches and points images/attachments at included files.
  const branchyEntry = names.find(name => name.startsWith('markdown/') && name.includes('branchy'));
  assert.ok(branchyEntry, 'branchy markdown must exist');
  const branchyMarkdown = Buffer.from(zip[branchyEntry]).toString('utf8');
  assert.match(branchyMarkdown, /## Branch 1 \(active\)/);
  assert.match(branchyMarkdown, /## Branch 2/);
  assert.match(branchyMarkdown, /ANSWER-A/);
  assert.match(branchyMarkdown, /IMAGE ANSWER/);
  assert.match(branchyMarkdown, /## Attachments/);
  const branchLinks = markdownLinks(branchyMarkdown);
  assert.ok(branchLinks.length >= 2);
  for (const link of branchLinks) {
    const target = resolveLink(branchyEntry, link);
    assert.equal(Object.hasOwn(zip, target), true, `markdown link ${link} must resolve inside the ZIP`);
  }
  assert.ok(branchLinks.some(link => link.endsWith(`${path.posix.sep === '/' ? '/' : '/'}file-image.png`)) || branchLinks.some(link => link.includes('file-image.png')));

  // Auxiliary data is exported at the ZIP root.
  assert.deepEqual(JSON.parse(Buffer.from(zip['memory.json']).toString('utf8')), MEMORIES);
  assert.match(Buffer.from(zip['memory.md']).toString('utf8'), /dark mode/);
  assert.deepEqual(JSON.parse(Buffer.from(zip['custom-instructions.json']).toString('utf8')), INSTRUCTIONS);
  assert.match(Buffer.from(zip['custom-instructions.md']).toString('utf8'), /Fixture user/);

  const manifest = JSON.parse(Buffer.from(zip['manifest.json']).toString('utf8'));
  assert.deepEqual(manifest.scope, { email: EMAIL, workspaceId: 'personal' });
  assert.equal(typeof manifest.exportedAt, 'string');
  assert.equal(manifest.state, 'complete');
  assert.equal(manifest.conversations, 3);
  assert.equal(manifest.files, 5);
  assert.deepEqual(manifest.cloudMissing, ['c-archived']);
  assert.deepEqual(manifest.missing, []);
  assert.deepEqual(manifest.corrupt, []);
  assert.deepEqual(manifest.unverified, []);
  assert.equal(manifest.auxiliary.memory.status, 'updated');
  assert.equal(manifest.auxiliary.memory.included, true);
  assert.equal(manifest.auxiliary.customInstructions.included, true);

  // Scope isolation: the same conversation id and different bytes stay apart.
  const teamExport = exports.get('team');
  assert.equal(teamExport.state, 'complete');
  const teamZip = readZip(teamExport);
  const teamNames = Object.keys(teamZip);
  assert.equal(teamNames.includes('files/file-ordinary.txt'), false);
  assert.equal(teamNames.includes('files/file-image.png'), false);
  assert.equal(teamNames.includes('files/file-team.txt'), true);
  for (const name of teamNames.filter(name => name.startsWith('files/'))) {
    assert.equal(names.includes(name), false, `${name} must not be shared across scopes`);
  }
  const teamConversations = JSON.parse(Buffer.from(teamZip['conversations.json']).toString('utf8'));
  assert.equal(teamConversations.length, 1);
  assert.equal(teamConversations[0].conversation_id, 'c-team');
  assert.equal(teamConversations[0].title, 'Team Branchy');
  assert.deepEqual(teamConversations[0].mapping, team.get('c-team').raw.mapping);
  const teamManifest = JSON.parse(Buffer.from(teamZip['manifest.json']).toString('utf8'));
  assert.deepEqual(teamManifest.scope, { email: EMAIL, workspaceId: 'team' });
  assert.deepEqual(teamManifest.cloudMissing, []);
  assert.equal(teamManifest.auxiliary.memory.included, false);

  // Only the final ZIPs exist; no temporary files survive the atomic write.
  for (const name of fs.readdirSync(path.join(root, 'exports'))) assert.match(name, /\.zip$/);
  assert.equal(networkCalls(), 0);
});

test('missing and corrupt repository bytes are reported and force a partial manifest', async t => {
  const root = tempRoot(t);
  offline(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const specs = [
    {
      id: 'c-doc',
      title: 'Kept Chat',
      updateTime: 1700000100,
      ordinary: { fileId: 'file-doc', fileName: 'doc.txt', contentType: 'text/plain', data: Buffer.from('kept bytes\n') },
      image: { fileId: 'file-gone', fileName: 'file-gone.png', contentType: 'image/png', data: Buffer.from('GONE-IMAGE') },
    },
    {
      id: 'c-bad',
      title: 'Bad File',
      updateTime: 1700000200,
      ordinary: { fileId: 'file-bad', fileName: 'bad.txt', contentType: 'text/plain', data: Buffer.from('original bytes\n') },
    },
    { id: 'c-raw', title: 'Broken Raw', updateTime: 1700000300 },
  ];
  const committed = seedScope(host, 'personal', specs);
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const scope = scopePath(root);
  // Delete one attachment (missing), rewrite another with the same length
  // (corrupt hash) and truncate one raw snapshot (corrupt conversation).
  fs.rmSync(path.join(scope, 'files', 'file-gone.png'));
  fs.writeFileSync(path.join(scope, 'files', 'file-bad.txt'), Buffer.from('TAMPERED BYTES\n'));
  fs.writeFileSync(path.join(scope, 'conversations', 'c-raw', 'raw.json'), '{"conversation_id":"c-raw"');

  const exports = exportZip(new BackupHost(root));
  const item = exports.get('personal');
  assert.equal(item.state, 'partial');
  assert.equal(item.conversations, 2);
  assert.equal(item.files, 1);

  const zip = readZip(item);
  const names = Object.keys(zip);
  assert.equal(names.includes('files/file-doc.txt'), true);
  assert.equal(names.includes('files/file-gone.png'), false);
  assert.equal(names.includes('files/file-bad.txt'), false);
  assert.equal(names.some(name => name.includes('c-raw')), false);
  assert.deepEqual(Buffer.from(zip['files/file-doc.txt']), committed.get('c-doc').files.find(file => file.fileId === 'file-doc').data);

  const manifest = JSON.parse(Buffer.from(zip['manifest.json']).toString('utf8'));
  assert.equal(manifest.state, 'partial');
  assert.equal(manifest.conversations, 2);
  assert.equal(manifest.files, 1);
  assert.deepEqual(manifest.missing, [{ kind: 'attachment', id: 'file-gone', reason: 'file-missing' }]);
  assert.deepEqual(
    manifest.corrupt.map(entry => `${entry.kind}:${entry.id}:${entry.reason}`).sort(),
    ['attachment:file-bad:hash-or-size-mismatch', 'conversation:c-raw:raw-invalid'],
  );
  assert.deepEqual(manifest.unverified, []);

  // The kept conversation still exports; its dangling image link is replaced
  // with explicit text so no link points outside the included files.
  const docEntry = names.find(name => name.startsWith('markdown/') && name.includes('kept-chat'));
  assert.ok(docEntry);
  const markdown = Buffer.from(zip[docEntry]).toString('utf8');
  assert.match(markdown, /\[image file-gone unavailable in this offline export\]/);
  assert.equal(markdown.includes('../files/file-gone'), false);
  for (const link of markdownLinks(markdown)) {
    assert.equal(Object.hasOwn(zip, resolveLink(docEntry, link)), true, `link ${link} must resolve inside the ZIP`);
  }

  // INDEX only links the two conversations that were actually exported.
  const index = Buffer.from(zip['INDEX.md']).toString('utf8');
  for (const link of markdownLinks(index)) {
    assert.equal(Object.hasOwn(zip, decodeURIComponent(link)), true);
  }
  assert.equal(index.includes('Broken Raw'), false);

  const conversations = JSON.parse(Buffer.from(zip['conversations.json']).toString('utf8'));
  assert.deepEqual(conversations.map(conv => conv.conversation_id).sort(), ['c-bad', 'c-doc']);
});

test('export validates account and workspace identity and never mixes scopes', async t => {
  const root = tempRoot(t);
  offline(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host, [{ id: 'personal' }, { id: 'team' }]);
  seedScope(host, 'personal', [PERSONAL_SPECS[0]]);
  seedScope(host, 'team', [TEAM_SPECS[0]]);
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const single = exportZip(host, { workspaceId: 'personal' });
  assert.deepEqual([...single.keys()], ['personal']);
  assert.equal(Object.hasOwn(readZip(single.get('personal')), 'files/file-team.txt'), false);

  assert.throws(() => host.handle({ op: 'repo-export-zip', email: EMAIL, workspaceId: 'unknown-workspace' }), /identity|workspace/i);
  assert.throws(() => host.handle({ op: 'repo-export-zip', email: EMAIL, workspaceId: '../escape' }), /Unsafe/);
  assert.throws(() => host.handle({ op: 'repo-export-zip', email: 'other@example.invalid' }), /account/i);
  assert.throws(() => host.handle({ op: 'repo-export-zip' }), /account/i);

  // A running backup keeps the lock: an export must not read half-committed state.
  const active = new BackupHost(root);
  begin(active, [{ id: 'personal' }]);
  assert.throws(() => active.handle({ op: 'repo-export-zip', email: EMAIL }), /already running/i);
  active.handle({ op: 'abort', reason: 'test cleanup' });

  // A host without repository data rejects the export rather than inventing one.
  const emptyRoot = tempRoot(t);
  const empty = new BackupHost(emptyRoot);
  enroll(empty);
  assert.throws(() => empty.handle({ op: 'repo-export-zip', email: EMAIL }), /not initialized/i);
});

test('unverified conversations and attachments are reported but never exported', async t => {
  const root = tempRoot(t);
  offline(t);
  const host = new BackupHost(root);
  enroll(host);
  begin(host);
  const specs = [
    {
      id: 'c-kept',
      title: 'Kept Chat',
      updateTime: 1700000100,
      ordinary: { fileId: 'file-unverified', fileName: 'unverified.txt', contentType: 'text/plain', data: Buffer.from('unverified bytes\n') },
    },
    { id: 'c-unverified', title: 'Unverified Chat', updateTime: 1700000200 },
    {
      id: 'c-gone',
      title: 'Gone Chat',
      updateTime: 1700000300,
      image: { fileId: 'file-gone', fileName: 'file-gone.png', contentType: 'image/png', data: Buffer.from('GONE-PNG') },
    },
  ];
  seedScope(host, 'personal', specs);
  assert.equal(host.handle({ op: 'run-finish' }).state, 'complete');

  const scope = scopePath(root);
  // Provenance is lost for one attachment and one snapshot is not verified:
  // both must be reported and omitted, never silently exported.
  const filesState = JSON.parse(fs.readFileSync(path.join(scope, 'files.json'), 'utf8'));
  filesState.files['file-unverified'].state = 'unverified';
  filesState.files['file-gone'].state = 'unavailable';
  filesState.files['file-gone'].error = 'http-404';
  fs.writeFileSync(path.join(scope, 'files.json'), JSON.stringify(filesState));
  const metaFile = path.join(scope, 'conversations', 'c-unverified', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  meta.snapshot.valid = false;
  fs.writeFileSync(metaFile, JSON.stringify(meta));

  const item = exportZip(new BackupHost(root)).get('personal');
  assert.equal(item.state, 'partial');
  assert.equal(item.conversations, 2);
  assert.equal(item.files, 0);

  const zip = readZip(item);
  const names = Object.keys(zip);
  assert.equal(names.includes('files/file-unverified.txt'), false);
  assert.equal(names.includes('files/file-gone.png'), false);
  assert.equal(names.some(name => name.includes('unverified-chat')), false);
  const conversations = JSON.parse(Buffer.from(zip['conversations.json']).toString('utf8'));
  assert.deepEqual(conversations.map(conversation => conversation.conversation_id), ['c-gone', 'c-kept']);
  const index = Buffer.from(zip['INDEX.md']).toString('utf8');
  assert.equal(index.includes('Unverified Chat'), false);
  for (const slug of ['kept-chat', 'gone-chat']) {
    const entry = names.find(name => name.startsWith('markdown/') && name.includes(slug));
    assert.ok(entry, `${slug} markdown must exist`);
    const markdown = Buffer.from(zip[entry]).toString('utf8');
    assert.equal(markdown.includes('file-unverified'), false, 'no dangling link to an omitted attachment');
    assert.equal(markdown.includes('../files/file-gone'), false, 'no dangling link to an unavailable attachment');
    for (const link of markdownLinks(markdown)) {
      assert.equal(Object.hasOwn(zip, resolveLink(entry, link)), true);
    }
    if (slug === 'gone-chat') assert.match(markdown, /\[image file-gone unavailable in this offline export\]/);
  }

  const manifest = JSON.parse(Buffer.from(zip['manifest.json']).toString('utf8'));
  assert.equal(manifest.state, 'partial');
  assert.deepEqual(manifest.unverified.map(entry => `${entry.kind}:${entry.id}:${entry.reason}`).sort(), [
    'attachment:file-unverified:provenance-unverified',
    'conversation:c-unverified:snapshot-unverified',
  ]);
  assert.deepEqual(manifest.missing, [{ kind: 'attachment', id: 'file-gone', reason: 'permanently-unavailable' }]);
  assert.deepEqual(manifest.corrupt, []);
});
