// The real program as a real process, in real time, against the mock venue over HTTP: the commit check, the
// single-copy lock, a hard kill while a position is being built, the restart, and the emergency command.
// Takes about four minutes. Works in a throwaway clone, never in this folder's state/.

import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLAN } from '../src/plan.mjs';
import { MockVenue } from './mock.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'tern-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (good, text) => {
  if (!good) failed += 1;
  console.log(`${good ? 'ok   ' : 'GAGAL'} ${text}`);
};

// A Tuesday at noon, whatever the day really is.
const offset = Date.parse('2026-12-29T12:00:00Z') - Date.now();
const mock = new MockVenue({ start: Date.now() + offset, tick: 100, latency: 0, leftover: 'inert' });
setInterval(() => mock.advance(Date.now() + offset), 100).unref();
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d)).on('end', () => {
    const host = req.headers['x-real-host'];
    const answer = mock.handle(req.method, host ? `https://${host}${req.url}` : `http://mock${req.url}`, body || undefined);
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;

for (const name of ['src', 'tools', 'package.json']) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
writeFileSync(join(dir, 'PREDICTED.json'), JSON.stringify({ handle: 'mock-tern' }));
writeFileSync(join(dir, '.gitignore'), 'state/\nshim.mjs\n');
// Shifts the clock and sends Yahoo's requests to the mock.
writeFileSync(join(dir, 'shim.mjs'), `const real = Date.now.bind(Date); Date.now = () => real() + ${offset};
const f = globalThis.fetch; globalThis.fetch = (u, o = {}) => { const x = new URL(u); return x.host.includes('yahoo') || x.host.includes('make.fun') ? f('${url}' + x.pathname + x.search, { ...o, headers: { ...o.headers, 'x-real-host': x.host } }) : f(u, o); };\n`);
const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
git('init', '-q');
git('add', '-A');
git('commit', '-qm', 'test');
const commit8 = git('rev-parse', 'HEAD').slice(0, 8);

const env = { ...process.env, CT_API_KEY: 'ct_sk_processtest_0000', PREDICTED_API_URL: url, TERN_LOCK_PORT: String(PLAN.lockPort + 300), TERN_WAIT_MINUTES: '0', TERN_STATE_DIR: join(dir, 'state') };
const run = (script, ...args) => {
  const child = spawn(process.execPath, ['--import', pathToFileURL(join(dir, 'shim.mjs')).href, join(dir, script), ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.text = '';
  child.stdout.on('data', (d) => (child.text += d));
  child.stderr.on('data', (d) => (child.text += d));
  child.done = new Promise((r) => child.on('close', r));
  return child;
};
const held = () => Math.abs([...mock.pos.values()][0]?.qty ?? 0);
const stops = () => mock.live.filter((o) => o.type === 'stop').reduce((a, o) => a + Number(o.qty), 0);
const until = async (good, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !good()) await wait(100);
  return good();
};

try {
  const wrong = run('src/bot.mjs', 'deadbeef');
  await wrong.done;
  check(/bukan commit di folder ini/.test(wrong.text), 'menolak commit yang salah');

  const first = run('src/bot.mjs', commit8);
  check(await until(() => held() > 60_000, 90_000), `uji kecil lewat dan posisi mulai dibuka: ${held()}`);
  const second = run('src/bot.mjs', commit8);
  await second.done;
  check(/sudah berjalan/.test(second.text), 'menolak salinan kedua');
  first.kill('SIGKILL');
  await first.done;
  const before = held();
  await wait(3000);
  check(before - stops() <= 100_001, `dimatikan paksa: posisi ${before}, stop ${stops()}`);

  const again = run('src/bot.mjs', commit8);
  check(await until(() => held() > before + 50_000, 100_000), `menyala lagi dan melanjutkan: ${held()}`);
  check((again.text.match(/UJI KECIL mulai/g) ?? []).length === 0, 'uji kecil tidak diulang');
  await wait(1500);
  check(held() - stops() <= 60_000, `stop mengikuti: posisi ${held()}, stop ${stops()}`);

  // The venue hangs for the first twenty seconds of the emergency command.
  const hungUntil = Date.now() + offset + 20_000;
  mock.stall = (t) => t < hungUntil;
  const flat = run('tools/darurat.mjs');
  await flat.done;
  await again.done;
  check(held() === 0 && mock.live.length === 0, `darurat: posisi ${held()}, order terbuka ${mock.live.length}`);
  check(mock.wrongWay === 0, `darurat saat server macet: posisi berlawanan ${mock.wrongWay}`);
  check(existsSync(join(dir, 'state', 'HALT')), 'HALT tertulis dan bot berhenti sendiri');
  const blocked = run('src/bot.mjs', commit8);
  await blocked.done;
  check(/HALT/.test(blocked.text), 'tidak mau menyala selama HALT ada');
  const files = ['bot.log', 'bot.json'].map((f) => readFileSync(join(dir, 'state', f), 'utf8')).join('\n');
  check(!/processtest/.test(files + first.text + again.text + flat.text), 'kunci tidak ada di log maupun state');
  check(mock.broken.length === 0, `janji yang dilanggar: ${mock.broken.length}${mock.broken[0] ? ` (${mock.broken[0]})` : ''}`);
  if (failed > 0) console.log(files.split('\n').slice(0, 60).join('\n'));
} finally {
  server.closeAllConnections();
  server.close();
  await wait(500);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed === 0 ? 'PROSES LOLOS' : `${failed} GAGAL`);
process.exit(failed === 0 ? 0 : 1);
