// Small checks of the pure parts: grids, calendar, sizing, prices, targets, the log's scrubbing.

import assert from 'node:assert/strict';
import { onGrid } from '../src/decimal.mjs';
import { scrub } from '../src/log.mjs';
import { finishedHours } from '../src/prices.mjs';
import * as R from '../src/rules.mjs';
import { bindNonce } from '../tools/siapkan.mjs';

const at = (text) => Date.parse(text);
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

export function units() {
  let n = 0;
  const test = (name, f) => {
    try {
      f();
      n += 1;
    } catch (err) {
      throw new Error(`${name}: ${err.message}`);
    }
  };

  test('grid', () => {
    assert.equal(onGrid(0.3, '0.1'), '0.3');
    assert.equal(onGrid(1.068149, '0.00001'), '1.06814');
    assert.equal(onGrid(1.068141, '0.00001', 'ceil'), '1.06815');
    assert.equal(onGrid(162.5318, '0.001', 'ceil'), '162.532');
    assert.equal(onGrid(1482313.77, '1'), '1482313');
    assert.equal(onGrid(100000, '1000'), '100000');
    assert.throws(() => onGrid(NaN, '0.1'));
  });

  test('calendar', () => {
    assert.equal(R.raceDay(at('2026-12-28T21:59:59Z')), '2026-12-28');
    assert.equal(R.raceDay(at('2026-12-28T22:00:00Z')), '2026-12-29');
    assert.equal(R.raceDay(at('2026-12-31T22:00:00Z')), null);
    assert.equal(R.raceDay(at('2027-01-03T21:59:00Z')), null);
    assert.equal(R.raceDay(at('2027-01-03T22:00:00Z')), '2027-01-04');
    assert.equal(R.marketOpen(at('2026-12-29T21:54:59Z')), true);
    assert.equal(R.marketOpen(at('2026-12-29T21:55:00Z')), false);
    assert.equal(R.marketOpen(at('2026-12-29T22:14:59Z')), false);
    assert.equal(R.marketOpen(at('2026-12-29T22:15:00Z')), true);
    assert.equal(R.marketOpen(at('2027-01-01T12:00:00Z')), false);
    assert.equal(R.marketOpen(at('2027-01-03T22:20:00Z')), true);
    assert.equal(R.marketOpen(at('2027-01-04T21:55:00Z')), false);
    assert.equal(R.decisionDue(at('2026-12-29T02:59:59Z')), false);
    assert.equal(R.decisionDue(at('2026-12-29T03:00:00Z')), true);
    assert.equal(R.decisionDue(at('2026-12-29T19:00:00Z')), true);
    assert.equal(R.decisionDue(at('2026-12-29T19:00:01Z')), false);
    assert.equal(R.decisionDue(at('2026-12-28T23:00:00Z')), false);
    // The last day ends for this bot at 14:45 UTC, so 11:45 is the latest it may still open.
    assert.equal(R.decisionDue(at('2027-01-04T11:45:00Z')), true);
    assert.equal(R.decisionDue(at('2027-01-04T11:45:01Z')), false);
  });

  test('missed days are flat days', () => {
    const past = [{ day: '2026-12-29', r: 0.02, rf: 0 }];
    assert.deepEqual(R.withMissedDays(past, '2026-12-30').map((d) => [d.day, d.r]), [['2026-12-28', 0], ['2026-12-29', 0.02]]);
    assert.deepEqual(R.withMissedDays([], '2026-12-28'), []);
    // New Year's Day, when the venue lists it, stays; it is never invented.
    assert.equal(R.withMissedDays([{ day: '2027-01-01', r: 0, rf: 0 }], '2027-01-04').length, 5);
    assert.equal(R.withMissedDays([], '2027-01-04').length, 4);
  });

  test('volatility and pick', () => {
    const flat = (r) => Array.from({ length: 200 }, (_, i) => (i % 2 ? 1 + r : 1));
    near(R.dailyVolatility(flat(0.001)), 0.001 * Math.sqrt(24), 1e-5);
    assert.equal(R.dailyVolatility(flat(0.001).slice(0, 120)), null);
    assert.equal(R.dailyVolatility([...flat(0.001).slice(0, 199), 1.2]), null);
    const quote = (r, move) => {
      const closes = flat(r);
      return { closes, price: closes.at(-25) * (1 + move) };
    };
    const three = { 'EUR-USD': quote(0.001, 0.01), 'AUD-USD': quote(0.002, 0.004), 'USD-JPY': quote(0.0015, -0.01) };
    const take = (rank, follow) => {
      const { choice } = R.pick(three, { rank, follow });
      return `${choice.pair} ${choice.side}`;
    };
    assert.deepEqual([take(0, false), take(1, false), take(2, false)], ['AUD-USD sell', 'USD-JPY buy', 'EUR-USD sell']);
    assert.deepEqual([take(0, true), take(1, true), take(2, true)], ['AUD-USD buy', 'USD-JPY sell', 'EUR-USD buy']);
    assert.equal(R.pick({ 'EUR-USD': quote(0.001, -0.01) }, { rank: 1, follow: true }).choice, null);
    near(R.leverageFor(0.011), 5);
    assert.equal(R.leverageFor(0.001), 15);
  });

  test('price for an equity, all four kinds of position', () => {
    for (const symbol of ['EUR-USD.MASSIVE_FX', 'USD-JPY.MASSIVE_FX']) {
      for (const sign of [1, -1]) {
        const cost = symbol.startsWith('EUR') ? 1.07 : 162;
        const mark = cost * 1.001;
        const qty = sign * 1_200_000;
        const equity = 100_000 + R.profitUsd(symbol, qty, cost, mark);
        for (const goal of [92_000, 106_000]) {
          const p = R.priceForEquity({ symbol, qty, cost, mark, equity, goal });
          near(100_000 + R.profitUsd(symbol, qty, cost, p), goal, 1e-4);
          assert.equal(Math.sign(p - mark), Math.sign((goal - equity) * sign));
        }
        // A third is filled and the rest fills at the mark: the stop is where the whole position loses 8%.
        const part = qty / 3;
        const now = 100_000 + R.profitUsd(symbol, part, cost, mark);
        const p = R.priceForEquity({ symbol, qty: part, cost, mark, equity: now, goal: 92_000, full: qty });
        near(now - R.profitUsd(symbol, part, cost, mark) + R.profitUsd(symbol, part, cost, p) + R.profitUsd(symbol, qty - part, mark, p), 92_000, 1e-3);
      }
    }
  });

  test('score and targets', () => {
    near(R.scoreOf(R.goalSum(5), 5), R.RULES.weekScore, 1e-9);
    // After a missed Monday the same share is asked of each of the four days left, and four of them make the goal.
    const first = R.dayTarget({ past: [{ r: 0 }], totalDays: 5 });
    assert.equal(first.spread, true);
    near(first.r, 0.0249, 1e-4);
    near(R.projectedScore([{ r: 0 }, ...Array.from({ length: 4 }, () => ({ r: first.r }))], 5), R.RULES.weekScore, 1e-9);
    // Good days lower the share of the days left; it never jumps to the whole rest at once.
    const third = R.dayTarget({ past: [{ r: 0 }, { r: 0.03 }], totalDays: 5 });
    assert.equal(third.spread, true);
    assert.ok(third.r < first.r && third.r > 0.02);
    // The last day's target completes the goal and ends the week, and so does a goal met early.
    const last = R.dayTarget({ past: [{ r: 0 }, { r: 0.03 }, { r: 0.03 }, { r: 0.01 }], totalDays: 5 });
    assert.equal(last.spread, false);
    near(R.projectedScore([{ r: 0 }, { r: 0.03 }, { r: 0.03 }, { r: 0.01 }, { r: last.r }], 5), R.RULES.weekScore, 1e-9);
    const met = R.dayTarget({ past: [{ r: 0.12 }, { r: 0.12 }], totalDays: 5 });
    assert.ok(met.r <= 0 && met.spread === false);
    // One lost day can still be made good, two cannot.
    const back = R.dayTarget({ past: [{ r: 0 }, { r: -0.08 }], totalDays: 5 });
    assert.equal(back.spread, true);
    near(1 + 0.92 ** -9 + 3 * (1 + back.r) ** -9, R.goalSum(5), 1e-9);
    assert.equal(R.dayTarget({ past: [{ r: 0 }, { r: -0.08 }, { r: -0.08 }], totalDays: 5 }).r, null);
    near(R.sumFor(R.scoreOf(4.7, 5), 5), 4.7, 1e-12);
    for (let r = -0.3; r < 0.3; r += 0.01) {
      const t = R.dayTarget({ past: [{ r }], totalDays: 5 });
      assert.ok(t.r === null || t.r <= R.RULES.maxDayTarget);
    }
  });

  test('yahoo rows', () => {
    const t0 = at('2026-12-28T00:00:00Z') / 1000;
    const result = { timestamp: [t0, t0 + 3600, t0 + 7200, t0 + 10800, t0 + 11742], indicators: { quote: [{ close: [1, null, 3, 4, 5] }] } };
    assert.deepEqual(finishedHours(result, (t0 + 11742) * 1000), [1, 3]);
    assert.deepEqual(finishedHours(result, (t0 + 14400) * 1000), [1, 3, 4]);
  });

  test('nothing secret in a log line', () => {
    for (const text of ['Authorization: Bearer ct_sk_abc123def456', 'ct_live_abc123def456', '{"user_id":"abcdef123456"}', 'a@b.example', 'af_abcdef123456']) {
      assert.doesNotMatch(scrub(text), /abc123|abcdef|a@b/);
    }
  });

  test('bind nonce', () => assert.match(bindNonce('account', 'agt_x'), /^mf1:[a-z2-7]{40}$/));
  return n;
}
