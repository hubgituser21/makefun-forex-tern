// A small client for predicted.gg's HTTP API: retries, Retry-After, idempotent orders.
// fetch, sleep and now are injected so the same code runs against the mock venue on a virtual clock.

import { hide, scrub } from './log.mjs';

export const VENUE_URL = 'https://api.predicted.gg';

/** The venue answered, and the answer is no. `reason` is details.reason (volume_cap, size_cap, ...) or the code. */
export class Refused extends Error {
  constructor(status, body, path) {
    const code = body?.code ?? `http_${status}`;
    const reason = body?.details?.reason ?? code;
    super(scrub(`${status} ${reason} on ${path}: ${String(body?.message ?? '').slice(0, 300)}`));
    this.name = 'Refused';
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.details = body?.details ?? {};
  }
}

/** No answer after every retry. For an order this means it may or may not stand. */
export class NoAnswer extends Error {
  constructor(message) {
    super(scrub(message));
    this.name = 'NoAnswer';
  }
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
export const FINAL = new Set(['filled', 'cancelled', 'rejected', 'expired']);

export class Venue {
  constructor({ key, baseUrl = VENUE_URL, fetch = globalThis.fetch, sleep, now = Date.now, log = () => {}, timeoutMs = 15_000 }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.key = key;
    this.fetch = fetch;
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = now;
    this.log = log;
    this.timeoutMs = timeoutMs;
    hide(key);
  }

  /** Waits out the venue's last Retry-After. It holds for every call, not only for the one that was turned away. */
  async quiet() {
    for (let left = (this.quietUntil ?? 0) - this.now(); left > 0; left = this.quietUntil - this.now()) await this.sleep(left);
  }

  /** One call with retries. `patienceMs` bounds how long it keeps trying. */
  async call(method, path, body, { patienceMs = 20_000 } = {}) {
    await this.quiet();
    const started = this.now();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let wait = 500;
    let last = 'no attempt';
    for (let attempt = 1; ; attempt++) {
      let pause = wait;
      try {
        const res = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          body: payload,
          headers: {
            accept: 'application/json',
            ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
            authorization: `Bearer ${this.key}`,
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text();
        let doc = null;
        try {
          doc = text === '' ? null : JSON.parse(text);
        } catch {
          doc = null;
        }
        if (res.ok && doc !== null) return doc;
        if (!res.ok && !RETRY_STATUS.has(res.status)) throw new Refused(res.status, doc, path.split('?')[0]);
        last = `HTTP ${res.status} ${doc?.code ?? ''}`.trim();
        const retryAfter = Number(res.headers.get('retry-after'));
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
          pause = Math.min(retryAfter, 600) * 1000;
          this.quietUntil = Math.max(this.quietUntil ?? 0, this.now() + pause);
        }
      } catch (err) {
        if (err instanceof Refused) throw err;
        last = err?.name === 'TimeoutError' ? 'timeout' : `network: ${err?.cause?.code ?? err?.message ?? err}`;
      }
      if (this.now() - started + pause > patienceMs) throw new NoAnswer(`${method} ${path.split('?')[0]} gave no answer (${last}, ${attempt} attempts)`);
      await this.sleep(pause);
      await this.quiet();
      wait = Math.min(wait * 2, 8000);
    }
  }

  get(path, opts) {
    return this.call('GET', path, undefined, opts);
  }

  account() {
    return this.get('/v1/account');
  }

  async positions() {
    return (await this.get('/v1/positions')).items ?? [];
  }

  async openOrders() {
    return (await this.get('/v1/orders?status=open&limit=500')).items ?? [];
  }

  async recentOrders(limit = 500) {
    return (await this.get(`/v1/orders?limit=${limit}`)).items ?? [];
  }

  async orderByClientId(clientOrderId) {
    const page = await this.get(`/v1/orders?client_order_id=${encodeURIComponent(clientOrderId)}`);
    return page.items?.[0] ?? null;
  }

  order(id) {
    return this.get(`/v1/orders/${encodeURIComponent(id)}`);
  }

  async instruments(assetClass) {
    const out = [];
    let cursor = null;
    do {
      const page = await this.get(`/v1/instruments?asset_class=${assetClass}&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      out.push(...(page.items ?? []));
      cursor = page.has_more ? page.next_cursor : null;
    } while (cursor);
    return out;
  }

  window(handle, from, to, assetClass = 'fx') {
    return this.get(`/v1/agents/${encodeURIComponent(handle)}/window?from=${from}&to=${to}&class=${assetClass}`);
  }

  /** Sends an order. A repeat after a lost answer carries the same id and body, so it can never stand twice. */
  async send(body) {
    const accepted = await this.call('POST', '/v1/orders', body, { patienceMs: 60_000 });
    if (!accepted?.order) throw new NoAnswer('POST /v1/orders answered without an order');
    return accepted;
  }

  /** Waits until an order is final, or `ms` have gone. Returns the order as last seen. */
  async settle(order, ms = 12_000) {
    const until = this.now() + ms;
    let seen = order;
    while (!FINAL.has(seen.status) && this.now() < until) {
      await this.sleep(400);
      seen = await this.order(order.id);
    }
    return seen;
  }

  /** Cancels an order and waits until it is final, or `ms` have gone. Already final (409) or gone (404) is success. */
  async cancel(order, ms) {
    try {
      await this.call('DELETE', `/v1/orders/${encodeURIComponent(order.id)}`);
    } catch (err) {
      if (!(err instanceof Refused) || (err.status !== 409 && err.status !== 404)) throw err;
      if (err.status === 404) return { ...order, status: 'cancelled' };
    }
    return this.settle(order, ms);
  }
}
