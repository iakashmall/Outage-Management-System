// RetryQueue: nothing is lost while the store fails, per-key order holds,
// permanent errors are dropped, and the memory bound refuses new items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RetryQueue } from './retryQueue.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(10); }
  return fn();
}

test('a store that fails for a while loses nothing and keeps each key in order', async () => {
  let down = true;
  const stored = [];
  const q = new RetryQueue({ minDelayMs: 20, maxDelayMs: 40, concurrency: 8, key: (x) => x.tag,
    store: async (x) => { if (down) throw new Error('database down'); await wait(Math.random() * 5); stored.push(x); } });
  for (let i = 0; i < 200; i++) q.push({ tag: `T${i % 10}`, n: i });
  await until(() => q.stats.retries > 0);
  assert.equal(stored.length, 0);
  assert.equal(q.pending, 200, 'all kept while the store is down');
  down = false;
  assert.ok(await until(() => stored.length === 200), `all stored: ${stored.length}`);
  assert.equal(new Set(stored.map((x) => x.n)).size, 200, 'each exactly once');
  for (let t = 0; t < 10; t++) {
    const seq = stored.filter((x) => x.tag === `T${t}`).map((x) => x.n);
    assert.deepEqual(seq, [...seq].sort((a, b) => a - b), `T${t} in order`);
  }
  assert.equal(q.status().pending, 0);
  q.stop();
});

test('a permanent error is dropped, not retried forever', async () => {
  class Rejected extends Error {}
  const stored = [];
  const q = new RetryQueue({ minDelayMs: 10, isPermanent: (e) => e instanceof Rejected,
    store: async (x) => { if (x === 'bad') throw new Rejected('tag is required'); stored.push(x); } });
  ['a', 'bad', 'b'].forEach((x) => q.push(x));
  assert.ok(await until(() => stored.length === 2));
  assert.deepEqual([q.stats.rejected, q.stats.retries, q.pending], [1, 0, 0]);
  q.stop();
});

test('past maxPending new items are refused and counted', async () => {
  const q = new RetryQueue({ maxPending: 3, minDelayMs: 1000, store: async () => { throw new Error('down'); } });
  const accepted = [1, 2, 3, 4, 5].map((x) => q.push(x));
  assert.deepEqual(accepted, [true, true, true, false, false]);
  assert.equal(q.stats.refused, 2);
  q.stop();
});
