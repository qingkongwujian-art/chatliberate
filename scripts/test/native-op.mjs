import { spawn } from 'node:child_process';

// Sends one native-message op to the installed backup host and prints the reply.
const op = process.argv[2] || 'config';
const args = process.argv.slice(3);
const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'D:\\ChatGPT-Backups\\setup\\native-host.cmd'], { stdio: ['pipe', 'pipe', 'inherit'] });
let out = Buffer.alloc(0);
child.stdout.on('data', (b) => { out = Buffer.concat([out, b]); });
const body = Buffer.from(JSON.stringify({ op, requestId: 1, ...JSON.parse(args[0] || '{}') }));
const header = Buffer.alloc(4);
header.writeUInt32LE(body.length);
child.stdin.end(Buffer.concat([header, body]));
const code = await new Promise((resolve) => child.on('close', resolve));
if (out.length < 4) { console.error('no reply, exit=' + code); process.exit(1); }
const length = out.readUInt32LE(0);
console.log(out.subarray(4, 4 + length).toString('utf8'));
