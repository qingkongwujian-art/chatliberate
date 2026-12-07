import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

// Controlled in-place upgrade helper for the local backup root.
//
// The script only takes a pre-upgrade snapshot of the small configuration and
// setup files. It never runs a backup, migrates the repository, deploys code,
// reloads the browser extension, deletes anything, or writes into runs/,
// repository/ or exports/. Rebuilding and reloading the extension stay manual
// steps performed by the operator after reviewing the snapshot.
export const DEFAULT_ROOT = 'D:/ChatGPT-Backups';

// Exactly the files an upgrade must be able to restore. Raw chats, attachments,
// reports and repository state are deliberately excluded: they are durable user
// data, not upgrade configuration, and must never be copied or rewritten here.
export const SNAPSHOT_FILES = Object.freeze([
  'config.json',
  'status.json',
  'latest-success.json',
  'setup/installation.json',
  'setup/native-host.json',
  'setup/schedule-verification.json',
  'setup/edge-extension/build-info.json',
]);

export const EXIT = Object.freeze({ok: 0, failure: 1, usage: 2, refused: 3, identity: 4});

class UpgradeError extends Error {
  constructor(exitCode, message) {
    super(message);
    this.name = 'UpgradeError';
    this.exitCode = exitCode;
  }
}

const refuse = (exitCode, message) => {
  throw new UpgradeError(exitCode, message);
};
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    refuse(EXIT.identity, `cannot read ${file}; refusing to upgrade with unreadable setup state`);
  }
}

export function usage() {
  return [
    'Usage: node scripts/upgrade-backup.mjs [--root <path>] [--dry-run] [--confirm-production]',
    '',
    '  --root <path>          Backup root to upgrade (default: D:/ChatGPT-Backups,',
    '                         or CHATLIBERATE_BACKUP_ROOT when set).',
    '  --dry-run              Print the planned snapshot and checks; write nothing.',
    '  --confirm-production   Required for the default production root.',
    '',
    'The script only snapshots config/setup files under <root>/setup/upgrades/.',
    'It never deploys, reloads, migrates the repository or deletes anything.',
  ].join('\n');
}

export function parseArgs(argv = []) {
  const options = {root: undefined, confirmProduction: false, dryRun: false, help: false};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--confirm-production') { options.confirmProduction = true; continue; }
    if (arg === '--dry-run') { options.dryRun = true; continue; }
    if (arg === '--root') {
      const value = argv[++i];
      if (value === undefined || value === '') refuse(EXIT.usage, '--root requires a path');
      options.root = value;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) refuse(EXIT.usage, '--root requires a path');
      options.root = value;
      continue;
    }
    refuse(EXIT.usage, `unknown argument: ${arg}`);
  }
  return options;
}

// The root argument itself must not smuggle traversal segments, even though
// path.resolve would normalize them: an upgrade must address a literal path.
export function resolveRoot({root, env = process.env} = {}) {
  const raw = root ?? env.CHATLIBERATE_BACKUP_ROOT ?? DEFAULT_ROOT;
  if (typeof raw !== 'string' || raw.trim() === '') refuse(EXIT.usage, 'backup root must not be empty');
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  if (segments.includes('..')) refuse(EXIT.refused, `backup root must not contain "..": ${raw}`);
  const absolute = path.resolve(raw);
  return {raw, absolute, isProduction: samePath(absolute, path.resolve(DEFAULT_ROOT))};
}

function assertRoot(root) {
  let stat;
  try {
    stat = fs.statSync(root.absolute);
  } catch {
    refuse(EXIT.refused, `backup root does not exist: ${root.absolute}`);
  }
  if (!stat.isDirectory()) refuse(EXIT.refused, `backup root is not a directory: ${root.absolute}`);
  if (!fs.existsSync(path.join(root.absolute, 'config.json'))) {
    refuse(EXIT.refused, `backup root has no config.json: ${root.absolute}`);
  }
  return fs.realpathSync(root.absolute);
}

// Every write target must resolve inside the real root. Walking up to the
// nearest existing ancestor also catches a setup/upgrades directory that is a
// junction or symlink pointing outside the backup root.
function assertInsideRoot(rootReal, target) {
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  const normalized = path.resolve(target);
  if (normalized !== rootReal && !normalized.startsWith(prefix)) {
    refuse(EXIT.refused, `refusing to write outside the backup root: ${target}`);
  }
  let probe = normalized;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const real = fs.realpathSync(probe);
  if (real !== rootReal && !real.startsWith(prefix)) {
    refuse(EXIT.refused, `refusing to write through a symlink that leaves the backup root: ${target}`);
  }
}

// Identity must survive the upgrade: the installed extension id, the freshly
// built extension id and the native-host allowlist all have to agree before any
// snapshot is written.
export function validateExtensionIdentity(rootReal) {
  const setup = path.join(rootReal, 'setup');
  const installation = readJsonIfExists(path.join(setup, 'installation.json'));
  if (!installation) refuse(EXIT.refused, 'setup/installation.json is missing; cannot verify the installed extension identity');
  const extensionId = installation.extensionId;
  if (typeof extensionId !== 'string' || !/^[a-p]{32}$/.test(extensionId)) {
    refuse(EXIT.identity, 'setup/installation.json does not contain a valid extensionId');
  }
  const buildInfo = readJsonIfExists(path.join(setup, 'edge-extension', 'build-info.json'));
  if (buildInfo && buildInfo.extensionId !== extensionId) {
    refuse(EXIT.identity, `extension id mismatch: installation.json=${extensionId} build-info.json=${buildInfo.extensionId}`);
  }
  const nativeHost = readJsonIfExists(path.join(setup, 'native-host.json'));
  if (!nativeHost) refuse(EXIT.refused, 'setup/native-host.json is missing; native registration cannot be preserved');
  const origins = Array.isArray(nativeHost.allowed_origins) ? nativeHost.allowed_origins : [];
  const expectedOrigin = `chrome-extension://${extensionId}/`;
  if (!origins.includes(expectedOrigin)) {
    refuse(EXIT.identity, `setup/native-host.json does not allow ${expectedOrigin}`);
  }
  return {extensionId};
}

export function planSnapshot(rootReal, now = new Date()) {
  const upgradesDir = path.join(rootReal, 'setup', 'upgrades');
  assertInsideRoot(rootReal, upgradesDir);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  let backupPath = path.join(upgradesDir, stamp);
  // A previous snapshot is never reused or overwritten; collisions get a new
  // suffix instead of replacing history.
  for (let index = 1; fs.existsSync(backupPath); index++) {
    backupPath = path.join(upgradesDir, `${stamp}-${index}`);
  }
  assertInsideRoot(rootReal, backupPath);
  const files = SNAPSHOT_FILES.filter(rel => fs.existsSync(path.join(rootReal, ...rel.split('/'))));
  return {upgradesDir, backupPath, files};
}

export function runUpgrade({argv = [], env = process.env, now = new Date()} = {}) {
  const options = parseArgs(argv);
  if (options.help) return {exitCode: EXIT.ok, help: true};
  const root = resolveRoot({root: options.root, env});
  // The production root is refused before any filesystem access beyond this
  // argument check.
  if (root.isProduction && !options.confirmProduction) {
    refuse(EXIT.refused, `refusing to upgrade the production root ${root.absolute} without --confirm-production`);
  }
  const rootReal = assertRoot(root);
  const identity = validateExtensionIdentity(rootReal);
  const plan = planSnapshot(rootReal, now);

  const files = plan.files.map(rel => {
    const source = path.join(rootReal, ...rel.split('/'));
    const data = fs.readFileSync(source);
    return {path: rel, source, data, sha256: sha256(data), bytes: data.length};
  });

  const result = {
    dryRun: options.dryRun,
    root: rootReal,
    backupPath: plan.backupPath,
    extensionId: identity.extensionId,
    files: files.map(({path: rel, sha256: hash, bytes}) => ({path: rel, sha256: hash, bytes})),
    deploymentPerformed: false,
    repositoryMigrated: false,
  };
  if (options.dryRun) return {exitCode: EXIT.ok, result};

  fs.mkdirSync(plan.upgradesDir, {recursive: true});
  try {
    fs.mkdirSync(plan.backupPath);
  } catch (error) {
    if (error?.code === 'EEXIST') refuse(EXIT.failure, `upgrade snapshot already exists: ${plan.backupPath}`);
    throw error;
  }
  for (const file of files) {
    const destination = path.join(plan.backupPath, ...file.path.split('/'));
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    // 'wx' guarantees an existing file is never overwritten.
    fs.writeFileSync(destination, file.data, {flag: 'wx'});
    const copied = fs.readFileSync(destination);
    if (sha256(copied) !== file.sha256 || copied.length !== file.bytes) {
      refuse(EXIT.failure, `snapshot hash mismatch after copying ${file.path}`);
    }
  }
  const manifest = {
    schemaVersion: 1,
    kind: 'chatliberate-upgrade-snapshot',
    createdAt: now.toISOString(),
    root: rootReal,
    extensionId: identity.extensionId,
    files: result.files,
    deploymentPerformed: false,
    repositoryMigrated: false,
  };
  const manifestPath = path.join(plan.backupPath, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), {flag: 'wx'});
  result.manifestPath = manifestPath;
  return {exitCode: EXIT.ok, result};
}

const MANUAL_NOTE = 'Manual steps (not performed by this script): rebuild with npm run build:backup using an isolated CHATLIBERATE_EXTENSION_DIR, reload the extension in edge://extensions, then deploy deliberately. No deployment, reload, repository migration, backup run or deletion was performed.';

export function main(argv = process.argv.slice(2), {env = process.env, now = new Date(), stdout = process.stdout, stderr = process.stderr} = {}) {
  try {
    const outcome = runUpgrade({argv, env, now});
    if (outcome.help) {
      stdout.write(usage() + '\n');
      return EXIT.ok;
    }
    const result = outcome.result;
    const lines = [];
    if (result.dryRun) {
      lines.push(`Dry run: nothing was written. Planned snapshot: ${result.backupPath}`);
    } else {
      lines.push(`Pre-upgrade snapshot written: ${result.backupPath}`);
    }
    lines.push(`Extension id preserved: ${result.extensionId}`);
    lines.push(`Files (${result.files.length}):`);
    for (const file of result.files) lines.push(`  ${file.path} sha256=${file.sha256} bytes=${file.bytes}`);
    lines.push(MANUAL_NOTE);
    lines.push(JSON.stringify(result));
    stdout.write(lines.join('\n') + '\n');
    return EXIT.ok;
  } catch (error) {
    if (error instanceof UpgradeError) {
      stderr.write(`Upgrade refused (exit ${error.exitCode}): ${error.message}\n`);
      return error.exitCode;
    }
    stderr.write(`Upgrade failed (exit ${EXIT.failure}): ${error?.message ?? error}\n`);
    return EXIT.failure;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exitCode = main();
