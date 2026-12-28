// Emergency stop: closes every forex position and cancels every order except the bind order.
//
//   node --env-file=<key file> tools/darurat.mjs
//
// It first writes state/HALT, which makes a running bot leave within a second or two and keeps it from
// starting again until that file is deleted.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HALT_FILE, STATE_DIR, checkout, claimLock, makeStore } from '../src/files.mjs';
import { hide, makeLog } from '../src/log.mjs';
import { FINAL, VENUE_URL, Venue } from '../src/venue.mjs';

const log = makeLog({ file: join(STATE_DIR, 'bot.log') });
const isBind = (o) => String(o.client_order_id).startsWith('mf1:');

async function main() {
  const key = process.env.CT_API_KEY?.trim();
  if (!key) throw new Error('CT_API_KEY tidak ada: jalankan dengan --env-file');
  hide(key);
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(HALT_FILE, 'Hapus berkas ini kalau bot boleh berjalan lagi.\n');
  log('DARURAT: menutup semua posisi');
  for (let i = 0; i < 20; i++) {
    const lock = await claimLock();
    if (lock) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const venue = new Venue({ key, baseUrl: process.env.PREDICTED_API_URL?.trim() || VENUE_URL, log });
  const store = makeStore();
  const state = store.load() ?? { n: 0 };
  const commit8 = checkout().sha.slice(0, 8);
  const tag = new RegExp(`^mf1\\.${commit8}\\.(\\d+)$`);
  for (const o of await venue.recentOrders()) state.n = Math.max(state.n, Number(tag.exec(o.client_order_id)?.[1] ?? 0));

  // Waits until a market order is over: while the venue hangs, another close would close more than there is.
  const over = async (order) => {
    let seen = await venue.settle(order);
    for (let i = 0; !FINAL.has(seen.status); i++) {
      if (i === 0) log('SERVER MACET: menunggu order itu selesai sebelum mengirim yang berikutnya');
      if (i === 40) throw new Error('server masih macet, jalankan lagi nanti');
      seen = await venue.cancel(seen);
    }
    return seen;
  };
  const clear = async () => {
    for (const o of await venue.openOrders()) {
      if (isBind(o)) continue;
      const seen = await venue.cancel(o);
      if (o.type === 'market') await over(seen);
    }
  };
  await clear();
  for (let i = 0; i < 100; i++) {
    const held = (await venue.positions()).filter((p) => Number(p.qty) !== 0);
    if (held.length === 0) break;
    const p = held[0];
    const size = Math.abs(Number(p.qty));
    state.n += 1;
    store.save(state);
    try {
      const { order } = await venue.send({
        client_order_id: `mf1.${commit8}.${state.n}`,
        symbol: p.symbol,
        asset_class: p.asset_class,
        side: Number(p.qty) > 0 ? 'sell' : 'buy',
        type: 'market',
        qty: size > 100_000 ? '100000' : String(size),
        position_effect: 'close',
        time_in_force: 'gtc',
      });
      const done = await over(order);
      log(`tutup ${done.filled_qty} ${p.symbol}: ${done.status}${done.reason ? ` (${done.reason})` : ''}`);
    } catch (err) {
      if (/masih macet/.test(err.message)) throw err;
      log(`penutupan gagal: ${err.message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  await clear();
  const left = (await venue.positions()).filter((p) => Number(p.qty) !== 0);
  const account = await venue.account();
  log(left.length === 0 ? `DARURAT SELESAI: tanpa posisi, equity ${account.equity}` : `DARURAT BELUM SELESAI: masih ada ${left.map((p) => `${p.qty} ${p.symbol}`).join(', ')} (pasar mungkin tutup, jalankan lagi)`);
}

main()
  .catch((err) => {
    log(`DARURAT GAGAL: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(), 200));
