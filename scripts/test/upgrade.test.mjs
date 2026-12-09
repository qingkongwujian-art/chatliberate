import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// The upgrade helper is exercised against throwaway roots. No test starts Edge,
// touches the Windows registry, runs a backup or writes to the production root.
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '..', 'upgrade-backup.mjs');
const ticketFile = path.resolve(here, '..', '..', 'docs/specs/incremental-backup/tickets/12-upgrade-live-acceptance.md');
const EXT_ID = 'kckbolabkbojdkeddkhkpoebipdbaeni';
const OTHER_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EMAIL = 'fixture@example.invalid';
const TIMES = [{hour: 12, minute: 30}, {hour: 18, minute: 0}];

const sha256 = data => createHash('sha256').update(data).digest('hex');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}
function writeFile(file, data) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, data);
}

// Fixture mirrors an already installed deployment: bound account, two daily
// times, registered native host, a built extension, retained legacy runs and a
// durable repository that an upgrade must not touch.
function makeRoot(t, {buildInfoId = EXT_ID, originId = EXT_ID} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-upgrade-test-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const root = path.join(base, 'root');
  writeJson(path.join(root, 'config.json'), {expectedEmail: EMAIL, enabled: true, times: TIMES});
  writeJson(path.join(root, 'status.json'), {state: 'idle', runId: null});
  writeJson(path.join(root, 'latest-success.json'), {
    runId: '2026-12-07T12-30-00-000Z-1',
    reportPath: path.join(root, 'repository', 'reports', '2026-12-07T12-30-00-000Z-1.json'),
    repositoryRoot: path.join(root, 'repository'),
    fullRange: true,
    slot: '2026-12-07T12:30:00.000Z',
    finishedAt: '2026-12-07T12:31:00.000Z',
  });
  const installation = {
    extensionId: EXT_ID,
    nativeHost: path.join(root, 'setup', 'native-host.json'),
    node: process.execPath,
    installedAt: '2026-12-01T00:00:00.000Z',
    state: 'awaiting-browser-extension-load',
  };
  writeJson(path.join(root, 'setup', 'installation.json'), installation);
  writeJson(path.join(root, 'setup', 'native-host.json'), {
    name: 'org.chatliberate.backup',
    description: 'ChatLiberate local backup writer',
    path: path.join(root, 'setup', 'native-host.cmd'),
    type: 'stdio',
    allowed_origins: [`chrome-extension://${originId}/`],
  });
  writeJson(path.join(root, 'setup', 'schedule-verification.json'), {
    checkedAt: '2026-12-07T00:00:00.000Z',
    times: TIMES,
    enabled: true,
    alarms: [
      {name: 'backup-catchup', periodInMinutes: 5, scheduledTime: 1},
      {name: 'backup-daily-1230', scheduledTime: 2},
      {name: 'backup-daily-1800', scheduledTime: 3},
    ],
  });
  writeJson(path.join(root, 'setup', 'edge-extension', 'build-info.json'), {
    extensionId: buildInfoId,
    source: 'D:/Code/chatliberate',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  // Retained legacy full run: read-only history the upgrade must preserve.
  writeJson(path.join(root, 'runs', '2026-11-01T12-30-00-000Z-1', 'manifest.json'), {state: 'complete', trigger: 'automatic:backup-daily-1230'});
  writeFile(path.join(root, 'runs', '2026-11-01T12-30-00-000Z-1', 'personal', 'raw', 'ordinary.json'), '{"conversation_id":"ordinary"}');
  // Durable repository state.
  writeJson(path.join(root, 'repository', 'schema.json'), {schemaVersion: 1, kind: 'chatliberate-backup-repository'});
  writeJson(path.join(root, 'repository', 'reports', '2026-12-07T12-30-00-000Z-1.json'), {runId: '2026-12-07T12-30-00-000Z-1', state: 'complete'});
  writeFile(path.join(root, 'repository', 'accounts', 'abc123', 'workspaces', 'personal', 'conversations', 'ordinary', 'raw.json'), '{"conversation_id":"ordinary"}');
  // On-demand export history.
  writeFile(path.join(root, 'exports', 'chatliberate-personal-2026-12-01.zip'), 'PK-OLD-EXPORT');
  return {base, root};
}

function treeHashes(dir) {
  const out = {};
  const walk = relative => {
    const full = path.join(dir, relative);
    for (const entry of fs.readdirSync(full, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out[child] = sha256(fs.readFileSync(path.join(dir, child)));
    }
  };
  if (fs.existsSync(dir)) walk('');
  return out;
}

function snapshotDirs(root) {
  try {
    return fs.readdirSync(path.join(root, 'setup', 'upgrades')).sort();
  } catch {
    return [];
  }
}

function run(args, {env} = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: env ?? {...process.env},
  });
}

function resultJson(stdout) {
  const line = stdout.trim().split('\n').filter(text => text.startsWith('{')).at(-1);
  assert.ok(line, 'script prints a machine-readable result');
  return JSON.parse(line);
}

test('dry run reports the planned snapshot and leaves the root byte-identical', t => {
  const {root} = makeRoot(t);
  const before = treeHashes(root);
  const run1 = run(['--root', root, '--dry-run']);
  assert.equal(run1.status, 0, run1.stderr);
  assert.match(run1.stdout, /Dry run: nothing was written/);
  const result = resultJson(run1.stdout);
  assert.equal(result.dryRun, true);
  assert.equal(result.deploymentPerformed, false);
  assert.equal(result.repositoryMigrated, false);
  assert.ok(result.backupPath.startsWith(path.join(root, 'setup', 'upgrades') + path.sep), 'planned path stays under setup/upgrades');
  assert.equal(result.extensionId, EXT_ID);
  assert.deepEqual(result.files.map(file => file.path).sort(), [
    'config.json',
    'latest-success.json',
    'setup/edge-extension/build-info.json',
    'setup/installation.json',
    'setup/native-host.json',
    'setup/schedule-verification.json',
    'status.json',
  ]);
  assert.deepEqual(snapshotDirs(root), [], 'dry run creates no snapshot directory');
  assert.deepEqual(treeHashes(root), before, 'dry run writes nothing');
});

test('a real run writes a hash-verified snapshot of config and setup files only', t => {
  const {root} = makeRoot(t);
  const before = treeHashes(root);
  const runsBefore = treeHashes(path.join(root, 'runs'));
  const repositoryBefore = treeHashes(path.join(root, 'repository'));
  const real = run(['--root', root]);
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /Pre-upgrade snapshot written/);
  assert.match(real.stdout, /Manual steps/);
  const result = resultJson(real.stdout);
  assert.equal(result.dryRun, false);
  assert.equal(result.deploymentPerformed, false);
  assert.equal(result.repositoryMigrated, false);
  assert.ok(fs.existsSync(result.backupPath));
  assert.deepEqual(snapshotDirs(root), [path.basename(result.backupPath)]);
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupPath, 'manifest.json'), 'utf8'));
  assert.equal(manifest.kind, 'chatliberate-upgrade-snapshot');
  assert.equal(manifest.extensionId, EXT_ID);
  assert.equal(manifest.deploymentPerformed, false);
  assert.equal(manifest.repositoryMigrated, false);
  assert.equal(manifest.files.length, result.files.length);
  for (const file of manifest.files) {
    assert.ok(file.path === 'config.json' || file.path.startsWith('setup/') || file.path === 'status.json' || file.path === 'latest-success.json', `unexpected snapshot file ${file.path}`);
    const source = fs.readFileSync(path.join(root, ...file.path.split('/')));
    const copy = fs.readFileSync(path.join(result.backupPath, ...file.path.split('/')));
    assert.deepEqual(copy, source, `snapshot copy matches source for ${file.path}`);
    assert.equal(sha256(copy), file.sha256, `snapshot hash recorded for ${file.path}`);
    assert.equal(copy.length, file.bytes);
    assert.equal(sha256(source), before[file.path], `source unchanged for ${file.path}`);
  }
  assert.deepEqual(treeHashes(path.join(root, 'runs')), runsBefore, 'legacy runs untouched');
  assert.deepEqual(treeHashes(path.join(root, 'repository')), repositoryBefore, 'repository untouched');
});

test('legacy runs, repository and exports stay byte-identical after an upgrade', t => {
  const {root} = makeRoot(t);
  const runsBefore = treeHashes(path.join(root, 'runs'));
  const repositoryBefore = treeHashes(path.join(root, 'repository'));
  const exportsBefore = treeHashes(path.join(root, 'exports'));
  const real = run(['--root', root]);
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(treeHashes(path.join(root, 'runs')), runsBefore);
  assert.deepEqual(treeHashes(path.join(root, 'repository')), repositoryBefore);
  assert.deepEqual(treeHashes(path.join(root, 'exports')), exportsBefore);
  const result = resultJson(real.stdout);
  assert.ok(!result.backupPath.startsWith(path.join(root, 'runs') + path.sep));
  assert.ok(!result.backupPath.startsWith(path.join(root, 'repository') + path.sep));
  assert.ok(!result.backupPath.startsWith(path.join(root, 'exports') + path.sep));
});

test('CHATLIBERATE_BACKUP_ROOT is used when --root is omitted', t => {
  const {root} = makeRoot(t);
  const result = run([], {env: {...process.env, CHATLIBERATE_BACKUP_ROOT: root}});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(resultJson(result.stdout).root, fs.realpathSync(root));
});

test('the production root, a root without config and a traversal root are refused', t => {
  const baseEnv = {...process.env};
  delete baseEnv.CHATLIBERATE_BACKUP_ROOT;
  const defaultRoot = run([], {env: baseEnv});
  assert.equal(defaultRoot.status, 3, defaultRoot.stderr);
  assert.match(defaultRoot.stderr, /confirm-production/);

  const dryDefault = run(['--root', 'D:/ChatGPT-Backups', '--dry-run'], {env: baseEnv});
  assert.equal(dryDefault.status, 3, dryDefault.stderr);
  assert.match(dryDefault.stderr, /confirm-production/);

  const {base} = makeRoot(t);
  const missing = path.join(base, 'not-a-backup-root');
  fs.mkdirSync(missing, {recursive: true});
  const noConfig = run(['--root', missing]);
  assert.equal(noConfig.status, 3, noConfig.stderr);
  assert.match(noConfig.stderr, /config\.json/);

  const traversal = run(['--root', `${path.join(base, 'root')}${path.sep}..`]);
  assert.equal(traversal.status, 3, traversal.stderr);
  assert.match(traversal.stderr, /\.\./);
});

test('an extension id mismatch is refused before any snapshot is written', t => {
  const mismatchedBuild = makeRoot(t, {buildInfoId: OTHER_ID});
  const buildRun = run(['--root', mismatchedBuild.root]);
  assert.equal(buildRun.status, 4, buildRun.stderr);
  assert.match(buildRun.stderr, /extension id mismatch/);
  assert.deepEqual(snapshotDirs(mismatchedBuild.root), []);

  const mismatchedOrigin = makeRoot(t, {originId: OTHER_ID});
  const originRun = run(['--root', mismatchedOrigin.root]);
  assert.equal(originRun.status, 4, originRun.stderr);
  assert.match(originRun.stderr, /does not allow chrome-extension:\/\//);
  assert.deepEqual(snapshotDirs(mismatchedOrigin.root), []);
});

test('a previous upgrade snapshot is preserved and never overwritten', t => {
  const {root} = makeRoot(t);
  const prior = path.join(root, 'setup', 'upgrades', '2020-01-01T00-00-00-000Z');
  writeFile(path.join(prior, 'sentinel.txt'), 'prior snapshot');
  const first = run(['--root', root]);
  const second = run(['--root', root]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  const firstPath = resultJson(first.stdout).backupPath;
  const secondPath = resultJson(second.stdout).backupPath;
  assert.notEqual(firstPath, secondPath, 'each run gets a distinct snapshot directory');
  assert.equal(fs.readFileSync(path.join(prior, 'sentinel.txt'), 'utf8'), 'prior snapshot');
  const dirs = snapshotDirs(root);
  assert.equal(dirs.length, 3);
  for (const dir of [firstPath, secondPath]) {
    assert.ok(fs.existsSync(path.join(dir, 'config.json')));
    assert.ok(fs.existsSync(path.join(dir, 'manifest.json')));
  }
});

test('a snapshot path that resolves outside the root through a link is refused', t => {
  const {base, root} = makeRoot(t);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside, {recursive: true});
  try {
    fs.symlinkSync(outside, path.join(root, 'setup', 'upgrades'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`links unavailable in this environment: ${error.code}`);
    return;
  }
  const result = run(['--root', root]);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /symlink/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing is written outside the backup root');
});

test('ticket 12 is resolved with live evidence for T20-T22', () => {
  const ticket = fs.readFileSync(ticketFile, 'utf8');
  assert.match(ticket, /^\*\*Status:\*\* resolved$/m);
  assert.doesNotMatch(ticket, /^\*\*Status:\*\* claimed$/m);
  assert.match(ticket, /T20/);
  assert.match(ticket, /T21/);
  assert.match(ticket, /T22/);
  assert.match(ticket, /实机通过/, 'resolved status must be backed by live evidence');
});
