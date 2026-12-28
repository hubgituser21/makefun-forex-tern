// Runs Arctic Tern against the live paper venue.
//
//   node --env-file=<key file> src/bot.mjs <first 8 characters of the submitted commit>
//
// It refuses to start when the commit is not the one checked out here, when the files that run were edited
// since, when another copy is running, or while state/HALT exists.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HALT_FILE, ROOT, STATE_DIR, checkout, claimLock, makeStore, sleepUnlessHalted } from './files.mjs';
import { hide, makeLog } from './log.mjs';
import { Prices } from './prices.mjs';
import { RACE } from './rules.mjs';
import { Tern } from './tern.mjs';
import { VENUE_URL, Venue } from './venue.mjs';

const log = makeLog({ file: join(STATE_DIR, 'bot.log') });

async function readBoard() {
  const res = await fetch(`https://make.fun/api/competitions/${RACE.slug}/leaderboard?limit=100`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).entries ?? [];
}

async function main() {
  const key = process.env.CT_API_KEY?.trim();
  if (!key) throw new Error('CT_API_KEY tidak ada: jalankan dengan --env-file');
  hide(key);
  const commit8 = (process.argv[2] ?? process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('beri 8 karakter pertama commit yang dikirim');
  const here = checkout();
  if (!here.sha.startsWith(commit8)) throw new Error(`commit ${commit8} bukan commit di folder ini (${here.sha.slice(0, 8)})`);
  if (here.dirty) throw new Error('isi src, tools atau PREDICTED.json berbeda dari commit: kembalikan dulu');
  if (existsSync(HALT_FILE)) throw new Error('state/HALT ada karena perintah darurat pernah dipakai: hapus dulu kalau memang mau jalan lagi');
  const { handle } = JSON.parse(readFileSync(join(ROOT, 'PREDICTED.json'), 'utf8'));
  const lock = await claimLock();
  if (!lock) throw new Error('Arctic Tern sudah berjalan di jendela lain');

  const venue = new Venue({ key, baseUrl: process.env.PREDICTED_API_URL?.trim() || VENUE_URL, sleep: sleepUnlessHalted, log });
  const { agent } = await venue.get('/v1/me');
  if (agent?.handle !== handle) throw new Error('kunci ini bukan milik agent di PREDICTED.json');

  log(`ARCTIC TERN menyala: @${handle}, commit ${commit8}, uang kertas`);
  // A click selects text in a Windows console, and a console with a selection stops every program that prints to it.
  log('Jangan klik di dalam jendela ini: klik bisa membekukan bot. Kalau judul jendela diawali "Select", tekan Esc.');
  const tern = new Tern({ venue, prices: new Prices({ log }), readBoard, store: makeStore(), sleep: sleepUnlessHalted, log, commit8, handle });
  log(`ARCTIC TERN selesai: ${await tern.run()}`);
  lock.close();
}

main().catch((err) => {
  log(`TIDAK JALAN: ${err.message}`);
  process.exitCode = 1;
});
