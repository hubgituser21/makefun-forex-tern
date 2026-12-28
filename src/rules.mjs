// Arctic Tern's rules, as pure functions. Everything the bot decides comes from here, and every number
// was fixed before the first trade. Nothing in this file talks to a network or keeps state.

const HOUR = 3600_000;
const MIN = 60_000;

export const RULES = Object.freeze({
  pairs: Object.freeze(['EUR-USD', 'GBP-USD', 'AUD-USD', 'USD-CHF', 'USD-JPY']),
  venue: 'MASSIVE_FX',
  volHours: 120, // hourly returns in the volatility estimate, five trading days
  reversalHours: 24, // the move it bets against
  riskBudget: 0.055, // leverage = riskBudget / daily volatility ...
  maxLeverage: 15, // ... but never above this
  orderFraction: 0.24, // of equity per opening order; the race allows 0.25
  minOpeningOrders: 12, // the race asks for 10 fills
  keepBuyingPower: 0.1, // share of the flat account's buying power left untouched
  stopLoss: 0.08, // of the day's opening equity
  goalReturn: 0.06, // the week's goal: this much in one day, the other days flat
  maxDayTarget: 0.13, // a day is never asked for more
  rankMargin: 1.15, // times the projected score of place 25
  rankPlace: 25,
  chunk: 100_000, // base units per closing order, about what the venue shows at the best price
  openingMinutes: 45, // the longest a position is built
  minHoursLeft: 3, // to open a position
  decisionHour: 3, // UTC
  liquidationMargin: 1.5, // the liquidation price stays this many stop distances away
  maxQuoteAge: 3 * MIN,
  maxQuoteGap: 0.003,
  maxHourlyMove: 0.03, // a larger hourly return in the history is taken for a bad print
  finalCheck: Date.UTC(2027, 0, 4, 14, 45),
  boardFrom: Date.UTC(2026, 11, 31, 3, 0),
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

/** The daily decision is due from 03:00 UTC, as long as three hours are left before the day ends. */
export function decisionDue(ms, { immediately = false } = {}) {
  const day = raceDay(ms);
  if (day === null || !marketOpen(ms)) return false;
  if (dayEnd(day) - ms < RULES.minHoursLeft * HOUR) return false;
  return immediately || ms >= Date.parse(`${day}T00:00:00Z`) + RULES.decisionHour * HOUR;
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
 * and the price now. The most volatile pair is taken, against its move of the last 24 trading hours.
 */
export function pick(quotes) {
  const seen = [];
  for (const pair of RULES.pairs) {
    const q = quotes[pair];
    if (!q || !(q.price > 0)) continue;
    const vol = dailyVolatility(q.closes);
    if (!(vol > 0)) continue;
    const then = q.closes.at(-1 - RULES.reversalHours);
    const move = q.price / then - 1;
    if (move === 0) continue;
    seen.push({ pair, vol, move, side: move > 0 ? 'sell' : 'buy', leverage: leverageFor(vol), price: q.price });
  }
  seen.sort((a, b) => b.vol - a.vol);
  return { choice: seen[0] ?? null, seen };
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

/** The summed growth terms of the week's goal: 6% on one day, the other days flat. */
export function goalSum(totalDays) {
  return totalDays - 1 + growth(RULES.goalReturn);
}

/** The return today that brings the week to `sum`, if the days left after today are flat; Infinity when none does. */
export function returnNeeded(sum, past, daysLeftAfterToday) {
  const room = sum - past.reduce((a, d) => a + growth(d.r, d.rf), 0) - daysLeftAfterToday;
  return room <= 0 ? Infinity : room ** (1 / (1 - GAMMA)) - 1;
}

/** The same, with what is needed spread evenly over today and the days left. */
export function returnNeededSpread(sum, past, daysLeftAfterToday) {
  const days = daysLeftAfterToday + 1;
  const room = (sum - past.reduce((a, d) => a + growth(d.r, d.rf), 0)) / days;
  return room <= 0 ? Infinity : room ** (1 / (1 - GAMMA)) - 1;
}

/**
 * Today's target return. `past` are the finished days, `boardScore` the projected final score of place 25 (null when unread).
 * Answers { r, why, spread }; r is null when no target of at most 13% a day is left, and the bot stops trading.
 * A spread target is only today's share: reaching it ends the day, not the week.
 */
export function dayTarget({ past, totalDays, boardScore = null, lastDay = false }) {
  const after = totalDays - past.length - 1;
  const ranked = boardScore === null ? null : sumFor(Math.max(boardScore, 0.5) * RULES.rankMargin, totalDays);
  if (lastDay && ranked !== null) {
    const r = returnNeeded(ranked, past, after);
    return r <= RULES.maxDayTarget ? { r, why: 'peringkat 25', spread: false } : { r: null, why: 'peringkat 25 tidak terkejar' };
  }
  const goal = goalSum(totalDays);
  const one = returnNeeded(goal, past, after);
  if (one <= RULES.maxDayTarget) return { r: one, why: 'target pekan', spread: false };
  const spread = returnNeededSpread(goal, past, after);
  if (spread <= RULES.maxDayTarget) return { r: spread, why: 'target pekan dibagi rata', spread: true };
  if (ranked === null) return { r: null, why: 'target pekan tidak terkejar dan papan belum terbaca' };
  const board = returnNeededSpread(ranked, past, after);
  return board <= RULES.maxDayTarget ? { r: board, why: 'peringkat 25 dibagi rata', spread: true } : { r: null, why: 'peringkat 25 tidak terkejar' };
}

/**
 * The projected final score of place 25 from the board's rows: today's score of the 25th prize-eligible entry other
 * than ours, times the share of the week's days already counted. Untested with data, as the README says.
 */
export function boardProjection(rows, { ownHandle, daysCounted, totalDays }) {
  const scores = rows
    .filter((e) => e.prize_eligible === true && !String(e.entry_link_url ?? '').endsWith(`/a/${ownHandle}`))
    .map((e) => Number(e.values?.mppm_gamma10))
    .filter(Number.isFinite)
    .sort((a, b) => b - a);
  if (scores.length === 0) return null;
  const at = scores[RULES.rankPlace - 1] ?? 0;
  return at * Math.min(1, daysCounted / totalDays);
}
