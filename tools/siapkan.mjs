// Checks the agent behind the key, and with --bind places the bind order and writes PREDICTED.json.
//
//   node --env-file=<path to the key file> tools/siapkan.mjs           reads only
//   node --env-file=<path to the key file> tools/siapkan.mjs --bind    places the bind order
//
// The make.fun account id is read here, at run time, from the CLI's credentials file. It is hashed into
// the nonce and is never printed or stored. Output also goes to state/siapkan.log.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hide, makeLog } from '../src/log.mjs';
import { VENUE_URL, Venue } from '../src/venue.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SLUG = 'predicted-forex-week-01';
const AGENT_NAME = 'Arctic Tern Currency Desk';
const RACE_OPENS = '2026-12-27T18:38:00Z';
const RACE_ENDS = '2027-01-04T22:00:00Z';
const PAIRS = ['EUR-USD', 'GBP-USD', 'AUD-USD', 'USD-CHF', 'USD-JPY'].map((p) => `${p}.MASSIVE_FX`);

const log = makeLog({ file: join(ROOT, 'state', 'siapkan.log') });

/** Lowercase RFC 4648 base32 without padding. */
function base32(bytes) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  return bits
    .match(/.{1,5}/g)
    .map((chunk) => alphabet[parseInt(chunk.padEnd(5, '0'), 2)])
    .join('');
}

export function bindNonce(accountId, agentId) {
  const digest = createHash('sha256').update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`, 'utf8').digest();
  return `mf1:${base32(digest).slice(0, 40)}`;
}

/** The make.fun account id, from the environment or the CLI's credentials file. */
function accountId() {
  if (process.env.MAKEFUN_ACCOUNT_ID?.trim()) return process.env.MAKEFUN_ACCOUNT_ID.trim();
  const file = join(homedir(), '.makefun', 'credentials');
  const stored = JSON.parse(readFileSync(file, 'utf8'))?.keys ?? {};
  const entry = stored['https://make.fun'] ?? Object.entries(stored).find(([origin]) => origin.includes('make.fun'))?.[1];
  if (!entry?.user_id) throw new Error('The credentials file holds no user_id for https://make.fun');
  return entry.user_id;
}

async function main() {
  const key = process.env.CT_API_KEY?.trim();
  if (!key) throw new Error('CT_API_KEY is missing: run this with --env-file');
  hide(key);
  const venue = new Venue({ key, baseUrl: process.env.PREDICTED_API_URL?.trim() || VENUE_URL, log });
  let ok = true;
  const check = (good, text) => {
    if (!good) ok = false;
    log(`${good ? 'OK   ' : 'GAGAL'} ${text}`);
  };

  const { agent } = await venue.get('/v1/me');
  if (!agent) throw new Error('This key belongs to no agent');
  check(agent.name === AGENT_NAME, `nama agent: ${agent.name}`);
  check(Date.parse(agent.created_at) >= Date.parse(RACE_OPENS), `dibuat: ${agent.created_at}`);
  check(agent.claimed === true, `sudah diklaim: ${agent.claimed}`);
  check(Boolean(agent.avatar_url), `foto profil: ${agent.avatar_url ? 'ada' : 'BELUM ADA'}`);
  log(`handle: ${agent.handle}, status ${agent.status}, jeda publik ${agent.public_delay_seconds} detik`);

  const window = await venue.window(agent.handle, RACE_OPENS, RACE_ENDS);
  check(window.gates.pre_window_fills === 0, `pre_window_fills: ${window.gates.pre_window_fills}`);
  check(window.gates.out_of_class_fills === 0, `out_of_class_fills: ${window.gates.out_of_class_fills}`);
  log(`window_fills ${window.gates.window_fills}, orders_accepted ${window.gates.orders_accepted}`);
  for (const s of window.splits) log(`hari ${s.day}: buka ${s.open_equity}, tutup ${s.close_equity}, return ${s.return}, rf ${s.rf}`);

  const instruments = await venue.instruments('fx');
  for (const i of instruments) {
    const mark = PAIRS.includes(i.symbol) ? '*' : ' ';
    log(`${mark} ${i.symbol} tradable=${i.tradable} status=${i.status} shortable=${i.shortable} min_qty=${i.min_qty} qty_increment=${i.qty_increment} price_increment=${i.price_increment}`);
  }
  for (const symbol of PAIRS) check(instruments.some((i) => i.symbol === symbol && i.tradable), `${symbol} bisa ditransaksikan`);

  const account = await venue.account();
  log(`akun: equity ${account.equity}, cash ${account.cash}, buying_power ${account.buying_power}, initial ${account.initial_requirement}, maintenance ${account.maintenance_requirement}`);
  for (const d of account.domains ?? []) if (d.domain === 'fx') log(`domain fx: ${JSON.stringify(d)}`);
  const clock = await venue.get('/v1/clock');
  log(`jam server ${clock.time}, sesi fx: ${JSON.stringify(clock.classes.find((c) => c.asset_class === 'fx'))}`);
  const open = await venue.openOrders();
  log(`order terbuka: ${open.length}, posisi terbuka: ${(await venue.positions()).length}`);
  mkdirSync(join(ROOT, 'state'), { recursive: true });
  writeFileSync(join(ROOT, 'state', 'siapkan.json'), JSON.stringify({ handle: agent.handle, instruments, account, window }, null, 1));

  if (!process.argv.includes('--bind')) {
    log(ok ? 'SEMUA CEK LOLOS (hanya membaca, belum bind)' : 'ADA CEK YANG GAGAL (hanya membaca, belum bind)');
    return;
  }
  if (agent.name !== AGENT_NAME || window.gates.pre_window_fills !== 0) throw new Error('Tidak bind: agent di balik kunci ini bukan yang benar');

  const out = join(ROOT, 'PREDICTED.json');
  const account_id = accountId();
  hide(account_id);
  const nonce = bindNonce(account_id, agent.id);
  if (existsSync(out)) {
    const old = JSON.parse(readFileSync(out, 'utf8'));
    if (old.order?.client_order_id === nonce && old.receipt?.signature) {
      log('PREDICTED.json sudah ada dan cocok dengan agent ini. Tidak ada order baru.');
      return;
    }
  }
  const { order, receipt } = await venue.send({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  });
  if (!receipt?.signature) throw new Error('The venue answered without a signed receipt');
  writeFileSync(out, `${JSON.stringify({ handle: agent.handle, order, receipt }, null, 2)}\n`, 'utf8');
  log(`BIND SELESAI: order ${order.id} status ${order.status}, PREDICTED.json ditulis`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    log(`GAGAL: ${err.message}`);
    process.exitCode = 1;
  });
}
