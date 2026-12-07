import fs from 'node:fs';
import path from 'node:path';

/**
 * Rebinds the backup to the ChatGPT account that is currently logged in Edge.
 *
 * - Detects the account from the profile's own `oai/apps/accountSwitchSessions`
 *   localStorage entry (the same value ChatGPT itself shows in the account menu).
 * - Backs up config.json before touching it.
 * - Keeps the schedule (enabled + times) untouched.
 *
 * Usage:
 *   node scripts/rebind-backup-account.mjs [--root D:/ChatGPT-Backups]
 *                                          [--profile "<Edge User Data>/Profile 1"]
 *                                          [--email <address>] [--dry-run]
 */

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
};
const has = (name) => args.includes('--' + name);

const root = opt('root', process.env.CHATLIBERATE_BACKUP_ROOT || 'D:/ChatGPT-Backups');
const profile = opt('profile', 'C:/Users/Administrator/AppData/Local/Microsoft/Edge/User Data/Profile 1');
const dryRun = has('dry-run');

function detectEmail() {
  const leveldb = path.join(profile, 'Local Storage', 'leveldb');
  if (!fs.existsSync(leveldb)) throw new Error('Edge profile local storage not found: ' + leveldb);
  const entryRe = /"authProvider":"openai","email":"([^"\\]{3,160})","lastLoggedInAt":(\d{10,16})/g;
  const found = new Map();
  for (const name of fs.readdirSync(leveldb)) {
    const file = path.join(leveldb, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (!stat.isFile()) continue;
    const text = (() => { try { return fs.readFileSync(file).toString('latin1'); } catch { return ''; } })();
    if (!text.includes('accountSwitchSessions')) continue;
    let m;
    entryRe.lastIndex = 0;
    while ((m = entryRe.exec(text))) {
      const at = Number(m[2]);
      if (!found.has(m[1]) || found.get(m[1]) < at) found.set(m[1], at);
    }
  }
  if (!found.size) throw new Error('No logged-in ChatGPT account found in the Edge profile');
  const ranked = [...found.entries()].sort((a, b) => b[1] - a[1]);
  return { email: ranked[0][0], at: new Date(ranked[0][1]).toISOString(), candidates: ranked.length };
}

const configFile = path.join(root, 'config.json');
if (!fs.existsSync(configFile)) throw new Error('config.json not found: ' + configFile);
const config = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));

const detected = opt('email', null) ? { email: opt('email', null), at: '(given on the command line)', candidates: 1 } : detectEmail();
const current = (config.expectedEmail || '').toLowerCase();
const next = detected.email.toLowerCase();

console.log(`detected account : ${detected.email}  (last login ${detected.at}${detected.candidates > 1 ? `, ${detected.candidates} accounts in profile` : ''})`);
console.log(`current binding  : ${config.expectedEmail || '(none)'}`);
if (current === next) {
  console.log('Already bound to the logged-in account. Nothing changed.');
  process.exit(0);
}
if (dryRun) {
  console.log('Dry run: config.json left unchanged.');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupFile = path.join(root, `config.json.bak-${stamp}`);
fs.copyFileSync(configFile, backupFile);
const updated = { ...config, expectedEmail: detected.email };
const temp = `${configFile}.${process.pid}.tmp`;
fs.writeFileSync(temp, JSON.stringify(updated, null, 2));
fs.renameSync(temp, configFile);

const check = JSON.parse(fs.readFileSync(configFile, 'utf8'));
if ((check.expectedEmail || '').toLowerCase() !== next) throw new Error('config.json verification failed');
console.log(`backup of previous config : ${backupFile}`);
console.log(`updated expectedEmail     : ${check.expectedEmail}`);
console.log(`schedule kept              : enabled=${check.enabled} times=${JSON.stringify(check.times)}`);
console.log('Next: run a manual backup from the extension options page to verify.');
