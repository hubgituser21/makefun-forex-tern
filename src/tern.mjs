// The bot itself: one loop that looks at the venue, compares it with the rules, and acts.
// The venue is the truth. Local state only holds what the venue cannot tell: the order counter,
// what was decided today, and the order that was in flight when the program died.

import { onGrid } from './decimal.mjs';
import {
  RACE,
  RULES,
  dayTarget,
  decisionDue,
  marketOpen,
  pick,
  priceForEquity,
  projectedScore,
  raceDay,
  unitUsd,
  withMissedDays,
} from './rules.mjs';
import { FINAL, Refused } from './venue.mjs';

const SEC = 1000;
const MIN = 60 * SEC;
const LAST_DAY = RACE.days.at(-1);
const PROBE_QTY = 2000;
const REACHED = 0.004; // a target counts as reached this close to it: nobody risks 8% for the last 0.4%
const ALIGNED = 0.02; // a resting order stays if its price is within this share of the distance to the market
const LOOSE = 0.25; // the same while the position is still being built and its average cost still moves
const STRAY = 0.3; // a position nobody remembers, below this share of equity: some order that filled late, not the day's position

const num = (x) => Number(x ?? 0);
const pct = (x) => `${(x * 100).toFixed(2)}%`;
const isBind = (o) => String(o.client_order_id).startsWith('mf1:');
const left = (o) => num(o.qty) - num(o.filled_qty);
const priceOf = (o) => num(o.type === 'stop' ? o.stop_price : o.limit_price);

export function freshState() {
  return { version: 1, n: 0, pending: null, late: [], probe: null, days: {}, levels: null, holding: null, closing: null, halt: null };
}

export class Tern {
  /**
   * `store` has load() and save(state); `waitMinutes` is how long it holds back before asking for prices;
   * `pace` stretches the waits between looks (the simulations use it).
   */
  constructor({ venue, prices, store, now = Date.now, sleep, log, commit8, handle, waitMinutes = 0, pace = 1 }) {
    Object.assign(this, { venue, prices, store, now, sleep, log, commit8, handle, waitMinutes, pace });
    this.st = { ...freshState(), ...(store.load() ?? {}) };
    // The minute between two requests for a pair counts across a restart too.
    prices.asked = new Map(Object.entries(this.st.asked ?? {}));
    this.grid = new Map();
    this.bookCache = null;
    this.lastStatus = 0;
    this.crossed = 0;
  }

  save() {
    this.st.asked = Object.fromEntries(this.prices.asked);
    this.store.save(this.st);
  }

  day(day) {
    this.st.days[day] ??= { decided: false, stopped: false, over: null, entry: null, tries: 0, retryAt: 0 };
    return this.st.days[day];
  }

  // ---------------------------------------------------------------- orders

  /**
   * Sends one order under the next number. The body is written to disk before it leaves, so an order whose
   * answer is lost is found again by its id. Answers { order } or { refused }.
   */
  async place(fields) {
    for (let attempt = 1; ; attempt++) {
      this.st.n += 1;
      const body = { client_order_id: `mf1.${this.commit8}.${this.st.n}`, asset_class: 'fx', time_in_force: 'gtc', ...fields };
      this.st.pending = body;
      this.save();
      try {
        const { order } = await this.venue.send(body);
        this.st.pending = null;
        this.save();
        if (order.status === 'rejected' && order.reason === 'venue_restart' && attempt < 4) {
          await this.sleep(2 * SEC);
          continue;
        }
        return { order };
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        this.st.pending = null;
        this.save();
        if (err.status === 401 || err.status === 403) throw err;
        if (err.reason === 'venue_restart' && attempt < 4) {
          await this.sleep(2 * SEC);
          continue;
        }
        return { refused: err };
      }
    }
  }

  /** An order whose answer never came: it stands or it does not, and the venue knows. */
  async settlePending() {
    if (!this.st.pending) return;
    const id = this.st.pending.client_order_id;
    const found = await this.venue.orderByClientId(id);
    if (found) {
      const seen = await this.venue.settle(found, 5 * SEC);
      if (found.type === 'market' && !FINAL.has(seen.status)) this.st.late.push(found.id);
    }
    this.log(`order ${id} tanpa jawaban: ${found ? `ada di server (${found.status})` : 'tidak pernah sampai'}`);
    this.st.pending = null;
    this.save();
  }

  /**
   * Market orders the venue took but neither filled nor cancelled: it hangs, and may still fill them minutes later.
   * Answers whether all of them are over.
   */
  async settleLate() {
    for (const id of [...this.st.late]) {
      const o = await this.venue.cancel({ id, status: 'accepted' }, 3 * SEC);
      if (!FINAL.has(o.status)) continue;
      this.st.late = this.st.late.filter((x) => x !== id);
      this.save();
      this.log(`order yang tertahan sudah selesai: ${o.status}, terisi ${num(o.filled_qty)}`);
    }
    return this.st.late.length === 0;
  }

  /**
   * A market order, waited out. Answers { filled, reason, refused, late }. While an earlier one hangs it sends
   * nothing, and once that one is over the caller has to look again before it knows what is still to be sent.
   */
  async market(symbol, side, qty, effect) {
    if (this.st.late.length > 0) {
      await this.settleLate();
      return { filled: 0, reason: 'order_tertahan', late: true };
    }
    const sent = await this.place({ symbol, side, type: 'market', qty, position_effect: effect });
    if (sent.refused) return { filled: 0, reason: sent.refused.reason, refused: sent.refused };
    let order = await this.venue.settle(sent.order);
    if (!FINAL.has(order.status)) order = await this.venue.cancel(order);
    if (!FINAL.has(order.status)) {
      this.st.late.push(order.id);
      this.save();
      this.log(`SERVER MACET: order ${order.client_order_id} belum diisi atau dibatalkan; tidak ada order pasar baru sebelum itu selesai`);
      return { filled: num(order.filled_qty), reason: 'order_tertahan', late: true, order };
    }
    return { filled: num(order.filled_qty), reason: order.reason ?? order.status, order };
  }

  /** Rests a closing order: a stop, or a limit at the target. */
  async rest(kind, symbol, side, qty, price) {
    const step = this.grid.get(symbol).price_increment;
    // Both kinds round toward the smaller loss or the larger gain: up for a sell, down for a buy.
    const text = onGrid(price, step, side === 'sell' ? 'ceil' : 'floor');
    const field = kind === 'stop' ? { stop_price: text } : { limit_price: text };
    const sent = await this.place({ symbol, side, type: kind, qty, position_effect: 'close', ...field });
    if (sent.refused) this.log(`${kind} ${side} ${qty} ${symbol} @ ${text} DITOLAK: ${sent.refused.message}`);
    return sent;
  }

  async cancelAll(orders) {
    const out = [];
    for (const o of orders) if (!isBind(o)) out.push(await this.venue.cancel(o));
    return out;
  }

  // ---------------------------------------------------------------- looking

  async look() {
    const [account, positions, orders] = await Promise.all([this.venue.account(), this.venue.positions(), this.venue.openOrders()]);
    const held = positions
      .filter((p) => p.asset_class === 'fx' && num(p.qty) !== 0)
      // Without a mark the venue counts the position at its cost, and so does everything computed from this.
      .map((p) => ({ symbol: p.symbol, qty: num(p.qty), cost: num(p.avg_cost), mark: num(p.mark_price) || num(p.avg_cost), marked: num(p.mark_price) > 0, liq: num(p.liquidation_price) }))
      .sort((a, b) => Math.abs(b.qty) - Math.abs(a.qty));
    const fx = account.domains?.find((d) => d.domain === 'fx');
    return {
      equity: num(account.equity),
      power: num(fx?.buying_power ?? account.buying_power),
      pos: held[0] ?? null,
      extra: held.slice(1),
      orders: orders.filter((o) => !isBind(o) && o.asset_class === 'fx'),
    };
  }

  remember(snap) {
    this.st.holding = snap.pos ? { symbol: snap.pos.symbol, qty: snap.pos.qty, at: this.now() } : null;
    this.save();
  }

  async loadGrid() {
    for (const i of await this.venue.instruments('fx')) this.grid.set(i.symbol, i);
  }

  /** The days so far, from the venue's own window: the same numbers the race is scored on. */
  async book(day, { force = false } = {}) {
    const c = this.bookCache;
    if (!force && c && c.day === day && this.now() - c.at < 5 * MIN) return c;
    const w = await this.venue.window(this.handle, RACE.from, RACE.to);
    const today = w.splits.find((s) => s.day === day);
    const past = withMissedDays(w.splits.filter((s) => s.day < day).map((s) => ({ day: s.day, r: num(s.return), rf: num(s.rf) })), day);
    const open = num(today?.open_equity ?? w.splits.filter((s) => s.day < day).at(-1)?.close_equity ?? w.summary.start_equity);
    // The race has five days; New Year's Day makes six only if the venue's window lists it.
    const totalDays = RACE.days.length + past.filter((d) => !RACE.days.includes(d.day)).length;
    this.bookCache = { day, at: this.now(), past, open, rf: num(today?.rf), totalDays, fills: w.gates.window_fills, gates: w.gates };
    return this.bookCache;
  }

  scoreNow(book, equity) {
    return projectedScore([...book.past, { r: equity / book.open - 1, rf: book.rf }], book.totalDays);
  }

  // ---------------------------------------------------------------- resting orders

  /**
   * Makes the resting orders of one kind add up to the position, at `price`, in pieces of at most 100,000 units.
   * Orders at another price are replaced a piece at a time, so at most one piece is ever bare.
   */
  async cover(kind, snap, price, { merge = false, tolerance = ALIGNED } = {}) {
    const { symbol, qty, mark } = snap.pos;
    const side = qty > 0 ? 'sell' : 'buy';
    const g = this.grid.get(symbol);
    const min = num(g.min_qty);
    const slack = Math.abs(mark - price) * tolerance + num(g.price_increment);
    const mine = snap.orders.filter((o) => o.symbol === symbol && o.type === kind && o.side === side);
    let total = mine.reduce((a, o) => a + left(o), 0);

    // Never more closing size than position.
    const keep = [...mine].sort((a, b) => left(b) - left(a));
    while (total > Math.abs(qty) + min / 2 && keep.length > 0) {
      const o = keep.pop();
      await this.venue.cancel(o);
      total -= left(o);
    }

    // What is missing comes before what is merely at the wrong price, so a fault half way never leaves two pieces bare.
    const missing = Math.abs(qty) - total;
    if (missing >= Math.max(min, 1)) {
      const hung = await this.hangPieces(kind, symbol, side, missing, price);
      if (missing - hung >= Math.max(min, 1)) return false; // Refused: the orders that do rest are left alone.
      total += hung;
    }

    const small = merge ? keep.filter((o) => left(o) < RULES.chunk * 0.9) : [];
    const stale = keep.filter((o) => Math.abs(priceOf(o) - price) > slack || (small.length > 1 && small.includes(o)));
    while (stale.length > 0) {
      const group = [stale.shift()];
      let size = left(group[0]);
      while (stale.length > 0 && size + left(stale[0]) <= RULES.chunk) {
        size += left(stale[0]);
        group.push(stale.shift());
      }
      const gone = await this.cancelAll(group);
      if (gone.some((o) => o.status === 'filled')) return false; // It triggered: look again before doing more.
      const hung = await this.hangPieces(kind, symbol, side, size, price);
      if (size - hung >= Math.max(min, 1)) return false; // Refused: cancelling more would only bare more.
    }
    return true;
  }

  async hangPieces(kind, symbol, side, size, price) {
    const g = this.grid.get(symbol);
    let done = 0;
    while (size - done >= num(g.min_qty)) {
      const text = onGrid(Math.min(RULES.chunk, size - done), g.qty_increment);
      if (num(text) <= 0) break;
      const sent = await this.rest(kind, symbol, side, text, price);
      if (sent.refused) break;
      done += num(text);
    }
    return done;
  }

  stopPrice(snap, book, full) {
    const { symbol, qty, cost, mark } = snap.pos;
    return priceForEquity({ symbol, qty, cost, mark, equity: snap.equity, goal: book.open * (1 - RULES.stopLoss), full, closeFee: this.st.probe?.feeRate ?? 0 });
  }

  /** Sets the day's stop and target for a full position, and hangs them. */
  async hang(snap, book, day) {
    if (!snap.pos.marked) return undefined; // Its stops stay as they are until there is a price to set them by.
    const t = dayTarget(book);
    if (t.r === null) return this.closeAll(t.why, { halt: true });
    let now = snap;
    for (let i = 0; i < 6; i++) {
      if (this.st.late.length > 0) return undefined; // Asked for again once the venue has settled what hangs.
      const stop = this.stopPrice(now, book);
      const room = Math.abs(now.pos.mark - now.pos.liq);
      if (!(now.pos.liq > 0) || room >= RULES.liquidationMargin * Math.abs(now.pos.mark - stop)) break;
      const g = this.grid.get(now.pos.symbol);
      this.log(`likuidasi ${now.pos.liq} terlalu dekat dengan stop ${stop.toFixed(5)}: posisi dikecilkan 15%`);
      const cut = onGrid(Math.min(RULES.chunk, Math.abs(now.pos.qty) * 0.15), g.qty_increment);
      const free = await this.freeClosing(now);
      await this.market(now.pos.symbol, now.pos.qty > 0 ? 'sell' : 'buy', onGrid(Math.min(num(cut), free), g.qty_increment), 'close');
      now = await this.look();
      if (!now.pos) return this.remember(now);
    }
    const { symbol, qty, cost, mark } = now.pos;
    const goal = book.open * (1 + t.r);
    const stop = this.stopPrice(now, book);
    const take = priceForEquity({ symbol, qty, cost, mark, equity: now.equity, goal, closeFee: this.st.probe?.feeRate ?? 0 });
    this.st.levels = { day, symbol, stop, take, r: t.r, why: t.why, spread: t.spread };
    this.remember(now);
    this.log(`stop ${stop.toFixed(5)} (hari -${pct(RULES.stopLoss)}), target ${take.toFixed(5)} (hari +${pct(t.r)}, ${t.why}), pasar ${mark}`);
    return this.guard(now, { merge: true });
  }

  /** Whether targets may rest beside stops: only if the probe saw both accepted and a leftover harmless. */
  get restsTargets() {
    const p = this.st.probe;
    return Boolean(p?.both && (p.leftover === 'cancelled' || p.leftover === 'ignored'));
  }

  /** Keeps a held position covered, and closes it when the market is past a level that did not fill. */
  async guard(snap, { merge = false } = {}) {
    const { pos } = snap;
    const { stop, take } = this.st.levels;
    const up = pos.qty > 0 ? 1 : -1;
    if (pos.marked && (pos.mark - stop) * up <= 0) {
      this.crossed += 1;
      const near = Math.abs(pos.mark) * 0.0002;
      const resting = snap.orders.some((o) => o.symbol === pos.symbol && o.type === 'stop' && Math.abs(priceOf(o) - stop) <= near);
      if (!resting || this.crossed >= 2) {
        const rec = this.day(raceDay(this.now()) ?? this.st.levels.day);
        rec.stopped = true;
        return this.closeAll('batas rugi terlewati');
      }
      return undefined;
    }
    if (pos.marked && (pos.mark - take) * up >= 0) {
      this.crossed += 1;
      if (this.restsTargets && this.crossed < 2) return undefined;
      // Today's own target for the whole week ends the week, whatever the closing trades cost on the way out.
      const today = raceDay(this.now());
      const mine = this.st.levels.day === today;
      if (mine && this.st.levels.spread) this.day(today).over = 'target hari ini tercapai';
      return this.closeAll('target tercapai', { halt: mine && !this.st.levels.spread });
    }
    this.crossed = 0;
    const covered = await this.cover('stop', snap, stop, { merge });
    if (covered && this.restsTargets) await this.cover('limit', snap, take, { merge });
    return undefined;
  }

  // ---------------------------------------------------------------- closing

  /**
   * Before a market close: cancels the targets and, unless the probe showed that leftovers do no harm, one stop.
   * Answers how many units may now be closed without the stops left behind outweighing the position.
   */
  async freeClosing(snap) {
    const mine = snap.orders.filter((o) => o.symbol === snap.pos.symbol);
    const limits = mine.filter((o) => o.type === 'limit');
    await this.cancelAll(limits);
    if (this.st.probe?.overClose && this.restsTargets) return Infinity;
    const stops = mine.filter((o) => o.type === 'stop').sort((a, b) => left(b) - left(a));
    if (stops.length === 0) return Infinity;
    const bare = Math.max(0, Math.abs(snap.pos.qty) - stops.reduce((a, o) => a + left(o), 0));
    // A stop taken away for a close that never went through still makes room: no need for another.
    if (bare >= Math.min(RULES.chunk, Math.abs(snap.pos.qty)) * 0.99) return bare;
    await this.venue.cancel(stops[0]);
    return bare + left(stops[0]);
  }

  /** Closes everything at the market, a piece at a time, then clears the resting orders. Survives a restart half way. */
  async closeAll(why, { halt = false } = {}) {
    if (!this.st.closing) {
      this.st.closing = { why, halt };
      this.save();
      this.log(`MENUTUP POSISI: ${why}`);
    }
    for (let i = 0; i < 80; i++) {
      // A close that hangs may still go through: sending another would close more than there is.
      if (this.st.late.length > 0 && !(await this.settleLate())) {
        await this.sleep(5 * SEC);
        continue;
      }
      const snap = await this.look();
      if (!snap.pos) break;
      if (!marketOpen(this.now())) return;
      const { symbol, qty } = snap.pos;
      const g = this.grid.get(symbol);
      const size = Math.min(RULES.chunk, Math.abs(qty), await this.freeClosing(snap));
      // The last piece goes out with every decimal the venue gave.
      const text = Math.abs(qty) - size < num(g.min_qty) ? String(Math.abs(qty)) : onGrid(size, g.qty_increment);
      const done = await this.market(symbol, qty > 0 ? 'sell' : 'buy', text, 'close');
      if (done.reason === 'venue_restart') {
        await this.sleep(5 * SEC); // The venue comes back by itself; the stops stay where they are.
      } else if (done.refused) {
        this.log(`penutupan ditolak: ${done.refused.message}`);
        await this.cancelAll((await this.look()).orders.filter((o) => o.symbol === symbol));
        await this.sleep(2 * SEC);
      }
    }
    const end = await this.look();
    if (end.pos) return;
    await this.cancelAll(end.orders);
    const closing = this.st.closing;
    this.st.closing = null;
    this.st.levels = null;
    if (closing?.halt) this.stopTrading(closing.why);
    this.crossed = 0;
    this.remember(end);
    this.bookCache = null;
    this.log(`posisi tertutup, equity ${end.equity.toFixed(2)}`);
  }

  stopTrading(why) {
    if (this.st.halt) return;
    this.st.halt = { why, at: this.now() };
    this.save();
    this.log(`BERHENTI BERTRANSAKSI: ${why}`);
  }

  /** The position shrank or went without this program closing it: a stop, a target or a liquidation filled at the venue. */
  async noticeExits(snap) {
    const h = this.st.holding;
    if (!h || this.st.closing) return;
    const now = snap.pos;
    const min = num(this.grid.get(h.symbol)?.min_qty) || 1;
    const same = now && now.symbol === h.symbol && Math.sign(now.qty) === Math.sign(h.qty);
    if (same && Math.abs(now.qty) >= Math.abs(h.qty) - min) return;
    const since = h.at - 2 * MIN;
    const fills = (await this.venue.recentOrders()).filter((o) => o.symbol === h.symbol && num(o.filled_qty) > 0 && Date.parse(o.updated_at) >= since);
    const stops = fills.filter((o) => o.type === 'stop');
    const takes = fills.filter((o) => o.type === 'limit');
    for (const o of stops) {
      const day = raceDay(Date.parse(o.updated_at));
      if (day) this.day(day).stopped = true;
    }
    const what = stops.length > 0 ? 'BATAS RUGI kena' : takes.length > 0 ? 'TARGET kena' : 'posisi berkurang tanpa order kita (likuidasi?)';
    this.log(`${what} di server: ${h.qty} -> ${now ? now.qty : 0} ${h.symbol}, equity ${snap.equity.toFixed(2)}`);
    const today = raceDay(this.now());
    if (today && this.st.days[today]?.entry) this.st.days[today].entry.done = true;
    if (!now) this.st.levels = null;
    this.bookCache = null;
    this.remember(snap);
    if (now && !same) await this.closeAll('posisi berlawanan yang tidak kita buka');
  }

  // ---------------------------------------------------------------- the probe

  /** 2,000 euros on the real venue, once: may a stop and a target rest together, and what does a leftover do? */
  async probe() {
    if (this.now() < (this.st.probeAt ?? 0)) return;
    // Whatever goes wrong below, the next try is a while away: each one costs two small trades.
    const later = (minutes) => {
      this.st.probeAt = this.now() + minutes * MIN;
      this.save();
    };
    if (this.st.late.length > 0) return later(1);
    const symbol = `EUR-USD.${RULES.venue}`;
    // With its history, so a decision within the same minute can use this answer instead of asking again.
    const quote = await this.prices.read('EUR-USD', { history: true });
    if (!this.prices.fresh(quote)) {
      this.log('HARGA GAGAL: uji kecil menunggu harga EUR-USD');
      return later(1);
    }
    this.log('UJI KECIL mulai: 2.000 EUR-USD');
    const flatten = async () => {
      for (let i = 0; i < 5; i++) {
        const s = await this.look();
        await this.cancelAll(s.orders);
        const again = await this.look();
        if (!again.pos) return true;
        await this.market(again.pos.symbol, again.pos.qty > 0 ? 'sell' : 'buy', String(Math.abs(again.pos.qty)), 'close');
        if (this.st.late.length > 0) return false; // cycle() closes what is left of it.
      }
      throw new Error('uji kecil tidak bisa menutup posisinya');
    };
    if (!(await flatten())) return later(2);
    const open = await this.market(symbol, 'buy', String(PROBE_QTY), 'open');
    if (open.filled <= 0) {
      this.log(`uji kecil: pembelian tidak terisi (${open.reason})`);
      return later(2);
    }
    const held = (await this.look()).pos;
    const mark = held?.mark || quote.price;
    if (Math.abs(quote.price / mark - 1) > RULES.maxQuoteGap) {
      this.log(`uji kecil: harga Yahoo ${quote.price} terlalu jauh dari server ${mark}, dicoba lagi 15 menit lagi`);
      await flatten();
      return later(15);
    }
    const size = String(held?.qty ?? open.filled);
    const result = { at: this.now(), both: false, overClose: false, leftover: 'unknown', feeRate: num(open.order.fees) / (open.filled * mark), notes: [] };
    const note = (text) => {
      result.notes.push(text);
      this.log(`uji kecil: ${text}`);
    };
    const stillOpen = async (order) => ['accepted', 'partially_filled'].includes((await this.venue.order(order.id)).status);

    const stop = await this.rest('stop', symbol, 'sell', size, mark * 0.99);
    const take = await this.rest('limit', symbol, 'sell', size, mark * 1.01);
    await this.sleep(2 * SEC);
    const stopOpen = stop.order ? await stillOpen(stop.order) : false;
    const takeOpen = take.order ? await stillOpen(take.order) : false;
    result.both = stopOpen && takeOpen;
    note(`stop ${stopOpen ? 'terpasang' : 'TIDAK terpasang'}, target ${takeOpen ? 'terpasang' : `tidak terpasang (${take.refused?.reason ?? 'hilang'})`}`);
    if (!stopOpen) {
      // Without a resting stop nothing here is safe to hold overnight.
      await flatten();
      this.st.probeFails = (this.st.probeFails ?? 0) + 1;
      this.save();
      if (this.st.probeFails < 3) return later(5);
      this.st.probe = { ...result, failed: true };
      this.stopTrading('server tidak menerima stop penutup');
      return;
    }

    const close = await this.market(symbol, 'sell', size, 'close');
    if (close.late) return later(2);
    result.overClose = close.filled > 0;
    note(`tutup dengan order market saat keduanya terpasang: ${close.filled > 0 ? 'terisi' : `ditolak (${close.reason})`}`);
    if (result.overClose) {
      await this.sleep(5 * SEC);
      const rest = [];
      for (const o of [stop.order, take.order]) if (o) rest.push(await this.venue.order(o.id));
      note(`order tertinggal: ${rest.map((o) => `${o.type} ${o.status}${o.reason ? ` (${o.reason})` : ''}`).join(', ')}`);
      if (rest.every((o) => o.status === 'cancelled' || o.status === 'rejected')) result.leftover = 'cancelled';
    }
    await flatten();
    if (result.both && result.overClose && result.leftover !== 'cancelled') result.leftover = await this.probeLeftover(symbol, note, flatten);

    this.st.probe = result;
    this.save();
    this.log(`UJI KECIL selesai: ${this.restsTargets ? 'stop DAN target dititipkan di server' : 'stop dititipkan di server, target dijaga bot'}; biaya ${(result.feeRate * 1e4).toFixed(3)} per 10.000`);
    this.remember(await this.look());
  }

  /** Leaves a target order a hair above the market with no position behind it, and sees whether it sells anyway. */
  async probeLeftover(symbol, note, flatten) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const open = await this.market(symbol, 'buy', String(PROBE_QTY), 'open');
      const held = (await this.look()).pos;
      if (open.filled <= 0 || !held) break;
      const near = await this.rest('limit', symbol, 'sell', String(held.qty), held.mark + 0.00006);
      if (!near.order) break;
      const close = await this.market(symbol, 'sell', String(held.qty), 'close');
      if (close.filled <= 0) {
        await flatten();
        continue; // The target filled first: nothing was learnt.
      }
      const until = this.now() + 3 * MIN;
      while (this.now() < until) {
        await this.sleep(3 * SEC);
        const [o, snap] = [await this.venue.order(near.order.id), await this.look()];
        if (snap.pos) {
          note('order tertinggal MEMBUKA posisi berlawanan');
          await flatten();
          return 'opens';
        }
        if (o.status === 'cancelled' || o.status === 'rejected') {
          note(`order tertinggal tidak berakibat: ${o.status} (${o.reason ?? '-'})`);
          await flatten();
          return 'ignored';
        }
      }
      await flatten();
    }
    note('nasib order tertinggal tidak terbukti: target dijaga bot');
    return 'unknown';
  }

  // ---------------------------------------------------------------- opening

  /** Picks today's pair and side, and writes the plan down before the first order. */
  async decide(snap, day) {
    const rec = this.day(day);
    const now = this.now();
    if (now < rec.retryAt) return;
    await this.loadGrid();
    rec.firstTry ??= now;
    const wanted = RULES.pairs.filter((p) => this.grid.get(`${p}.${RULES.venue}`)?.tradable);
    const quotes = {};
    for (const pair of wanted) {
      const q = await this.prices.read(pair, { history: true });
      if (this.prices.fresh(q)) quotes[pair] = q;
    }
    const { choice, seen } = pick(quotes);
    // For a quarter of an hour it waits for every pair; after that three are enough.
    const enough = seen.length === RULES.pairs.length || (now - rec.firstTry >= 15 * MIN && seen.length >= 3);
    if (!choice || !enough) {
      rec.retryAt = now + RULES.priceRetry;
      this.log(`HARGA GAGAL: ${seen.length} dari ${RULES.pairs.length} pasangan terbaca, dicoba lagi sebentar`);
      this.save();
      return;
    }
    const symbol = `${choice.pair}.${RULES.venue}`;
    const g = this.grid.get(symbol);
    const units = (snap.equity * choice.leverage) / unitUsd(symbol, choice.price);
    const full = num(onGrid(units, g.qty_increment)) * (choice.side === 'buy' ? 1 : -1);
    for (const s of seen) this.log(`  ${s.pair}: volatilitas ${pct(s.vol)}, 24 jam ${pct(s.move)}, G ${s.leverage.toFixed(2)}`);
    this.log(`KEPUTUSAN ${day}: ${choice.side === 'buy' ? 'LONG' : 'SHORT'} ${symbol}, G ${choice.leverage.toFixed(2)}, ${Math.abs(full)} unit`);
    rec.decided = true;
    rec.entry = { symbol, side: choice.side, full, leverage: choice.leverage, price: choice.price, power: snap.power, startedAt: now, nextAt: now, orders: 0, errors: 0, done: false };
    this.save();
    await this.build(snap, rec, day);
  }

  /** 45 minutes, not counting those in which the venue hung, as long as there is time left to hold the position. */
  openingOver(e) {
    const longest = RULES.openingMinutes * MIN;
    const gone = this.now() - e.startedAt;
    const hung = e.hungSince ? this.now() - e.hungSince : 0;
    return gone - hung > longest || (gone > longest && !decisionDue(this.now()));
  }

  /** One burst of opening orders, each with its stop, until the minute's volume is used up. */
  async build(first, rec, day) {
    const e = rec.entry;
    const g = this.grid.get(e.symbol);
    const book = await this.book(day);
    const burst = this.now();
    let snap = first;
    const finish = async (why) => {
      e.done = true;
      e.why = why;
      snap = await this.look();
      await this.noticeExits(snap);
      this.remember(snap);
      const got = snap.pos ? Math.abs(snap.pos.qty) : 0;
      const lev = snap.pos ? (got * unitUsd(e.symbol, snap.pos.mark)) / snap.equity : 0;
      this.log(`PEMBUKAAN selesai (${why}): ${got} dari ${Math.abs(e.full)} unit, ${lev.toFixed(2)}x equity, ${e.orders} order, sisa buying power ${pct(snap.power / e.power)}`);
      if (snap.pos) await this.hang(snap, book, day);
    };
    // Every pass, not only after a fill: a stop the venue refused or lost is hung again here.
    if (snap.pos) await this.cover('stop', snap, this.stopPrice(snap, book, e.full), { tolerance: LOOSE });
    if (this.now() < e.nextAt) return undefined;
    for (;;) {
      if (this.openingOver(e)) return finish('45 menit habis');
      if (!marketOpen(this.now())) return finish('pasar tutup');
      const have = snap.pos?.symbol === e.symbol ? Math.abs(snap.pos.qty) : 0;
      const price = snap.pos?.mark || e.price;
      const unit = unitUsd(e.symbol, price);
      const cap = (snap.equity * Math.min(RULES.orderFraction, e.leverage / RULES.minOpeningOrders)) / unit;
      // The position is measured again at every order, so a fall in equity never leaves it above the leverage chosen.
      const wanted = Math.min(Math.abs(e.full), (snap.equity * e.leverage) / unit);
      let size = Math.min(cap, wanted - have);
      if (have > 0) {
        const perUnit = Math.max(0, (e.power - snap.power) / have);
        const spare = snap.power - RULES.keepBuyingPower * e.power;
        if (perUnit > 0 && size * perUnit > spare) {
          size = Math.max(0, spare / perUnit);
          if (size * unit < 0.02 * snap.equity) return finish('batas margin');
        }
      }
      const text = onGrid(Math.max(0, size), g.qty_increment);
      if (num(text) < Math.max(num(g.min_qty), 1) || size * unit < 0.005 * snap.equity) return finish('penuh');

      const done = await this.market(e.symbol, e.side, text, 'open');
      e.orders += 1;
      if (done.filled > 0) {
        e.errors = 0;
        if (e.hungSince && !done.late) {
          e.startedAt += this.now() - e.hungSince;
          e.hungSince = null;
        }
        snap = await this.look();
        await this.noticeExits(snap);
        if (e.done || !snap.pos) return finish('posisi ditutup di server saat membuka');
        this.remember(snap);
        const stop = this.stopPrice(snap, book, e.full);
        await this.cover('stop', snap, stop, { tolerance: LOOSE });
        if (snap.pos.marked && Math.abs(e.price / snap.pos.mark - 1) > RULES.maxQuoteGap && !e.checked) {
          this.log(`harga Yahoo ${e.price} jauh dari server ${snap.pos.mark}: pembukaan dibatalkan`);
          rec.entry = null;
          rec.decided = (rec.tries += 1) >= 3;
          rec.retryAt = this.now() + 15 * MIN;
          return this.closeAll('harga tidak cocok');
        }
        e.checked ||= snap.pos.marked;
        if (snap.pos.marked && (snap.pos.mark - stop) * Math.sign(snap.pos.qty) <= 0) {
          rec.stopped = true;
          e.done = true;
          return this.closeAll('batas rugi terlewati saat membuka');
        }
      }
      if (done.late || done.reason === 'venue_restart') {
        // Not a refusal: the venue is busy with itself, and that time does not count.
        e.hungSince ??= burst;
        e.nextAt = this.now() + 15 * SEC;
        this.save();
        return undefined;
      }
      if (done.filled < num(text) * 0.999) {
        if (done.refused?.reason === 'insufficient_margin' || /margin|buying_power/.test(done.reason ?? '')) return finish(`margin (${done.reason})`);
        if (done.reason !== 'volume_cap') {
          e.errors += 1;
          this.log(`order pembuka: ${done.refused?.message ?? done.reason}`);
          if (e.errors >= 5) return finish('terlalu banyak penolakan');
        }
        // The venue counts a minute back from each order: wait until this burst has left the count.
        e.nextAt = (done.reason === 'volume_cap' ? burst + 62 * SEC : this.now() + 15 * SEC);
        this.save();
        return undefined;
      }
    }
  }

  // ---------------------------------------------------------------- the loop

  async start() {
    await this.loadGrid();
    const recent = await this.venue.recentOrders();
    const tag = new RegExp(`^mf1\\.${this.commit8}\\.(\\d+)$`);
    for (const o of recent) this.st.n = Math.max(this.st.n, num(tag.exec(o.client_order_id)?.[1]));
    for (const o of recent) {
      if (o.asset_class === 'fx' && o.type === 'market' && !isBind(o) && !FINAL.has(o.status) && !this.st.late.includes(o.id)) this.st.late.push(o.id);
    }
    // With the state file lost, today's orders still tell whether today's one position was taken.
    const today = raceDay(this.now());
    if (today && !this.st.days[today]) {
      const mine = recent.filter((o) => o.asset_class === 'fx' && num(o.filled_qty) > 0 && num(o.qty) !== PROBE_QTY && raceDay(Date.parse(o.updated_at)) === today);
      if (mine.some((o) => o.position_effect !== 'close')) this.day(today).decided = true;
      if (mine.some((o) => o.type === 'stop')) this.day(today).stopped = true;
    }
    if (!this.st.probe && this.waitMinutes > 0 && this.st.probeAt === undefined) {
      this.st.probeAt = this.now() + this.waitMinutes * MIN;
      this.log(`menunggu ${this.waitMinutes} menit sebelum uji kecil, supaya tidak meminta harga bersamaan dengan bot lain`);
    }
    this.save();
  }

  async status(snap, book) {
    if (this.now() - this.lastStatus < 5 * MIN) return;
    this.lastStatus = this.now();
    const p = snap.pos;
    const lv = this.st.levels;
    const where = p ? `${p.qty > 0 ? 'LONG' : 'SHORT'} ${Math.abs(p.qty)} ${p.symbol} @ ${p.cost.toFixed(5)}, pasar ${p.mark}` : 'tanpa posisi';
    const lines = p && lv ? `, stop ${lv.stop.toFixed(5)}, target ${lv.take.toFixed(5)}` : '';
    const score = book ? `, hari ini ${pct(snap.equity / book.open - 1)}, skor ${this.scoreNow(book, snap.equity).toFixed(2)}, terisi ${book.fills}` : '';
    this.log(`STATUS equity ${snap.equity.toFixed(2)}${score} | ${where}${lines}${this.st.halt ? ` | berhenti: ${this.st.halt.why}` : ''}`);
  }

  /** One pass. Answers how long to wait before the next. */
  async cycle() {
    await this.settlePending();
    if (this.st.late.length > 0) await this.settleLate();
    const now = this.now();
    const day = raceDay(now);
    const snap = await this.look();
    if (!marketOpen(now) || !day) {
      await this.status(snap, null);
      return 60 * SEC * this.pace;
    }
    if (this.st.closing) {
      await this.closeAll(this.st.closing.why);
      return 5 * SEC;
    }
    const entry = this.st.days[day]?.entry;
    const unknown = snap.pos !== null && this.st.holding === null && !(entry && !entry.done);
    if (unknown && Math.abs(snap.pos.qty) * unitUsd(snap.pos.symbol, snap.pos.mark) < STRAY * snap.equity) {
      await this.closeAll('sisa order yang terlambat terisi');
      return SEC;
    }
    if (!this.st.probe && !this.st.halt) {
      if (unknown) {
        // A position with no memory of it: keep it safe with stops only.
        this.st.probe = { both: false, overClose: false, leftover: 'unknown', feeRate: 0, notes: ['dilewati'] };
        this.save();
      } else {
        await this.probe();
        return (this.st.probe ? 1 : 20) * SEC;
      }
    }
    for (const p of snap.extra) {
      this.log(`posisi tak terduga ${p.qty} ${p.symbol}: ditutup`);
      await this.cancelAll(snap.orders.filter((o) => o.symbol === p.symbol));
      await this.market(p.symbol, p.qty > 0 ? 'sell' : 'buy', String(Math.abs(p.qty)), 'close');
    }
    if (snap.extra.length > 0) return SEC;
    await this.noticeExits(snap);
    if (this.st.closing) return SEC;

    const book = await this.book(day);
    const rec = this.day(day);
    await this.status(snap, book);
    return snap.pos ? this.holding(snap, book, rec, day) : this.flat(snap, book, rec, day);
  }

  async holding(snap, book, rec, day) {
    if (this.st.halt) {
      await this.closeAll(this.st.halt.why);
      return 5 * SEC;
    }
    if (day === LAST_DAY && this.now() >= RULES.finalClose) {
      await this.closeAll('hari terakhir, waktunya membandingkan skor', { halt: true });
      return 5 * SEC;
    }
    const strays = snap.orders.filter((o) => !this.st.late.includes(o.id) && (o.symbol !== snap.pos.symbol || o.side === (snap.pos.qty > 0 ? 'buy' : 'sell')));
    if (strays.length > 0) await this.cancelAll(strays);
    if (rec.entry && !rec.entry.done) {
      await this.build(snap, rec, day);
      return Math.min(10 * SEC, Math.max(SEC, (rec.entry?.nextAt ?? 0) - this.now()));
    }
    if (!this.st.levels || (!rec.decided && decisionDue(this.now())) || (rec.decided && rec.entry?.done && this.st.levels.day !== day)) {
      rec.decided = true;
      await this.hang(snap, await this.book(day, { force: true }), day);
      return 5 * SEC;
    }
    // What was seen, not what is there now: a stop that fills this instant must still look like a change next time.
    this.remember(snap);
    await this.guard(snap);
    return 15 * SEC * this.pace;
  }

  async flat(snap, book, rec, day) {
    if (snap.orders.length > 0) await this.cancelAll(snap.orders);
    if (rec.entry && !rec.entry.done) {
      if (!this.openingOver(rec.entry)) {
        await this.build(snap, rec, day);
        return Math.min(10 * SEC, Math.max(SEC, (rec.entry?.nextAt ?? 0) - this.now()));
      }
      rec.entry.done = true;
    }
    this.st.levels = null;
    const idle = 30 * SEC * this.pace;
    if (this.st.halt) return idle;
    const t = dayTarget(book);
    if (t.r === null) {
      this.stopTrading(t.why);
      return idle;
    }
    if (snap.equity / book.open - 1 >= t.r - REACHED) {
      if (t.spread) rec.over ??= 'target hari ini tercapai';
      else this.stopTrading(`target tercapai (${t.why})`);
      this.save();
    }
    if (this.st.halt || rec.over || rec.stopped || rec.decided || !decisionDue(this.now())) return idle;
    if (this.st.late.length > 0) return 10 * SEC;
    // Counted from the moment it could have decided, at 03:00 or on waking: a sibling asks for its prices first.
    rec.dueAt ??= this.now();
    const hold = rec.dueAt + this.waitMinutes * MIN - this.now();
    if (hold > 0) {
      this.save();
      return Math.min(idle, Math.max(SEC, hold));
    }
    await this.decide(snap, day);
    return SEC;
  }

  /** Runs until the race is over or `stop()` says so. */
  async run(stop = () => false) {
    let ready = false;
    while (this.now() < Date.parse(RACE.to)) {
      if (stop()) return 'dihentikan';
      let wait = 10 * SEC;
      try {
        if (!ready) {
          await this.start();
          ready = true;
        }
        wait = await this.cycle();
      } catch (err) {
        if (err.stopNow) return 'dihentikan';
        // A refused key may be a passing fault at the venue: the bot was let in once, so it waits and asks again.
        if (err instanceof Refused && (err.status === 401 || err.status === 403)) wait = MIN;
        this.log(`putaran gagal, dicoba lagi: ${err.message}`);
      }
      try {
        await this.sleep(Math.max(500, wait));
      } catch (err) {
        if (err.stopNow) return 'dihentikan';
        throw err;
      }
    }
    return 'lomba selesai';
  }
}
