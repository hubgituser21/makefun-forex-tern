// Runs the real bot code through a whole race week against the mock venue, in virtual time.

import { Prices } from '../src/prices.mjs';
import { RACE } from '../src/rules.mjs';
import { Tern } from '../src/tern.mjs';
import { Venue } from '../src/venue.mjs';
import { MockVenue } from './mock.mjs';

const HOUR = 3600_000;
export const at = (text) => Date.parse(text);

/** The laptop: asleep from 15:30 to 02:30 UTC (22:30 to 09:30 in Jakarta), when `nights` is on. */
function wakeTime(t, nights) {
  if (!nights) return t;
  const h = (t / HOUR) % 24;
  if (h >= 15.5) return t + (26.5 - h) * HOUR;
  if (h < 2.5) return t + (2.5 - h) * HOUR;
  return t;
}

/**
 * `kills` are instants at which the program dies without warning; it is started again `downtime` later with
 * what it had on disk, or with nothing when `amnesia` is set.
 */
export async function runWeek({ start = at('2026-12-28T09:00:00Z'), end = at(RACE.to), nights = true, kills = [], killWhen = null, downtime = 5 * 60_000, amnesia = false, waitMinutes = 0, pace = 1, quiet = true, onStart = null, ...market } = {}) {
  const mock = new MockVenue({ start, tick: 1000, ...market });
  const deaths = [...kills].sort((a, b) => a - b);
  const lines = [];
  let disk = null;
  let saves = 0;
  let dead = false;
  const dying = () => {
    if (!dead && ((deaths.length > 0 && mock.t >= deaths[0]) || killWhen?.(mock, saves))) {
      deaths.shift();
      dead = true;
    }
    if (dead) throw Object.assign(new Error('killed'), { stopNow: true });
  };
  const inner = mock.fetcher();
  const fetch = async (url, init) => {
    dying();
    const res = await inner(url, init);
    dying();
    return res;
  };
  const sleep = async (ms) => {
    // Counted from now, so waits that run side by side overlap instead of adding up.
    const until = mock.t + ms;
    // Answers already given are read before the clock moves on, as they would be in real time.
    await new Promise((r) => setImmediate(r));
    dying();
    mock.advance(wakeTime(until, nights));
    dying();
  };
  const log = (text) => {
    const line = `${new Date(mock.t).toISOString().slice(5, 19)} ${text}`;
    lines.push(line);
    if (!quiet) console.log(line);
  };
  const store = {
    load: () => (disk === null ? null : JSON.parse(disk)),
    save: (state) => {
      disk = JSON.stringify(state);
      saves += 1;
    },
  };
  let starts = 0;
  while (mock.t < end && starts < 60) {
    dead = false;
    starts += 1;
    const now = () => mock.t;
    const venue = new Venue({ key: 'ct_sk_test_only_000', fetch, sleep, now, log });
    const tern = new Tern({ venue, prices: new Prices({ fetch, now, log }), store, now, sleep, log, commit8: '0123abcd', handle: 'mock-tern', waitMinutes, pace });
    onStart?.(tern, mock);
    const how = await tern.run(() => mock.t >= end);
    if (how !== 'dihentikan' || mock.t >= end) break;
    mock.advance(wakeTime(mock.t + downtime, nights));
    if (amnesia) disk = null;
  }
  mock.advance(end);
  const days = Object.fromEntries(mock.splits.map((s) => [s.day, s.close / s.open - 1]));
  const opens = mock.fills.filter((f) => f.opening);
  return { mock, lines, state: disk ? JSON.parse(disk) : null, starts, days, score: mock.score(), equity: mock.equity(), fills: mock.fills.length, opens, broken: mock.broken, maxBare: mock.maxBare, maxLeverage: mock.maxLeverage, liquidations: mock.liquidations };
}

export function brief(r) {
  const days = Object.entries(r.days).map(([d, x]) => `${d.slice(5)} ${(x * 100).toFixed(1)}%`).join(', ');
  return `skor ${r.score.toFixed(2)}, ${days}, terisi ${r.fills}, G maks ${r.maxLeverage.toFixed(1)}, tanpa stop maks ${(r.maxBare / 1000).toFixed(0)} dtk, minta ${r.mock.requests}`;
}
