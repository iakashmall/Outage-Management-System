// Delivery queue for the live SCADA links (OPC UA, DNP3): every item handed to
// push() is delivered to store(item) until it succeeds. A failed store (the
// database is down or overloaded) is retried with a growing delay, never
// dropped, so a breaker that tripped while the database was busy still
// becomes an alarm once it recovers. The links have already recorded the new
// state by then, so without this a failed store would lose the trip for good.
//
//   * Up to `concurrency` stores run at once; items with the same key (a tag)
//     are never in flight together, so one breaker's trip is stored before its
//     reclose.
//   * A permanent error (isPermanent(e), e.g. a rejected event) is logged and
//     dropped: retrying would block the queue forever.
//   * The queue lives in memory: a restart loses what is pending. The links
//     cover that by raising a trip for every breaker found open after a
//     (re)start.
//   * maxPending bounds memory; past it new items are refused and counted.
export class RetryQueue {
  constructor({ store, log = () => {}, name = 'queue', concurrency = 32, maxPending = 200_000,
    minDelayMs = 1000, maxDelayMs = 30_000, key = () => undefined, isPermanent = () => false, onStored = () => {} }) {
    Object.assign(this, { store, log, name, concurrency, maxPending, minDelayMs, maxDelayMs, key, isPermanent, onStored });
    this.items = [];
    this.inflight = 0;
    this.delay = minDelayMs;
    this.running = false;
    this.stopped = false;
    this.stats = { stored: 0, retries: 0, rejected: 0, refused: 0, lastError: null };
  }

  // Waiting plus being stored right now.
  get pending() { return this.items.length + this.inflight; }

  push(item) {
    if (this.stopped) return false;
    if (this.pending >= this.maxPending) {
      if (!this.stats.refused++) this.log(`[${this.name}] queue full (${this.maxPending} pending): new items refused until the database recovers`);
      return false;
    }
    this.items.push(item);
    this.drain();
    return true;
  }

  // Next batch: up to `concurrency` items, at most one per key, taken in order
  // from the front (only the first few hundred are scanned).
  take() {
    const batch = [], keys = new Set(), rest = [];
    const scan = Math.min(this.items.length, this.concurrency * 16);
    for (let i = 0; i < scan; i++) {
      const it = this.items[i];
      const k = this.key(it);
      if (batch.length < this.concurrency && (k === undefined || !keys.has(k))) { batch.push(it); if (k !== undefined) keys.add(k); }
      else rest.push(it);
    }
    this.items = rest.concat(this.items.slice(scan));
    return batch;
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.items.length && !this.stopped) {
        const batch = this.take();
        this.inflight = batch.length;
        const results = await Promise.allSettled(batch.map((it) => this.store(it)));
        this.inflight = 0;
        const retry = [];
        results.forEach((r, i) => {
          if (r.status === 'fulfilled') { this.stats.stored++; this.onStored(batch[i], r.value); return; }
          const e = r.reason;
          if (this.isPermanent(e)) { this.stats.rejected++; this.log(`[${this.name}] rejected, not retried: ${e?.message || e}`); return; }
          retry.push(batch[i]);
          this.stats.lastError = e?.message || String(e);
        });
        if (!retry.length) { this.delay = this.minDelayMs; continue; }
        this.items = retry.concat(this.items);
        this.stats.retries += retry.length;
        this.log(`[${this.name}] ${retry.length} not stored (${this.stats.lastError}); ${this.items.length} pending, retry in ${Math.round(this.delay / 1000)} s`);
        await new Promise((res) => { this.wake = res; this.timer = setTimeout(res, this.delay); });
        this.timer = this.wake = null;
        this.delay = Math.min(this.delay * 2, this.maxDelayMs);
      }
    } finally {
      this.running = false;
    }
  }

  status() { return { pending: this.pending, ...this.stats }; }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.wake) this.wake();
  }
}
