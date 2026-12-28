// The rules, as pure functions. Everything the bot decides comes from here and from plan.mjs, and every number
// was fixed before the first trade. Nothing in this file talks to a network or keeps state.

import { PLAN } from './plan.mjs';

const HOUR = 3600_000;
const MIN = 60_000;

export const RULES = Object.freeze({
  pairs: Object.freeze(['EUR-USD', 'GBP-USD', 'AUD-USD', 'USD-CHF', 'USD-JPY']),
  venue: 'MASSIVE_FX',
  volHours: 120, // hourly returns in the volatility estimate, five trading days
  moveHours: 24, // the move it follows or bets against, as plan.mjs says
  riskBudget: 0.055, // leverage = riskBudget / daily volatility ...
  maxLeverage: 15, // ... but never above this
  orderFraction: 0.24, // of equity per opening order; the race allows 0.25
  minOpeningOrders: 12, // the race asks for 10 fills
  keepBuyingPower: 0.1, // share of the flat account's buying power left untouched
  stopLoss: 0.08, // of the day's opening equity
  weekScore: 5, // the week's goal, as a final score: about 2.5% on each of four days, after a flat first one
  maxDayTarget: 0.13, // a day is never asked for more: when more is needed, the week is given up
  chunk: 100_000, // base units per closing order, about what the venue shows at the best price
  openingMinutes: 45, // the longest a position is built
  minHoursLeft: 3, // to open a position
  decisionHour: 3, // UTC
  priceRetry: 181_000, // ms between two tries for prices, so a sibling's request falls in another minute
  liquidationMargin: 1.5, // the liquidation price stays this many stop distances away
  maxQuoteAge: 3 * MIN,
  maxQuoteGap: 0.003,
  maxHourlyMove: 0.03, // a larger hourly return in the history is taken for a bad print
  finalClose: Date.UTC(2027, 0, 4, 14, 45), // out of the market for good, while there is still time to compare and enter
});

export const RACE = Object.freeze({
  slug: 'predicted-forex-week-01',
  from: '2026-12-27T18:38:00Z',
  to: '2027-01-04T22:00:00Z',
  days: Object.freeze(['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04']),
  closedFrom: Date.UTC(2026, 11, 31, 22, 0),
  closedTo: Date.UTC(2027, 0, 3, 22, 0),
});

const GAMMA = 10;
const PER_YEAR = 260;

// ---------------------------------------------------------------- calendar

/** The forex day an instant belongs to, named by the date it ends on. New York is UTC-5 all week, so a day ends at 22:00 UTC. */
export function forexDay(ms) {
  return new Date(ms + 2 * HOUR).toISOString().slice(0, 10);
}

/** The race day in force: Friday's holiday and the weekend belong to no day (null), Sunday 22:00 UTC opens Monday. */
export function raceDay(ms) {
  const day = forexDay(ms);
  return RACE.days.includes(day) ? day : null;
}

export function dayEnd(day) {
  return Date.parse(`${day}T22:00:00Z`);
}

/** Whether the venue takes forex orders: not in the daily pause 21:55-22:15 UTC, the holiday, the weekend, or after the race. */
export function marketOpen(ms) {
  if (ms >= Date.parse(RACE.to) - 5 * MIN) return false;
  if (ms >= RACE.closedFrom - 5 * MIN && ms < RACE.closedTo + 15 * MIN) return false;
  const minute = Math.floor((ms % (24 * HOUR)) / MIN);
  return minute < 21 * 60 + 55 || minute >= 22 * 60 + 15;
}

/** The daily decision is due from 03:00 UTC, as long as three hours are left before the day, or the last day's final close. */
export function decisionDue(ms) {
  const day = raceDay(ms);
  if (day === null || !marketOpen(ms)) return false;
  if (Math.min(dayEnd(day), RULES.finalClose) - ms < RULES.minHoursLeft * HOUR) return false;
  return ms >= Date.parse(`${day}T00:00:00Z`) + RULES.decisionHour * HOUR;
}

// ---------------------------------------------------------------- the pick

/** Daily volatility from hourly closes: the root of the summed squared hourly returns of 120 trading hours over 5. */
export function dailyVolatility(closes) {
  const need = RULES.volHours + 1;
  if (closes.length < need) return null;
  const recent = closes.slice(-need);
  let sum = 0;
  for (let i = 1; i < recent.length; i++) {
    const r = recent[i] / recent[i - 1] - 1;
    if (!(Math.abs(r) < RULES.maxHourlyMove)) return null;
    sum += r * r;
  }
  return Math.sqrt(sum / (RULES.volHours / 24));
}

/**
 * One pair and one side. `quotes` maps a pair to { closes, price }: closes of finished trading hours, oldest first,
 * and the price now. The plan says which pair in the order of volatility, and whether to go with or against its
 * move of the last 24 trading hours. `choice` is null when too few pairs could be read to reach that place.
 */
export function pick(quotes, plan = PLAN) {
  const seen = [];
  for (const pair of RULES.pairs) {
    const q = quotes[pair];
    if (!q || !(q.price > 0)) continue;
    const vol = dailyVolatility(q.closes);
    if (!(vol > 0)) continue;
    const then = q.closes.at(-1 - RULES.moveHours);
    const move = q.price / then - 1;
    if (move === 0) continue;
    seen.push({ pair, vol, move, side: move > 0 === plan.follow ? 'buy' : 'sell', leverage: leverageFor(vol), price: q.price });
  }
  seen.sort((a, b) => b.vol - a.vol);
  return { choice: seen[plan.rank] ?? null, seen };
}

export function leverageFor(vol) {
  return Math.min(RULES.maxLeverage, RULES.riskBudget / vol);
}

// ---------------------------------------------------------------- money

/** Whether the pair is quoted in dollars (EUR-USD) or has the dollar as its base (USD-JPY). */
export function quotedInUsd(symbol) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return true;
  if (base === 'USD') return false;
  throw new Error(`${symbol} has no dollar side`);
}

/** Dollars per base unit. */
export function unitUsd(symbol, price) {
  return quotedInUsd(symbol) ? price : 1;
}

/** Profit in dollars of `qty` (negative for a short) bought at `cost`, at `price`. A yen or franc profit converts at the pair's own price. */
export function profitUsd(symbol, qty, cost, price) {
  const raw = qty * (price - cost);
  return quotedInUsd(symbol) ? raw : raw / price;
}

/**
 * The price at which the account's equity reaches `goal`, for a position that will hold `full` units
 * (what is not yet filled is taken to fill at `mark`). `closeFee` is the closing cost as a share of notional.
 */
export function priceForEquity({ symbol, qty, cost, mark, equity, goal, full = qty, closeFee = 0 }) {
  if (Math.sign(full) !== Math.sign(qty || full) || full === 0) throw new Error('No position to price');
  const size = Math.abs(full) > Math.abs(qty) ? full : qty;
  const fees = Math.abs(size) * unitUsd(symbol, mark) * closeFee;
  const settled = equity - profitUsd(symbol, qty, cost, mark);
  const want = goal + fees - settled;
  if (quotedInUsd(symbol)) {
    const avg = (qty * cost + (size - qty) * mark) / size;
    return avg + want / size;
  }
  // size * (1 - avg / p) = want, with avg taken so that profit at `mark` is unchanged by the part still to fill.
  const avg = mark * (1 - (qty * (1 - cost / mark)) / size);
  const share = 1 - want / size;
  return share > 0 ? avg / share : Infinity;
}

// ---------------------------------------------------------------- the score and the day's target

const growth = (r, rf = 0) => ((1 + r) / (1 + rf)) ** (1 - GAMMA);

/** MPPM at gamma 10, annualised over 260 days, from the summed growth terms of `count` days. */
export function scoreOf(sum, count) {
  return (PER_YEAR / (1 - GAMMA)) * Math.log(sum / count);
}

/** The summed growth terms that make `score` over `count` days. */
export function sumFor(score, count) {
  return count * Math.exp((score * (1 - GAMMA)) / PER_YEAR);
}

/** The week's score if every day after `returns` (one { r, rf } per day so far) is flat. */
export function projectedScore(returns, totalDays) {
  const sum = returns.reduce((a, d) => a + growth(d.r, d.rf), 0) + (totalDays - returns.length);
  return scoreOf(sum, totalDays);
}

/** The summed growth terms of the week's goal. */
export function goalSum(totalDays) {
  return sumFor(RULES.weekScore, totalDays);
}

/** The return that, made today and on every day left, brings the week to `sum`; Infinity when none does. */
export function returnNeededSpread(sum, past, daysLeftAfterToday) {
  const days = daysLeftAfterToday + 1;
  const room = (sum - past.reduce((a, d) => a + growth(d.r, d.rf), 0)) / days;
  return room <= 0 ? Infinity : room ** (1 / (1 - GAMMA)) - 1;
}

/**
 * Today's target return, from the finished days in `past`: an even share of what the week's goal still misses.
 * Reaching it ends the day; on the last day, or with the goal already met, it ends the week (`spread` false).
 * Answers { r, why, spread }; r is null when the share is above 13%, and the bot stops trading.
 */
export function dayTarget({ past, totalDays }) {
  const after = totalDays - past.length - 1;
  const share = returnNeededSpread(goalSum(totalDays), past, after);
  if (share > RULES.maxDayTarget) return { r: null, why: 'target pekan tidak terkejar' };
  const spread = after > 0 && share > 0;
  return { r: share, why: spread ? 'target pekan dibagi rata' : 'target pekan', spread };
}

/** The finished days, with a flat one for every race day the venue's window leaves out: the race counts those as flat too. */
export function withMissedDays(past, today) {
  const missed = RACE.days.filter((d) => d < today && !past.some((p) => p.day === d)).map((day) => ({ day, r: 0, rf: 0 }));
  return [...missed, ...past].sort((a, b) => (a.day < b.day ? -1 : 1));
}
