import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Runs the backup suite against throwaway extension and backup roots so no test
// can ever touch the production data directory.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatliberate-backup-tests-'));
const extensionDir = path.join(temp, 'extension');
const backupRoot = path.join(temp, 'root');
const env = { ...process.env, CHATLIBERATE_EXTENSION_DIR: extensionDir, CHATLIBERATE_BACKUP_ROOT: backupRoot };
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
let status = 1;
try {
  const build = spawnSync(npm, ['run', 'build:backup'], { cwd: repoRoot, env, stdio: 'inherit', shell: process.platform === 'win32' });
  if (build.error) throw build.error;
  status = build.status ?? 1;
  if (status === 0) {
    const tests = fs.readdirSync(here).filter(name => name.endsWith('.test.mjs')).map(name => path.join(here, name)).sort();
    const run = spawnSync(process.execPath, ['--test', ...tests], { cwd: repoRoot, env, stdio: 'inherit' });
    if (run.error) throw run.error;
    status = run.status ?? 1;
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exit(status);
