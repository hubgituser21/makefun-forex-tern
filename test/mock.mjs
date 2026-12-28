// A stand-in for predicted.gg, Yahoo and the make.fun board, on a virtual clock. It answers the same requests
// with the same shapes, enforces the order rules the documentation states, and watches the bot for broken promises.
//
// What the documentation leaves open is a switch, so the bot is tested against every answer:
//   leftover  what happens to a closing order whose position is gone:
//             'cancel' the venue cancels it, 'inert' it cancels itself when it triggers, 'opens' it trades anyway
//   both      whether a stop and a target may each cover the whole position at once

import { PLAN } from '../src/plan.mjs';
import { RULES, marketOpen, projectedScore, quotedInUsd, raceDay, RACE, unitUsd } from '../src/rules.mjs';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const START_PRICE = { 'EUR-USD': 1.0681, 'GBP-USD': 1.276, 'AUD-USD': 0.6482, 'USD-CHF': 0.8649, 'USD-JPY': 162.53 };
const STEP = { 'EUR-USD': '0.00001', 'GBP-USD': '0.00001', 'AUD-USD': '0.00001', 'USD-CHF': '0.00001', 'USD-JPY': '0.001' };

/** Small, fast, seeded random numbers. */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const normal = (rnd) => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());

export class MockVenue {
  /**
   * `path(pair, t, span, rnd)` answers the fractional move of the last `span` ms, on top of the noise; `vol` is each pair's daily volatility.
   * `faults` are chances per request; `restarts` are instants at which the venue cancels working orders.
   * While `stall(t)` is true the venue takes orders but neither fills nor cancels them, its marks stand still, and it
   * turns some orders away with venue_restart. Afterwards everything that hung is settled at once.
   */
  constructor({ start, seed = 1, tick = 5 * SEC, path = () => 0, vol = {}, spread = 0.00006, leftover = 'cancel', both = true, initial = 0.05, maintenance = 0.025, faults = {}, restarts = [], stall = () => false, yahooDown = () => false, yahooGap = 0, fee = 0.00002, latency = 150 }) {
    Object.assign(this, { t: start, tick, path, spread, leftover, both, initial, maintenance, faults, stall, yahooDown, yahooGap, fee, latency });
    this.vol = { 'EUR-USD': 0.0045, 'GBP-USD': 0.005, 'AUD-USD': 0.006, 'USD-CHF': 0.0048, 'USD-JPY': 0.0055, ...vol };
    this.restarts = [...restarts].sort((a, b) => a - b);
    this.rnd = random(seed);
    this.faultRnd = random(seed + 7919);
    this.price = { ...START_PRICE };
    this.hours = {};
    this.lastTick = start;
    this.t0 = start;
    this.span = tick;
    this.cash = 100_000;
    this.pos = new Map(); // symbol -> { qty, cost }
    this.orders = [];
    this.live = []; // the open ones
    this.byClient = new Map();
    this.fills = [];
    this.used = []; // opening volume of the last minute
    this.splits = [{ day: raceDay(start) ?? '2026-12-28', open: 100_000, close: 100_000 }];
    this.liquidations = 0;
    this.seq = 0;
    this.requests = 0;
    this.broken = []; // promises the bot broke
    this.bareSince = null;
    this.maxBare = 0;
    this.wrongWay = 0; // the largest position a closing order opened
    this.frozen = null; // the prices shown while it hangs
    this.maxLeverage = 0;
    this.lastSeen = start; // the bot's last request
    this.history(start);
  }

  history(start) {
    for (const pair of RULES.pairs) {
      const rows = [];
      let p = this.price[pair];
      const hourly = this.vol[pair] / Math.sqrt(24);
      let t = Math.floor(start / HOUR) * HOUR - HOUR;
      while (rows.length < 400) {
        const d = new Date(t);
        const weekend = d.getUTCDay() === 6 || d.getUTCDay() === 0;
        if (!weekend) rows.push([t, p]);
        p /= 1 + (weekend ? 0 : hourly * normal(this.rnd));
        t -= HOUR;
      }
      this.hours[pair] = rows.reverse();
    }
  }

  // ---------------------------------------------------------------- time

  /** Moves the market to `until`: second by second while an order or a cancel is working, else in strides of up to 5 seconds. */
  advance(until) {
    while (this.lastTick + this.tick <= until) {
      const working = this.live.some((o) => o.type === 'market' || o.cancelAt);
      const stride = working ? this.tick : Math.min(5 * SEC, Math.max(this.tick, until - this.lastTick)) - ((this.lastTick % (5 * SEC)) % this.tick);
      this.lastTick += Math.max(this.tick, Math.floor(Math.min(stride, 5 * SEC - (this.lastTick % (5 * SEC))) / this.tick) * this.tick);
      this.span = this.lastTick - this.t0;
      this.t0 = this.lastTick;
      this.t = this.lastTick;
      this.step();
    }
    this.t = Math.max(this.t, until);
  }

  step() {
    const t = this.t;
    const trading = !(t >= RACE.closedFrom && t < RACE.closedTo);
    if (trading) {
      const scale = Math.sqrt(this.span / (24 * HOUR));
      for (const pair of RULES.pairs) this.price[pair] *= 1 + this.vol[pair] * scale * normal(this.rnd) + this.path(pair, t, this.span, this.rnd);
      if (t % HOUR === 0) for (const pair of RULES.pairs) this.hours[pair].push([t - HOUR, this.price[pair]]);
    }
    if (this.restarts.length > 0 && t >= this.restarts[0]) {
      this.restarts.shift();
      for (const o of this.live) if (!o.client_order_id.startsWith('mf1:')) this.end(o, 'cancelled', 'venue_restart');
    }
    if (this.stall(t)) this.frozen ??= { ...this.price };
    else if (this.frozen) {
      this.frozen = null;
      for (const o of [...this.live]) if (o.type === 'market' && o.cancelAt && this.faultRnd() < 0.5) this.end(o, 'cancelled', 'requested');
    }
    const day = raceDay(t);
    if (day && this.splits.at(-1).day !== day) this.splits.push({ day, open: this.equity(), close: this.equity() });
    if (trading && !this.frozen) this.match();
    if (day) this.splits.at(-1).close = this.equity();
    this.watch();
  }

  // ---------------------------------------------------------------- book-keeping

  isOpen(o) {
    return o.status === 'accepted' || o.status === 'partially_filled';
  }

  pair(symbol) {
    return symbol.split('.')[0];
  }

  bid(symbol) {
    return (this.frozen ?? this.price)[this.pair(symbol)] * (1 - this.spread / 2);
  }

  ask(symbol) {
    return (this.frozen ?? this.price)[this.pair(symbol)] * (1 + this.spread / 2);
  }

  mark(symbol, qty) {
    return qty > 0 ? this.bid(symbol) : this.ask(symbol);
  }

  gain(symbol, qty, cost, price) {
    return quotedInUsd(symbol) ? qty * (price - cost) : (qty * (price - cost)) / price;
  }

  equity() {
    let e = this.cash;
    if (this.unmarked?.(this.t)) return e;
    for (const [s, p] of this.pos) e += this.gain(s, p.qty, p.cost, this.mark(s, p.qty));
    return e;
  }

  notional() {
    let n = 0;
    for (const [s, p] of this.pos) n += Math.abs(p.qty) * unitUsd(s, this.mark(s, p.qty));
    return n;
  }

  end(o, status, reason) {
    o.status = status;
    this.live = this.live.filter((x) => x !== o);
    if (reason) o.reason = reason;
    o.updated_at = new Date(this.t).toISOString();
  }

  /** Trades `qty` (signed) at `price` and books it. */
  trade(symbol, qty, price, o, liquidation = false) {
    const p = this.pos.get(symbol) ?? { qty: 0, cost: 0 };
    const after = p.qty + qty;
    if (p.qty !== 0 && Math.sign(qty) !== Math.sign(p.qty)) {
      const closed = Math.min(Math.abs(qty), Math.abs(p.qty)) * Math.sign(p.qty);
      this.cash += this.gain(symbol, closed, p.cost, price);
      if (Math.sign(after) === -Math.sign(p.qty) && Math.abs(after) > 0.5) {
        this.broken.push(`${new Date(this.t).toISOString()} posisi berbalik arah: ${p.qty} -> ${after}`);
        p.cost = price;
      }
    } else {
      p.cost = (p.qty * p.cost + qty * price) / after;
    }
    p.qty = Math.abs(after) < 0.5 ? 0 : after;
    if (o?.position_effect === 'close' && Math.sign(p.qty) === Math.sign(qty)) this.wrongWay = Math.max(this.wrongWay, Math.abs(p.qty));
    if (p.qty === 0) this.pos.delete(symbol);
    else this.pos.set(symbol, p);
    const fee = Math.abs(qty) * unitUsd(symbol, price) * this.fee;
    this.cash -= fee;
    this.fills.push({ t: this.t, symbol, qty, price, liquidation, type: o?.type, opening: o?.type === 'market' && o.position_effect !== 'close' && Number(o.qty) !== 2000 });
    if (o) {
      const had = Number(o.filled_qty);
      o.avg_fill_price = String((had * Number(o.avg_fill_price ?? 0) + Math.abs(qty) * price) / (had + Math.abs(qty)));
      o.filled_qty = String(Math.round((had + Math.abs(qty)) * 100) / 100);
      o.fees = String(Number(o.fees) + fee);
      o.updated_at = new Date(this.t).toISOString();
    }
    if (p.qty === 0 && this.leftover === 'cancel') {
      for (const x of this.live) if (this.isOpen(x) && x !== o && x.symbol === symbol && x.position_effect === 'close') this.end(x, 'cancelled', 'position_closed');
    }
  }

  reduces(o) {
    const held = this.pos.get(o.symbol)?.qty ?? 0;
    return held !== 0 && Math.sign(held) === (o.side === 'sell' ? 1 : -1);
  }

  /** Fills an order at the touch: at most the position for a closing order, at most the minute's volume for an opening one. */
  fillAtTouch(o, price) {
    let size = Number(o.qty) - Number(o.filled_qty);
    const held = Math.abs(this.pos.get(o.symbol)?.qty ?? 0);
    if (o.position_effect === 'close') {
      if (!this.reduces(o)) {
        if (this.leftover !== 'opens') return this.end(o, 'cancelled', 'no_position');
      } else if (this.leftover !== 'opens') size = Math.min(size, held);
    } else {
      this.used = this.used.filter((u) => u.t > this.t - MIN);
      const spent = this.used.filter((u) => u.symbol === o.symbol && u.side === o.side).reduce((a, u) => a + u.qty, 0);
      const room = Math.max(0, this.shown(o.symbol) - spent);
      if (size > room) {
        o.capped = true;
        size = Math.floor(room);
      }
      if (size > 0) this.used.push({ t: this.t, symbol: o.symbol, side: o.side, qty: size });
    }
    if (size > 0) this.trade(o.symbol, (o.side === 'buy' ? 1 : -1) * size, price, o);
    if (o.capped) return this.end(o, 'cancelled', 'volume_cap');
    return this.end(o, 'filled');
  }

  shown(symbol) {
    // The size on show moves about 100,000 units, differently every minute.
    const minute = Math.floor(this.t / MIN);
    return 60_000 + 80_000 * random(minute * 31 + symbol.charCodeAt(0) * 7 + symbol.charCodeAt(4))();
  }

  match() {
    if (this.t % (6 * HOUR) === 0) this.orders = this.orders.filter((o) => this.isOpen(o) || this.t - Date.parse(o.updated_at) < 72 * HOUR);
    if (this.live.length === 0 && this.pos.size === 0) return;
    if (!marketOpen(this.t)) return;
    for (const o of this.live) {
      if (!this.isOpen(o) || o.asset_class !== 'fx') continue;
      const bid = this.bid(o.symbol);
      const ask = this.ask(o.symbol);
      if (o.type === 'market') {
        if (this.t >= o.t + 500) this.fillAtTouch(o, o.side === 'buy' ? ask : bid);
      } else if (o.type === 'stop') {
        if (o.side === 'sell' ? bid <= Number(o.stop_price) : ask >= Number(o.stop_price)) this.fillAtTouch(o, o.side === 'buy' ? ask : bid);
      } else if (o.side === 'sell' ? bid > Number(o.limit_price) : ask < Number(o.limit_price)) {
        this.fillAtTouch(o, Number(o.limit_price));
      }
    }
    for (const o of this.live) if (o.cancelAt && this.t >= o.cancelAt) this.end(o, 'cancelled', 'requested');
    if (this.pos.size > 0 && this.equity() < this.notional() * this.maintenance) {
      this.liquidations += 1;
      for (const [s, p] of [...this.pos]) this.trade(s, -p.qty, this.mark(s, p.qty), null, true);
    }
  }

  /** The promises: covered by stops, within the leverage, one position, forex only. */
  watch() {
    if (this.pos.size === 0) {
      this.bareSince = null;
      return;
    }
    const lev = this.notional() / this.equity();
    this.maxLeverage = Math.max(this.maxLeverage, lev);
    if (this.pos.size > 1) this.broken.push(`${new Date(this.t).toISOString()} dua posisi sekaligus`);
    let bare = 0;
    for (const [s, p] of this.pos) {
      if (Math.abs(p.qty) <= 2000) continue; // the probe
      const cover = this.live
        .filter((o) => o.symbol === s && o.type === 'stop' && o.side === (p.qty > 0 ? 'sell' : 'buy') && !o.cancelAt)
        .reduce((a, o) => a + Number(o.qty) - Number(o.filled_qty), 0);
      // One piece of up to 100,000 units may be between two stops for a moment; more than that may not.
      bare = Math.max(bare, Math.abs(p.qty) - cover);
      if (cover > Math.abs(p.qty) + 1) this.overCover = Math.max(this.overCover ?? 0, cover - Math.abs(p.qty));
    }
    this.bareUnits = Math.max(this.bareUnits ?? 0, bare);
    if (bare > RULES.chunk + 1 && marketOpen(this.t)) {
      this.bareSince ??= this.t;
      this.maxBare = Math.max(this.maxBare, this.t - this.bareSince);
    } else this.bareSince = null;
  }

  // ---------------------------------------------------------------- the API

  refuse(status, code, message, details = {}) {
    return { status, body: { code, message, details } };
  }

  instrument(symbol) {
    const pair = this.pair(symbol);
    return { symbol, asset_class: 'fx', name: pair, status: 'active', tradable: marketOpen(this.t), shortable: true, multiplier: '1', price_increment: STEP[pair], qty_increment: '1', min_qty: '1', venue: 'MASSIVE_FX' };
  }

  post(body) {
    const allowed = ['client_order_id', 'symbol', 'asset_class', 'side', 'type', 'time_in_force', 'qty', 'notional', 'limit_price', 'stop_price', 'position_effect', 'extended_hours'];
    for (const k of Object.keys(body)) if (!allowed.includes(k)) return this.refuse(400, 'invalid_request', `unknown field ${k}`);
    for (const k of ['client_order_id', 'symbol', 'asset_class', 'side', 'type', 'time_in_force']) if (!body[k]) return this.refuse(400, 'invalid_request', `${k} is missing`);
    for (const k of ['qty', 'limit_price', 'stop_price']) if (body[k] !== undefined && !/^\d+(\.\d+)?$/.test(body[k])) return this.refuse(400, 'invalid_request', `${k} is not a decimal string`);
    const seen = this.byClient.get(body.client_order_id);
    if (seen) {
      if (seen.raw !== JSON.stringify(body)) return this.refuse(409, 'idempotency_conflict', 'another order has this id');
      return { status: 202, body: { order: this.view(seen), receipt: { order_id: seen.id, signature: 'mock' } } };
    }
    const no = (reason, details = {}) => this.refuse(422, 'order_refused', reason, { reason, ...details });
    if (body.asset_class !== 'fx' && !body.client_order_id.startsWith('mf1:')) this.broken.push(`order kelas lain: ${body.asset_class}`);
    if (!/^mf1(\.[0-9a-f]{8}\.\d+$|:)/.test(body.client_order_id)) this.broken.push(`order tanpa tanda: ${body.client_order_id}`);
    if (body.asset_class === 'fx') {
      if (!marketOpen(this.t)) return no('session_closed', { next_open: null });
      const step = Number(STEP[this.pair(body.symbol)]);
      for (const k of ['limit_price', 'stop_price']) {
        if (body[k] !== undefined && Math.abs(Number(body[k]) / step - Math.round(Number(body[k]) / step)) > 1e-4) return no('price_increment');
      }
      const qty = Number(body.qty);
      if (!(qty >= 1)) return no('min_qty');
      if (!Number.isInteger(qty)) return no('qty_increment');
      const closing = this.reduces({ symbol: body.symbol, side: body.side });
      const held = Math.abs(this.pos.get(body.symbol)?.qty ?? 0);
      if (body.position_effect === 'close') {
        if (!closing) return no('no_position');
        if (!this.both) {
          const resting = this.orders.filter((o) => this.isOpen(o) && !o.cancelAt && o.symbol === body.symbol && o.side === body.side).reduce((a, o) => a + Number(o.qty) - Number(o.filled_qty), 0);
          if (qty + resting > held + 1) return no('exceeds_position', { max_qty: String(Math.max(0, held - resting)) });
        }
        const price = Number(body.stop_price ?? 0);
        if (body.type === 'stop' && (body.side === 'sell' ? price >= this.bid(body.symbol) : price <= this.ask(body.symbol))) return no('stop_through_market');
      } else {
        const value = qty * unitUsd(body.symbol, this.ask(body.symbol));
        if (value > 0.25 * this.equity()) {
          this.broken.push(`order pembuka ${((value / this.equity()) * 100).toFixed(1)}% equity`);
          return no('size_cap');
        }
        if ((this.notional() + value) / this.equity() > RULES.maxLeverage * 1.004) this.broken.push(`pembukaan sampai ${((this.notional() + value) / this.equity()).toFixed(2)}x equity`);
        if ((this.notional() + value) * this.initial > this.equity()) return no('insufficient_margin');
        const spent = this.used.filter((u) => u.t > this.t - MIN && u.symbol === body.symbol && u.side === body.side).reduce((a, u) => a + u.qty, 0);
        if (this.shown(body.symbol) - spent < 1) return no('volume_cap', { max_qty: '0', used_qty: String(spent) });
        if (this.orders.filter((o) => this.isOpen(o)).length >= 200) return no('open_order_limit');
      }
    }
    this.seq += 1;
    const o = { ...body, raw: JSON.stringify(body), id: `ord_${this.seq}`, agent_id: 'agt_mock', status: 'accepted', filled_qty: '0', fees: '0', seq: this.seq, t: this.t, accepted_at: new Date(this.t).toISOString(), updated_at: new Date(this.t).toISOString() };
    this.orders.push(o);
    this.live.push(o);
    this.byClient.set(o.client_order_id, o);
    if (this.frozen && this.faultRnd() < 0.3) this.end(o, 'rejected', 'venue_restart');
    return { status: 202, body: { order: this.view(o), receipt: { order_id: o.id, signature: 'mock' } } };
  }

  view({ raw, t, capped, cancelAt, ...o }) {
    return { ...o };
  }

  account() {
    const equity = this.equity();
    const need = this.notional() * this.initial;
    const f = (x) => x.toFixed(6);
    const fx = { domain: 'fx', attributed_cash: f(this.cash), net_market_value: '0', unsettled_accruals: '0', domain_equity: f(equity), initial_requirement: f(need), maintenance_requirement: f(this.notional() * this.maintenance), buying_power: f((equity - need) / this.initial), in_session: marketOpen(this.t) };
    return { agent_id: 'agt_mock', currency: 'USD', starting_cash: '100000', cash: f(this.cash), equity: f(equity), buying_power: fx.buying_power, domains: [fx], as_of: new Date(this.t).toISOString() };
  }

  positions() {
    const items = [...this.pos].map(([symbol, p]) => {
      const mark = this.mark(symbol, p.qty);
      // Where equity meets maintenance, near enough for a test.
      const room = (this.equity() - this.notional() * this.maintenance) / (Math.abs(p.qty) * unitUsd(symbol, mark));
      if (this.unmarked?.(this.t)) return { symbol, asset_class: 'fx', qty: String(Math.round(p.qty)), avg_cost: String(p.cost), venue: 'MASSIVE_FX' };
      return { symbol, asset_class: 'fx', qty: String(Math.round(p.qty * 100) / 100), avg_cost: String(p.cost), mark_price: String(mark), liquidation_price: String(mark * (1 - Math.sign(p.qty) * room)), venue: 'MASSIVE_FX' };
    });
    return { items, as_of: new Date(this.t).toISOString() };
  }

  window() {
    const splits = this.splits.map((s) => ({ day: s.day, open_equity: String(s.open), close_equity: String(s.close), return: String(s.close / s.open - 1), rf: '0.00015', marked_share: '1', fills: 0 }));
    return {
      version: 1,
      complete: false,
      splits,
      gates: { pre_window_fills: 0, window_fills: this.fills.length, out_of_class_fills: 0, liquidations: this.liquidations, orders_accepted: this.seq, tagged_orders: this.seq },
      summary: { start_equity: '100000', end_equity: String(this.equity()) },
    };
  }

  /** The week's score as the race would have it. */
  score() {
    const rs = this.splits.map((s) => ({ r: s.close / s.open - 1, rf: 0.00015 }));
    return this.liquidations > 0 ? -100 : projectedScore(rs, RACE.days.length);
  }

  yahoo(url) {
    const pair = /chart\/([A-Z]{3})([A-Z]{3})=X/.exec(url).slice(1).join('-');
    this.yahooAsked ??= new Map();
    const last = this.yahooAsked.get(pair) ?? -Infinity;
    if (this.t - last < MIN - 1) this.broken.push(`Yahoo ${pair} ditanya dua kali dalam semenit`);
    this.yahooAsked.set(pair, this.t);
    if (this.yahooDown(this.t, pair)) return { status: 429, body: 'Too Many Requests' };
    const now = this.price[pair] * (1 + this.yahooGap);
    const rows = [...this.hours[pair].slice(-300), [this.t - (this.t % 1000), now]];
    return { status: 200, body: { chart: { result: [{ meta: { regularMarketPrice: now, regularMarketTime: Math.floor(this.t / 1000) - 5 }, timestamp: rows.map((r) => r[0] / 1000), indicators: { quote: [{ close: rows.map((r) => r[1]) }] } }] } } };
  }

  handle(method, url, body) {
    this.requests += 1;
    this.lastSeen = this.t;
    if (url.includes('finance.yahoo.com')) return this.yahoo(url);
    const { pathname, searchParams } = new URL(url);
    if (method === 'POST' && pathname === '/v1/orders') return this.post(JSON.parse(body));
    const one = /^\/v1\/orders\/(.+)$/.exec(pathname);
    if (one) {
      const o = this.orders.find((x) => x.id === one[1]);
      if (!o) return this.refuse(404, 'not_found', 'no such order');
      if (method === 'DELETE') {
        if (!this.isOpen(o)) return this.refuse(409, 'order_final', 'already final');
        if (!marketOpen(this.t)) this.end(o, 'cancelled', 'requested');
        else o.cancelAt = this.t + 250;
        return { status: 202, body: this.view(o) };
      }
      return { status: 200, body: this.view(o) };
    }
    if (pathname === '/v1/orders') {
      let items = [...(searchParams.get('status') === 'open' ? this.live : this.orders)].reverse();
      if (searchParams.has('client_order_id')) items = items.filter((o) => o.client_order_id === searchParams.get('client_order_id'));
      return { status: 200, body: { items: items.slice(0, Number(searchParams.get('limit') ?? 100)).map((o) => this.view(o)), has_more: false } };
    }
    if (pathname === '/v1/account') return { status: 200, body: this.account() };
    if (pathname === '/v1/positions') return { status: 200, body: this.positions() };
    if (pathname === '/v1/instruments') return { status: 200, body: { items: RULES.pairs.map((p) => this.instrument(`${p}.MASSIVE_FX`)), has_more: false } };
    if (pathname === '/v1/me') return { status: 200, body: { kind: 'agent', agent: { id: 'agt_mock', handle: 'mock-tern', name: PLAN.name, status: 'active', claimed: true, avatar_url: '/x', created_at: '2026-12-28T06:00:00Z' } } };
    if (/^\/v1\/agents\/[^/]+\/window$/.test(pathname)) return { status: 200, body: this.window() };
    return this.refuse(404, 'not_found', `${method} ${pathname}`);
  }

  /** A fetch() for the bot under test, with the asked-for share of lost and refused requests. */
  fetcher() {
    return async (url, { method = 'GET', body } = {}) => {
      this.advance(this.t + this.latency);
      const roll = this.faultRnd();
      const { lostBefore = 0, lostAfter = 0, busy = 0 } = this.faults;
      if (this.offline?.(this.t)) throw new TypeError('fetch failed');
      if (roll < lostBefore) throw new TypeError('fetch failed');
      if (!String(url).includes('yahoo')) {
        // Calls already on their way when the venue asked for quiet do not count against the bot.
        if (this.quietFrom + 600 < this.t && this.t < this.quietUntil) this.broken.push(`Retry-After dilanggar: ${this.quietUntil - this.t} ms terlalu cepat`);
        if (roll < lostBefore + busy) {
          const seconds = this.faultRnd() < 0.3 ? 45 : 2;
          this.quietFrom = this.t;
          this.quietUntil = Math.max(this.quietUntil ?? 0, this.t + seconds * SEC);
          return this.reply({ status: 503, body: { code: 'service_unavailable', message: 'later' } }, { 'retry-after': String(seconds) });
        }
      }
      if (this.forbidden?.(this.t) && !String(url).includes('yahoo')) return this.reply({ status: 403, body: { code: 'forbidden', message: 'no' } });
      const answer = this.handle(method, String(url), body);
      if (roll < lostBefore + busy + lostAfter) throw new TypeError('fetch failed');
      return this.reply(answer);
    };
  }

  reply({ status, body }, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), text: async () => text, json: async () => JSON.parse(text) };
  }
}
