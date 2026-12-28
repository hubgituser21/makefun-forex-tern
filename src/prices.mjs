// Prices from Yahoo's chart API: unofficial, keyless, and free to fail. At most one request per pair per minute.
// The hourly answer also carries the latest price and its time, so one request serves the whole decision.

import { RULES } from './rules.mjs';

const HOST = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HOUR_S = 3600;

/** Closes of finished whole hours, oldest first. Yahoo adds a last row at the current minute and leaves gaps as null. */
export function finishedHours(result, nowMs) {
  const times = result?.timestamp ?? [];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const out = [];
  times.forEach((t, i) => {
    const c = closes[i];
    if (t % HOUR_S === 0 && (t + HOUR_S) * 1000 <= nowMs && Number.isFinite(c) && c > 0) out.push(c);
  });
  return out;
}

export class Prices {
  constructor({ fetch = globalThis.fetch, now = Date.now, log = () => {} }) {
    this.fetch = fetch;
    this.now = now;
    this.log = log;
    this.asked = new Map();
    this.last = new Map();
  }

  /**
   * { price, at, closes } for a pair; closes only when `history` is asked for. Within a minute of the last request
   * the last answer is given again, whatever it was. Null when Yahoo gives nothing usable.
   */
  async read(pair, { history = false } = {}) {
    const now = this.now();
    if (now - (this.asked.get(pair) ?? -Infinity) < 60_000) {
      const kept = this.last.get(pair) ?? null;
      return history && !kept?.closes ? null : kept;
    }
    this.asked.set(pair, now);
    const span = history ? 'interval=60m&range=1mo' : 'interval=1m&range=1d';
    let quote = null;
    try {
      const res = await this.fetch(`${HOST}${pair.replace('-', '')}=X?${span}`, {
        headers: { 'user-agent': AGENT, accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const result = (await res.json())?.chart?.result?.[0];
      const price = Number(result?.meta?.regularMarketPrice);
      const at = Number(result?.meta?.regularMarketTime) * 1000;
      if (!(price > 0) || !(at > 0)) throw new Error('no price in the answer');
      quote = { price, at, closes: history ? finishedHours(result, now) : null };
    } catch (err) {
      this.log(`harga ${pair} gagal: ${err?.message ?? err}`);
    }
    this.last.set(pair, quote);
    return quote;
  }

  /** Whether a quote is young enough to open a position on. */
  fresh(quote) {
    return quote !== null && this.now() - quote.at <= RULES.maxQuoteAge;
  }
}
