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
    const { choice } = R.pick({ 'EUR-USD': quote(0.001, 0.01), 'AUD-USD': quote(0.002, 0.004), 'USD-JPY': quote(0.0015, -0.01) });
    assert.equal(choice.pair, 'AUD-USD');
    assert.equal(choice.side, 'sell');
    assert.equal(R.pick({ 'EUR-USD': quote(0.001, -0.01) }).choice.side, 'buy');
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
    near(R.goalSum(5), 4 + 1.06 ** -9);
    near(R.returnNeeded(R.goalSum(5), [], 4), 0.06, 1e-12);
    const after = R.dayTarget({ past: [{ r: 0.02 }], totalDays: 5 });
    near(1.02 ** -9 + (1 + after.r) ** -9 + 3, R.goalSum(5), 1e-9);
    assert.equal(after.spread, false);
    const spread = R.dayTarget({ past: [{ r: -0.08 }], totalDays: 5 });
    assert.equal(spread.spread, true);
    near(0.92 ** -9 + 4 * (1 + spread.r) ** -9, R.goalSum(5), 1e-9);
    assert.equal(R.dayTarget({ past: [{ r: -0.08 }, { r: -0.08 }], totalDays: 5, boardScore: 3 }).r, null);
    const last = R.dayTarget({ past: [{ r: 0.01 }, { r: 0 }, { r: 0.005 }, { r: 0 }], totalDays: 5, boardScore: 2, lastDay: true });
    near(R.projectedScore([{ r: 0.01 }, { r: 0 }, { r: 0.005 }, { r: 0 }, { r: last.r }], 5), 2.3, 1e-9);
    near(R.sumFor(R.scoreOf(4.7, 5), 5), 4.7, 1e-12);
    for (let r = -0.3; r < 0.3; r += 0.01) {
      const t = R.dayTarget({ past: [{ r }], totalDays: 5, boardScore: 1 });
      assert.ok(t.r === null || t.r <= R.RULES.maxDayTarget);
    }
  });

  test('board', () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ prize_eligible: i !== 3, values: { mppm_gamma10: 40 - i }, entry_link_url: `https://predicted.gg/a/bot-${i}` }));
    // Rank 25 without the ineligible row 3 and without our own row 10 is row 26, at 14.
    near(R.boardProjection(rows, { ownHandle: 'bot-10', daysCounted: 4, totalDays: 5 }), 14 * 0.8);
    assert.equal(R.boardProjection([], { ownHandle: 'x', daysCounted: 4, totalDays: 5 }), null);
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
