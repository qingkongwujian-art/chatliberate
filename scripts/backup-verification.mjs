import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { extractFileReferences } from '../packages/core/dist/index.js';
import { accountKey } from './backup-repository.mjs';

// Pure verification helpers shared by scripts/verify-backup-setup.mjs and the
// Node tests. Nothing here launches Edge, reads the Windows registry or opens a
// network connection: callers pass a backup root and the already-collected
// schedule evidence. The same helpers read the current repository report
// schema and the legacy runs/<runId> layout so both formats stay verifiable.

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function resolveInside(base, ...parts) {
  const root = path.resolve(base);
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Path escapes ${base}: ${parts.join('/')}`);
  return target;
}

function directories(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  } catch {
    return [];
  }
}

function relativeMarkdownLinks(text) {
  return [...String(text).matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]);
}

// Schedule evidence is produced by the extension for the two configured daily
// alarms plus the 5-minute catch-up alarm.
export function verifyScheduleEvidence(config, evidence) {
  const times = config.times ?? [{ hour: config.hour, minute: config.minute }];
  const alarms = Array.isArray(evidence?.alarms) ? evidence.alarms : [];
  const daily = alarms.filter(alarm => alarm.name === 'backup-daily' || String(alarm.name).startsWith('backup-daily-'));
  const catchup = alarms.find(alarm => alarm.name === 'backup-catchup');
  assert.equal(daily.length, times.length, 'one daily alarm per configured time');
  for (const time of times) {
    assert.ok(
      daily.some(alarm => new Date(alarm.scheduledTime).getHours() === time.hour && new Date(alarm.scheduledTime).getMinutes() === time.minute),
      `missing daily alarm for ${time.hour}:${String(time.minute).padStart(2, '0')}`,
    );
  }
  assert.ok(catchup, 'missing 5-minute catch-up alarm');
  assert.equal(catchup.periodInMinutes, 5);
  return { times, enabled: config.enabled, checkedAt: evidence?.checkedAt ?? null, dailyAlarms: daily, catchupAlarm: catchup };
}

// Sample real titles and message text from durable raw snapshots so callers can
// prove reports and verification output never copy chat content.
export function collectChatSamples(scopeDir, limit = 40) {
  const samples = [];
  const convRoot = path.join(scopeDir, 'conversations');
  for (const id of directories(convRoot)) {
    let raw;
    try { raw = readJson(path.join(convRoot, id, 'raw.json')); } catch { continue; }
    if (typeof raw.title === 'string' && raw.title.trim().length >= 6) samples.push(raw.title.trim());
    for (const node of Object.values(raw.mapping && typeof raw.mapping === 'object' ? raw.mapping : {})) {
      const parts = node?.message?.content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (typeof part === 'string' && part.trim().length >= 12) samples.push(part.trim());
      }
    }
    if (samples.length >= limit) break;
  }
  return [...new Set(samples)].slice(0, limit);
}

export function assertNoChatContent(text, samples, label = 'output') {
  for (const sample of samples) {
    assert.equal(String(text).includes(sample), false, `${label} contains chat content`);
  }
}

// Verifies one repository scope against its durable bytes: raw snapshot
// hash/bytes vs meta, attachment hash/bytes, derived markdown links and the
// INDEX.md listing.
export function verifyRepositoryScope({ scope, workspaceDir, expectedEmail }) {
  assert.equal(typeof scope?.workspaceId, 'string', 'report scope has a workspaceId');
  assert.equal(scope.state, 'complete', `scope ${scope.workspaceId} is not complete`);
  assert.equal(scope.indexComplete, true, `scope ${scope.workspaceId} index is incomplete`);
  assert.equal(typeof scope.conversationCount, 'number');
  assert.ok(scope.counts && typeof scope.counts === 'object', 'scope counts are present');
  for (const key of ['scanned', 'new', 'updated', 'skipped', 'uncertain', 'forced', 'failed', 'cloudMissing', 'planned', 'committed']) {
    assert.equal(typeof scope.counts[key], 'number', `scope counts include ${key}`);
  }
  assert.equal(typeof scope.requests?.index, 'number');
  assert.equal(typeof scope.requests?.detail, 'number');
  assert.equal(typeof scope.requests?.attachment, 'number');
  assert.equal(typeof scope.requests?.auxiliary, 'number');

  const workspace = readJson(path.join(workspaceDir, 'workspace.json'));
  assert.equal(workspace.workspaceId, scope.workspaceId, 'workspace identity matches the report scope');
  assert.equal(String(workspace.email ?? '').trim().toLowerCase(), expectedEmail.trim().toLowerCase(), 'workspace belongs to the bound account');

  const convRoot = path.join(workspaceDir, 'conversations');
  let snapshots = 0;
  const markdownPaths = new Set();
  // Only attachment ids referenced by a verified raw snapshot belong to the
  // verified set; orphan files.json entries are reported, never fatal.
  const referenced = new Set();
  for (const id of directories(convRoot)) {
    if (id.startsWith('.')) continue;
    let meta;
    try { meta = readJson(path.join(convRoot, id, 'meta.json')); } catch { continue; }
    if (meta?.snapshot?.valid !== true) continue;
    snapshots += 1;
    const raw = fs.readFileSync(resolveInside(convRoot, id, 'raw.json'));
    assert.equal(meta.id, id, `meta identity for ${id}`);
    assert.equal(meta.snapshot.bytes, raw.length, `raw byte count for ${id}`);
    assert.equal(meta.snapshot.sha256, sha256(raw), `raw sha256 for ${id}`);
    try {
      const conversation = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
      for (const ref of extractFileReferences(conversation) ?? []) {
        if (ref && typeof ref.fileId === 'string' && ref.fileId) referenced.add(ref.fileId);
      }
    } catch { /* hash checks above already proved byte integrity */ }
    if (typeof meta.markdown?.path === 'string' && meta.markdown.path) {
      const markdownFile = resolveInside(workspaceDir, meta.markdown.path);
      assert.ok(fs.existsSync(markdownFile), `markdown exists for ${id}`);
      markdownPaths.add(meta.markdown.path);
    }
  }
  assert.equal(snapshots, scope.conversationCount, `scope ${scope.workspaceId} conversationCount matches durable snapshots`);

  const filesFile = path.join(workspaceDir, 'files.json');
  let fileCount = 0;
  let unavailableFiles = 0;
  let filesState = {};
  if (fs.existsSync(filesFile)) {
    const parsed = readJson(filesFile);
    if (parsed.files && typeof parsed.files === 'object') filesState = parsed.files;
  }
  for (const [id, entry] of Object.entries(filesState)) {
    // `unavailable` is a permanent cloud-side fact: allowed, but no bytes are
    // required because none could ever be downloaded.
    if (entry?.state === 'unavailable') { unavailableFiles += 1; continue; }
    if (!referenced.has(id)) continue; // orphan entry: outside the verified set
    assert.equal(entry.state, 'valid', `complete report keeps no ${entry.state} attachment (${id})`);
    const file = resolveInside(workspaceDir, entry.path);
    const bytes = fs.readFileSync(file);
    assert.equal(entry.bytes, bytes.length, `attachment byte count for ${id}`);
    assert.equal(entry.sha256, sha256(bytes), `attachment sha256 for ${id}`);
    fileCount += 1;
  }
  // A verified snapshot that references an id with no files.json entry at all
  // is a silent gap, not an orphan: it must fail a complete report.
  for (const id of referenced) {
    assert.ok(filesState[id], `verified snapshot attachment ${id} has a files.json entry`);
  }

  const indexFile = path.join(workspaceDir, 'INDEX.md');
  const indexText = fs.readFileSync(indexFile, 'utf8');
  const links = relativeMarkdownLinks(indexText).map(link => decodeURIComponent(link)).map(link => link.replace(/\\/g, '/'));
  assert.equal(links.length, snapshots, `scope ${scope.workspaceId} INDEX links every conversation`);
  for (const link of links) {
    const target = resolveInside(workspaceDir, link);
    assert.ok(fs.existsSync(target), `INDEX link target exists: ${link}`);
    assert.ok(target.startsWith(path.join(path.resolve(workspaceDir), 'markdown') + path.sep), `INDEX link stays inside the scope: ${link}`);
  }
  for (const markdownPath of markdownPaths) {
    assert.ok(new Set(links).has(markdownPath), `INDEX lists ${markdownPath}`);
    const content = fs.readFileSync(resolveInside(workspaceDir, markdownPath), 'utf8');
    for (const link of relativeMarkdownLinks(content)) {
      if (/^[a-z]+:/i.test(link) || link.startsWith('#') || link.includes('{')) continue;
      const target = path.resolve(path.dirname(resolveInside(workspaceDir, markdownPath)), decodeURIComponent(link));
      assert.ok(target.startsWith(path.resolve(workspaceDir) + path.sep), `markdown link stays inside the scope: ${markdownPath} -> ${link}`);
      assert.ok(fs.existsSync(target), `markdown link target exists: ${markdownPath} -> ${link}`);
    }
  }

  return { workspaceId: scope.workspaceId, conversationCount: snapshots, fileCount, unavailableFiles, markdownCount: markdownPaths.size, indexLinks: links.length };
}

export function findAutomaticReport(reportsDir) {
  const reports = [];
  for (const name of (() => { try { return fs.readdirSync(reportsDir).filter(file => file.endsWith('.json')).sort(); } catch { return []; } })()) {
    try {
      const report = readJson(path.join(reportsDir, name));
      if (typeof report?.trigger === 'string' && report.trigger.startsWith('automatic:')) reports.push(report);
    } catch { /* an unreadable report cannot be evidence */ }
  }
  const automatic = reports.find(report => report.state === 'complete' && report.fullRange !== false);
  assert.ok(automatic, 'no complete automatic run report');
  return automatic;
}

// New schema: latest-success.json -> reportPath -> reports/<runId>.json with one
// entry per scope. Returns structural facts for the setup-verification report.
export function verifyRepositoryBackup({ root, expectedEmail }) {
  const latestFile = path.resolve(root, 'latest-success.json');
  const latest = readJson(latestFile);
  assert.equal(typeof latest.runId, 'string', 'latest-success has a runId');
  assert.equal(typeof latest.reportPath, 'string', 'latest-success has a reportPath');
  assert.equal(latest.fullRange, true, 'latest success must be a full-range run');
  const repositoryRoot = path.resolve(latest.repositoryRoot ?? path.join(root, 'repository'));
  const reportsDir = path.join(repositoryRoot, 'reports');
  assert.equal(path.dirname(path.resolve(latest.reportPath)), reportsDir, 'report lives in the repository reports directory');
  const report = readJson(latest.reportPath);

  assert.equal(report.schemaVersion, 1, 'report schemaVersion');
  assert.equal(report.runId, latest.runId, 'report runId matches latest-success');
  assert.equal(report.state, 'complete', 'report state is complete');
  if (report.email !== undefined) {
    assert.equal(String(report.email).trim().toLowerCase(), expectedEmail.trim().toLowerCase(), 'report email matches the bound account');
  }
  assert.equal(report.fullRange, true, 'report is a full-range run');
  assert.equal(report.indexComplete, true, 'report index is complete');
  assert.ok(Array.isArray(report.errors) && report.errors.length === 0, 'complete report has no errors');
  assert.equal(typeof report.slot, 'string', 'report has a scheduling slot');
  assert.ok(!Number.isNaN(Date.parse(report.slot)), 'report slot is a timestamp');
  assert.ok(!Number.isNaN(Date.parse(report.startedAt)) && !Number.isNaN(Date.parse(report.finishedAt)), 'report has ISO timestamps');
  assert.ok(Date.parse(report.finishedAt) >= Date.parse(report.startedAt), 'report finishes after it starts');
  assert.match(report.trigger, /^(manual|automatic:)/, 'report trigger is manual or automatic');
  if (report.trigger.startsWith('automatic:')) {
    assert.match(report.trigger, /^automatic:(backup-catchup|backup-daily-[0-9]{4}|startup)/, 'automatic trigger names its alarm');
  }

  const accountsDir = path.join(repositoryRoot, 'accounts');
  const accountDirs = directories(accountsDir);
  // The repository may hold more than one account (rebinding history). The
  // verifier only follows the bound account's directory.
  const boundKey = accountKey(expectedEmail);
  assert.ok(accountDirs.includes(boundKey), 'repository holds the bound account directory');
  const account = readJson(path.join(accountsDir, boundKey, 'account.json'));
  assert.equal(boundKey, accountKey(account.email), 'repository account directory matches its email');
  assert.equal(String(account.email ?? '').trim().toLowerCase(), expectedEmail.trim().toLowerCase(), 'report belongs to the bound account');

  assert.ok(Array.isArray(report.scopes) && report.scopes.length > 0, 'report lists its scopes');
  const workspaces = [];
  const owners = new Map();
  for (const scope of report.scopes) {
    const workspaceDir = path.join(accountsDir, boundKey, 'workspaces', scope.workspaceId);
    assert.ok(fs.existsSync(path.join(workspaceDir, 'workspace.json')), `workspace ${scope.workspaceId} exists in the repository`);
    workspaces.push(verifyRepositoryScope({ scope, workspaceDir, expectedEmail }));
    for (const id of directories(path.join(workspaceDir, 'conversations'))) {
      if (id.startsWith('.')) continue;
      const list = owners.get(id) ?? [];
      list.push(scope.workspaceId);
      owners.set(id, list);
    }
  }
  const overlaps = [...owners.entries()].filter(([, ids]) => new Set(ids).size > 1).map(([id]) => id);
  assert.deepEqual(overlaps, [], 'conversation ids stay inside one workspace');

  const automatic = findAutomaticReport(reportsDir);
  assert.equal(typeof automatic.runId, 'string');
  const chatSamples = workspaces.flatMap(workspace => collectChatSamples(path.join(accountsDir, boundKey, 'workspaces', workspace.workspaceId)));
  assertNoChatContent(fs.readFileSync(latest.reportPath, 'utf8'), chatSamples, 'run report');
  assertNoChatContent(JSON.stringify(latest), chatSamples, 'latest-success');

  let retainedRunCount = 0;
  try { retainedRunCount = fs.readdirSync(path.join(root, 'runs')).filter(name => fs.existsSync(path.join(root, 'runs', name, 'manifest.json'))).length; } catch { retainedRunCount = 0; }

  return {
    format: 'repository',
    repositoryRoot,
    latestRun: { runId: latest.runId, reportPath: path.resolve(latest.reportPath), trigger: report.trigger, slot: report.slot, finishedAt: latest.finishedAt ?? report.finishedAt },
    automaticRun: { runId: automatic.runId, trigger: automatic.trigger, slot: automatic.slot ?? null, finishedAt: automatic.finishedAt ?? null },
    retainedRunCount,
    uniqueConversations: owners.size,
    workspaces,
    chatSamples,
  };
}

// Legacy schema: latest-success.json -> runDir with manifest.json, per-workspace
// conversations.json/conversation-index.json/verification.json and raw files.
export function verifyLegacyBackup({ root, expectedEmail }) {
  const latest = readJson(path.resolve(root, 'latest-success.json'));
  assert.ok(latest.runDir, 'No verified real backup');
  const runDir = path.resolve(root, latest.runDir);
  assert.ok(runDir.startsWith(path.resolve(root) + path.sep), 'legacy runDir stays inside the backup root');
  const manifestReport = readJson(path.join(runDir, 'manifest.json'));
  assert.equal(manifestReport.state, 'complete');
  assert.equal(manifestReport.email, expectedEmail);
  assert.equal(manifestReport.workspaceOverlap.length, 0);
  assert.ok(String(manifestReport.trigger ?? '').length > 0, 'legacy manifest records its trigger');

  const allIds = new Set();
  const workspaces = [];
  for (const account of manifestReport.accounts) {
    const base = path.join(runDir, account.id);
    const data = readJson(path.join(base, 'conversations.json'));
    const index = readJson(path.join(base, 'conversation-index.json'));
    const verification = readJson(path.join(base, 'verification.json'));
    assert.equal(verification.state, 'complete');
    assert.equal(verification.conversationCount, data.length);
    assert.equal(data.length, index.length);
    const ids = data.map(conversation => conversation.conversation_id ?? conversation.id).sort();
    assert.deepEqual(ids, index.map(item => item.id).sort());
    const context = manifestReport.routing?.checks?.find(check => check.requestedWorkspace === account.id);
    if (context) {
      assert.equal(context.reportedWorkspace, account.id);
      if (context.tokenWorkspace) assert.equal(context.tokenWorkspace, account.id);
    }
    const links = relativeMarkdownLinks(fs.readFileSync(path.join(base, 'INDEX.md'), 'utf8'))
      .map(link => decodeURIComponent(link)).filter(link => link.startsWith('markdown/'));
    assert.equal(links.length, data.length, 'legacy INDEX links every conversation');
    const markdown = links.map(link => {
      const full = resolveInside(base, link);
      assert.ok(full.startsWith(path.resolve(base) + path.sep));
      return fs.readFileSync(full, 'utf8');
    });
    for (const conversation of data) {
      const id = conversation.conversation_id ?? conversation.id;
      assert.ok(!allIds.has(id), 'Workspace overlap');
      allIds.add(id);
      const raw = readJson(path.join(base, 'raw', id + '.json'));
      assert.deepEqual(conversation.mapping, raw.mapping, 'raw branch mapping preserved');
    }
    for (const file of Object.values(verification.files)) {
      const bytes = fs.readFileSync(resolveInside(base, file.path));
      assert.equal(bytes.length, file.bytes);
      assert.equal(sha256(bytes), file.sha256);
    }
    if (!verification.samples?.branches?.absent) {
      assert.ok(markdown.some(text => /^## Branch 1/m.test(text) && /^## Branch 2/m.test(text)), 'sample regenerated branches rendered');
    }
    assert.equal(verification.errors.length + verification.missingFiles.length + verification.missingConversations.length, 0);
    workspaces.push({
      id: account.id,
      name: account.name,
      ...Object.fromEntries(['conversationCount', 'branchCount', 'archivedCount', 'projectCount', 'fileCount'].map(key => [key, verification[key]])),
      jsonParsed: true,
      rawMappingsMatch: true,
      indexLinksExist: true,
      samples: verification.samples,
    });
  }
  const retainedRuns = fs.readdirSync(path.join(root, 'runs')).filter(name => fs.existsSync(path.join(root, 'runs', name, 'manifest.json')));
  const automatic = retainedRuns
    .map(name => readJson(path.join(root, 'runs', name, 'manifest.json')))
    .find(manifest => manifest.state === 'complete' && String(manifest.trigger ?? '').startsWith('automatic:') && manifest.routing?.mode === 'workspace-cookie-and-fresh-session');
  assert.ok(automatic, 'No successful actual automatic alarm entry');
  return {
    format: 'legacy',
    latestRun: { runDir, trigger: manifestReport.trigger, finishedAt: manifestReport.finishedAt },
    automaticRun: { runDir: automatic.runDir, trigger: automatic.trigger },
    retainedRunCount: retainedRuns.length,
    uniqueConversations: allIds.size,
    workspaces,
  };
}

// Picks the current repository schema when latest-success points at a report,
// otherwise falls back to the legacy runs manifest layout.
export function verifyBackupState({ root, expectedEmail }) {
  const latestPath = path.resolve(root, 'latest-success.json');
  assert.ok(fs.existsSync(latestPath), 'No verified real backup');
  const latest = readJson(latestPath);
  if (typeof latest.reportPath === 'string' && latest.reportPath) return verifyRepositoryBackup({ root, expectedEmail });
  if (typeof latest.runDir === 'string' && latest.runDir) return verifyLegacyBackup({ root, expectedEmail });
  throw new Error('latest-success.json has neither a repository reportPath nor a legacy runDir');
}
