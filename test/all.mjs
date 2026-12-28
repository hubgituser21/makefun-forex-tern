// The whole test run: unit checks, then race weeks against the mock venue, a few processes at a time.
//
//   node test/all.mjs              everything
//   node test/all.mjs <part>...    only these parts

import { spawn } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import { PLAN } from '../src/plan.mjs';
import { RACE, RULES, dayTarget } from '../src/rules.mjs';
import { random } from './mock.mjs';
import { units } from './units.mjs';
import { at, brief, runWeek } from './week.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const LEFTOVERS = ['cancel', 'inert', 'opens'];
const DEADLINE = at(RACE.to);
const from = at('2026-12-28T00:00:00Z');

/** What every week must keep, whatever the market did. Answers the promises broken. */
function verdict(r, { floor = -0.15, bare = 20_000 } = {}) {
  const bad = [...r.broken];
  if (r.liquidations > 0) bad.push('terlikuidasi');
  if (r.maxBare > bare) bad.push(`lebih dari satu potongan tanpa stop selama ${r.maxBare / 1000} detik`);
  for (const [day, x] of Object.entries(r.days)) if (x < floor) bad.push(`hari ${day} rugi ${(x * 100).toFixed(1)}%`);
  const byDay = new Map();
  for (const f of r.opens) {
    const day = new Date(f.t + 2 * HOUR).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? new Set()).add(f.symbol));
  }
  for (const [day, set] of byDay) if (set.size > 1) bad.push(`${day}: lebih dari satu pasangan`);
  const halt = r.lines.find((l) => l.includes('BERHENTI BERTRANSAKSI'));
  if (halt) {
    const late = r.lines.slice(r.lines.indexOf(halt) + 1).find((l) => l.includes('KEPUTUSAN'));
    if (late) bad.push(`membuka posisi setelah berhenti: ${late}`);
  }
  // Every decision against the plan, read back from the log: the right place in the order, the right side.
  r.lines.forEach((line, i) => {
    const d = /KEPUTUSAN \S+: (LONG|SHORT) ([A-Z]{3}-[A-Z]{3})/.exec(line);
    if (!d) return;
    const seen = [];
    for (let k = i - 1; k >= 0 && / {2}[A-Z]{3}-[A-Z]{3}: volatilitas/.test(r.lines[k]); k--) seen.unshift(/ {2}([A-Z]{3}-[A-Z]{3}): volatilitas (\S+)%, 24 jam (\S+)%/.exec(r.lines[k]));
    const mine = seen[PLAN.rank];
    if (seen.some((s, k) => k > 0 && Number(s[2]) > Number(seen[k - 1][2]))) bad.push(`urutan volatilitas salah: ${line}`);
    if (mine?.[1] !== d[2]) bad.push(`bukan pasangan ke-${PLAN.rank + 1}: ${line}`);
    else if (Math.abs(Number(mine[3])) > 0 && (Number(mine[3]) > 0 === PLAN.follow) !== (d[1] === 'LONG')) bad.push(`arah salah: ${line}`);
  });
  // The last day: nothing opened within three hours of the final close, nothing held after it.
  const late = r.opens.find((f) => f.t > RULES.finalClose - 2 * HOUR && f.t < at(RACE.to));
  if (late) bad.push(`membuka posisi menjelang penutupan akhir: ${new Date(late.t).toISOString()}`);
  if (r.mock.t >= at(RACE.to) && r.mock.pos.size > 0) bad.push('masih memegang posisi setelah lomba');
  if (r.lines.some((l) => l.includes('ct_sk'))) bad.push('kunci muncul di log');
  if (Number(r.state?.n) !== undefined && r.fills > 3 && r.opens.length > 0 && r.fills < 10) bad.push(`hanya ${r.fills} transaksi terisi`);
  return bad;
}

const errors = (r) => [...new Set(r.lines.filter((l) => /putaran gagal/.test(l)).map((l) => l.slice(15)))];

/** Each part answers its cases: a name, the options of the week, and an extra check on the result. */
const PARTS = {
  acak: () => Array.from({ length: 24 }, (_, i) => ({ name: `acak ${i}`, week: { seed: 100 + i, leftover: LEFTOVERS[i % 3], both: i % 4 !== 3, waitMinutes: PLAN.waitMinutes, start: (i % 2 ? from : at('2026-12-29T00:00:00Z')) + (3 + (i % 14)) * HOUR } })),
  tren: () =>
    ['naik', 'turun', 'datar'].flatMap((kind, k) =>
      LEFTOVERS.map((leftover, i) => ({
        name: `${kind}, ${leftover}`,
        week: { seed: 200 + 10 * k + i, leftover, vol: kind === 'datar' ? { 'EUR-USD': 0.0008, 'GBP-USD': 0.0008, 'AUD-USD': 0.0008, 'USD-CHF': 0.0008, 'USD-JPY': 0.0008 } : {}, path: (p, t, span) => ({ naik: 0.008, turun: -0.008, datar: 0 })[kind] * (span / (24 * HOUR)) },
      })),
    ),
  lonjakan: () =>
    Array.from({ length: 12 }, (_, i) => {
      const rnd = random(900 + i);
      // Some while the position is being built, some in the night, some at a random hour.
      const when = i % 3 === 0 ? at('2026-12-28T09:00:00Z') + (2 + 9 * rnd()) * MIN : i % 3 === 1 ? at('2026-12-28T18:00:00Z') + 6 * HOUR * rnd() : at('2026-12-29T04:00:00Z') + 60 * HOUR * rnd();
      const sign = i % 2 ? 1 : -1;
      return { name: `lonjakan 2% ${sign > 0 ? 'naik' : 'turun'} ${new Date(when).toISOString().slice(5, 16)}`, week: { seed: 300 + i, leftover: LEFTOVERS[i % 3], path: (p, t, span) => (t > when && t <= when + MIN ? (sign * 0.02 * span) / MIN : 0) }, limits: { floor: -0.2 } };
    }),
  mati: () => [
    ...Array.from({ length: 10 }, (_, i) => {
      const rnd = random(1500 + i);
      const first = at('2026-12-28T09:00:00Z') + (0.3 + 14 * rnd()) * MIN;
      return { name: `dimatikan saat membuka ${i}`, week: { seed: 400 + i, leftover: LEFTOVERS[i % 3], kills: [first, first + 20 * MIN * rnd(), at('2026-12-29T03:00:05Z'), at('2026-12-30T03:01:00Z') + 10 * MIN * rnd()], downtime: 30_000 + 5 * MIN * rnd(), amnesia: i % 5 === 4 } };
    }),
    // Dead from the moment the position is complete until the end of the day: the venue alone must finish it.
    ...['stop', 'target'].map((what, i) => ({
      name: `bot mati, ${what} bekerja sendiri`,
      week: {
        seed: 430 + i,
        end: at('2026-12-28T21:50:00Z'),
        downtime: 24 * HOUR,
        killWhen(m) {
          const held = [...m.pos.values()][0];
          const covered = m.live.filter((o) => o.type === 'limit').reduce((a, o) => a + Number(o.qty), 0);
          if (m.diedAt || !held || Math.abs(held.qty) < 100_000 || covered < Math.abs(held.qty) - 1) return false;
          m.diedAt = m.t;
          return true;
        },
        path(p, t, span) {
          const held = this.pos.get(`${p}.MASSIVE_FX`);
          if (!this.diedAt || !held) return 0;
          return (Math.sign(held.qty) * (what === 'stop' ? -1 : 1) * 0.02 * span) / (8 * HOUR);
        },
      },
      check: (r) => {
        const day = Object.values(r.days)[0];
        const want = what === 'stop' ? -0.08 : dayTarget({ past: [], totalDays: 5 }).r;
        return Math.abs(day - want) < 0.004 && r.mock.pos.size === 0 ? [] : [`hari berakhir ${(day * 100).toFixed(2)}%, posisi ${r.mock.pos.size}`];
      },
    })),
  ],
  gangguan: () => [
    ...Array.from({ length: 6 }, (_, i) => ({ name: `jaringan buruk ${i}`, week: { seed: 500 + i, leftover: LEFTOVERS[i % 3], faults: { lostBefore: 0.03, lostAfter: 0.03, busy: 0.03 } }, limits: { bare: 90_000 } })),
    ...Array.from({ length: 4 }, (_, i) => ({ name: `venue restart ${i}`, week: { seed: 520 + i, leftover: LEFTOVERS[i % 3], restarts: [at('2026-12-28T09:05:00Z'), at('2026-12-28T12:00:00Z'), at('2026-12-29T03:06:00Z'), at('2026-12-30T08:00:00Z')] }, limits: { bare: 90_000 } })),
    { name: 'internet putus 40 menit', week: { seed: 530 }, on: { offline: (t) => t > at('2026-12-28T09:06:00Z') && t < at('2026-12-28T09:46:00Z') } },
    { name: 'server tanpa harga posisi', week: { seed: 534, vol: { 'EUR-USD': 0.003, 'GBP-USD': 0.003, 'AUD-USD': 0.003, 'USD-CHF': 0.003, 'USD-JPY': 0.003 } }, on: { unmarked: (t) => (t > at('2026-12-28T09:04:00Z') && t < at('2026-12-28T09:07:00Z')) || (t > at('2026-12-28T10:00:00Z') && t < at('2026-12-28T10:20:00Z')) }, check: (r) => (r.lines.some((l) => l.startsWith('12-28') && l < '12-28T10:30' && /MENUTUP POSISI/.test(l)) ? ['menutup posisi karena harga kosong'] : []) },
    { name: 'server menolak kunci dua menit', week: { seed: 535 }, on: { forbidden: (t) => t > at('2026-12-28T09:05:00Z') && t < at('2026-12-28T09:07:00Z') }, check: (r) => (r.starts === 1 && r.lines.some((l) => /PEMBUKAAN selesai \(penuh\)/.test(l)) ? [] : ['tidak pulih dari penolakan']) },
    { name: 'Yahoo mati dua hari', week: { seed: 531, yahooDown: (t) => t < at('2026-12-30T00:00:00Z') }, check: (r) => (r.lines.some((l) => /KEPUTUSAN 2026-12-2/.test(l)) ? ['membuka posisi tanpa harga'] : []) },
    { name: 'Yahoo satu pasangan mati', week: { seed: 532, yahooDown: (t, pair) => pair === 'USD-JPY' }, check: (r) => (r.opens.length > 0 ? [] : ['tidak pernah membuka posisi']) },
    { name: 'harga Yahoo meleset 1%', week: { seed: 533, yahooGap: 0.01 }, check: (r) => (r.opens.length === 0 && r.fills < 800 ? [] : [`membuka posisi dengan harga yang salah, atau terlalu banyak uji kecil (${r.fills})`]) },
  ],
  // The venue hangs: orders are taken but neither filled nor cancelled for minutes, then all of them at once.
  macet: () => {
    const opened = (r) => {
      const l = r.lines.find((x) => /PEMBUKAAN selesai/.test(x) && !/: 0 dari/.test(x));
      const [, got, full] = /: (\d+) dari (\d+) unit/.exec(l ?? '') ?? [];
      return got / full > 0.5 ? [] : [`posisi hari itu tidak terbuka: ${l ?? 'tidak ada'}`];
    };
    const straight = (r) => (r.mock.wrongWay > RULES.chunk ? [`order penutup membuka posisi berlawanan ${r.mock.wrongWay}`] : []);
    const between = (a, b) => (t) => t >= a && t < b;
    return [
      ...Array.from({ length: 9 }, (_, i) => {
        const start = at(i % 2 ? '2026-12-29T03:01:00Z' : '2026-12-28T14:34:41Z');
        return { name: `macet sejak menyala, ${2 + 2 * i} menit`, week: { seed: 700 + i, leftover: LEFTOVERS[i % 3], start, waitMinutes: PLAN.waitMinutes, nights: false, end: at('2026-12-30T01:00:00Z'), stall: between(start - MIN, start + (2 + 2 * i) * MIN) }, check: (r) => [...opened(r), ...straight(r)] };
      }),
      ...Array.from({ length: 6 }, (_, i) => {
        const rnd = random(1700 + i);
        const start = at('2026-12-29T03:01:00Z');
        const when = start + (2 + 8 * rnd()) * MIN;
        return { name: `macet saat membuka ${i}`, week: { seed: 720 + i, leftover: LEFTOVERS[i % 3], start, end: at('2026-12-30T01:00:00Z'), kills: i % 2 ? [when + 40_000] : [], stall: between(when, when + (1 + 9 * rnd()) * MIN) }, limits: { bare: 90_000 }, check: (r) => [...opened(r), ...straight(r)] };
      }),
      { name: 'macet satu jam saat membuka', week: { seed: 730, leftover: 'opens', start: at('2026-12-29T03:01:00Z'), end: at('2026-12-29T12:00:00Z'), stall: between(at('2026-12-29T03:03:00Z'), at('2026-12-29T04:03:00Z')) }, check: (r) => [...opened(r), ...straight(r)] },
      ...LEFTOVERS.map((leftover, i) => ({
        name: `macet saat menutup, ${leftover}`,
        week: { seed: 740 + i, leftover, both: false, start: at('2026-12-29T03:01:00Z'), end: at('2026-12-29T14:00:00Z'), kills: i === 1 ? [at('2026-12-29T09:00:00Z')] : [],
          path(p, t, span) {
            const held = this.pos.get(`${p}.MASSIVE_FX`);
            return held && Math.abs(held.qty) > 100_000 && !this.hungAt ? (Math.sign(held.qty) * 0.01 * span) / (8 * HOUR) : 0;
          },
          stall(t) {
            if (!this.hungAt && this.live.some((o) => o.type === 'market' && o.position_effect === 'close' && Number(o.qty) > 50_000)) this.hungAt = t;
            return this.hungAt !== undefined && t < this.hungAt + 10 * MIN;
          } },
        check: (r) => [...straight(r), ...(r.mock.hungAt ? [] : ['tidak pernah menutup']), ...(r.mock.pos.size > 0 ? ['masih ada posisi'] : [])],
      })),
    ];
  },
  aturan: () => [
    { name: 'margin server 10%', week: { seed: 600, initial: 0.1, vol: { 'EUR-USD': 0.003, 'GBP-USD': 0.003, 'AUD-USD': 0.003, 'USD-CHF': 0.003, 'USD-JPY': 0.003 } }, check: (r) => (r.maxLeverage <= 10.1 && r.lines.some((l) => /batas margin/.test(l)) ? [] : [`leverage ${r.maxLeverage}`]) },
    { name: 'likuidasi dekat', week: { seed: 601, maintenance: 0.06, initial: 0.06, vol: { 'EUR-USD': 0.003, 'GBP-USD': 0.003, 'AUD-USD': 0.003, 'USD-CHF': 0.003, 'USD-JPY': 0.003 } }, check: (r) => (r.lines.some((l) => /posisi dikecilkan/.test(l)) ? [] : ['posisi tidak dikecilkan']) },
    // Three good days, then hardly any movement: the last day's position is still open and must go at 14:45 UTC, not at the bell.
    ...LEFTOVERS.map((leftover, i) => ({ name: `penutupan akhir ${i}`, week: { seed: 610 + i, leftover, start: at('2026-12-29T03:05:00Z'), vol: { 'EUR-USD': 0.0008, 'GBP-USD': 0.0008, 'AUD-USD': 0.0008, 'USD-CHF': 0.0008, 'USD-JPY': 0.0008 }, path(p, t, span) {
      const held = this.pos.get(`${p}.MASSIVE_FX`);
      const hour = (t / HOUR) % 24;
      return held && Math.abs(held.qty) > 2000 && t < RACE.closedFrom && hour >= 3 && hour < 15 ? (Math.sign(held.qty) * 0.006 * span) / (8 * HOUR) : 0;
    } }, check: (r) => {
      const close = r.lines.find((l) => l.includes('waktunya membandingkan skor'));
      return close?.startsWith('01-04T14:4') ? [] : [`penutupan akhir: ${close ?? 'tidak ada'}`];
    } })),
    // Monday was missed: the venue's window does not list it, and the target must still count it as a flat day.
    { name: 'mulai Selasa pagi', week: { seed: 619, start: at('2026-12-29T03:02:00Z') }, check: (r) => {
      const first = r.lines.find((l) => l.includes('dibagi rata'));
      return /hari \+2\.49%/.test(first ?? '') ? [] : [`target pertama: ${first ?? 'tidak ada'}`];
    } },
    { name: 'mulai Senin 4 Januari', week: { seed: 623, start: at('2027-01-04T03:02:00Z') }, check: (r) => (r.lines.some((l) => /target pekan tidak terkejar/.test(l)) ? [] : ['mengejar target yang mustahil']) },
    { name: 'mulai Selasa malam', week: { seed: 620, start: at('2026-12-29T14:00:00Z') } },
    { name: 'mulai terlalu sore', week: { seed: 621, start: at('2026-12-28T19:30:00Z'), nights: false }, check: (r) => (r.lines.some((l) => /KEPUTUSAN 2026-12-28/.test(l)) ? ['membuka posisi kurang dari 3 jam sebelum tutup'] : []) },
    { name: 'laptop tidak pernah tidur', week: { seed: 622, nights: false } },
  ],
};

async function runPart(part) {
  const lines = [];
  let bad = 0;
  if (part === 'unit') {
    lines.push(`${units()} kelompok uji satuan lolos`);
  } else {
    for (const c of PARTS[part]()) {
      const week = { ...c.week };
      if (c.on) week.onStart = (_, mock) => Object.assign(mock, c.on);
      const r = await runWeek(week);
      const wrong = [...verdict(r, c.limits), ...(c.check?.(r) ?? [])];
      if (wrong.length > 0) bad += 1;
      lines.push(`${wrong.length === 0 ? 'ok   ' : 'GAGAL'} ${c.name}: ${brief(r)}, dinyalakan ${r.starts}x`);
      for (const w of wrong.slice(0, 6)) lines.push(`        -> ${w}`);
      if (process.env.TERN_VERBOSE || wrong.length > 0) for (const e of errors(r).slice(0, 4)) lines.push(`        ~ ${e}`);
    }
  }
  console.log(lines.join('\n'));
  if (bad > 0) process.exitCode = 1;
}

async function main() {
  const all = ['unit', ...Object.keys(PARTS)];
  if (process.argv[2] === '--part') return runPart(process.argv[3]);
  const wanted = process.argv.slice(2);
  const queue = all.filter((p) => wanted.length === 0 || wanted.includes(p));
  const started = Date.now();
  let failed = 0;
  // Three at a time and at low priority: the machine has other work.
  const worker = async () => {
    for (let part = queue.shift(); part; part = queue.shift()) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--part', part], { stdio: ['ignore', 'pipe', 'inherit'] });
      setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      const code = await new Promise((r) => child.on('close', r));
      if (code !== 0) failed += 1;
      console.log(`== ${part} (${code === 0 ? 'lolos' : 'GAGAL'})\n${out.trimEnd()}`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  console.log(`${failed === 0 ? 'SEMUA LOLOS' : `${failed} BAGIAN GAGAL`} dalam ${((Date.now() - started) / 1000).toFixed(0)} detik; batas lomba ${new Date(DEADLINE).toISOString()}`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
