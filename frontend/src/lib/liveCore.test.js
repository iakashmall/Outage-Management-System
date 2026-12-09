// node --test src/lib/liveCore.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { isLive, isFullRow, applyUpdates, makeThrottle } from './liveCore.js';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const h = (n) => new Date(NOW - n * 3600e3).toISOString();

test('isLive: unfinished is live however old; finished only inside 24 h', () => {
  assert.equal(isLive({ status: 'open', opened_at: h(24 * 30) }, NOW), true);
  assert.equal(isLive({ status: 'resolved', opened_at: h(100), resolved_at: h(2) }, NOW), true);
  assert.equal(isLive({ status: 'resolved', opened_at: h(100), resolved_at: h(30) }, NOW), false);
  assert.equal(isLive({ status: 'cancelled', opened_at: h(1) }, NOW), true);
  assert.equal(isLive({ status: 'closed', opened_at: h(50) }, NOW), false);
});

test('isFullRow: needs id, status and opened_at', () => {
  assert.equal(isFullRow({ id: 'A', status: 'open', opened_at: h(1) }), true);
  assert.equal(isFullRow({ id: 'A' }), false);
  assert.equal(isFullRow(null), false);
});

test('applyUpdates: insert, merge, keep newest first', () => {
  const list = [{ id: 'B', status: 'open', opened_at: h(2), customers: 5 }];
  const out = applyUpdates(list, new Map([
    ['A', { id: 'A', status: 'open', opened_at: h(1) }],
    ['B', { id: 'B', status: 'dispatched', opened_at: h(2) }],
  ]), NOW);
  assert.deepEqual(out.map((i) => i.id), ['A', 'B']);
  assert.equal(out[1].status, 'dispatched');
  assert.equal(out[1].customers, 5, 'fields the event did not carry are kept');
});

test('applyUpdates: a row that leaves the live view is removed', () => {
  const list = [{ id: 'C', status: 'open', opened_at: h(40) }];
  const out = applyUpdates(list, new Map([['C', { id: 'C', status: 'closed', opened_at: h(40), resolved_at: h(30) }]]), NOW);
  assert.equal(out.length, 0);
});

test('applyUpdates: the input list is not mutated', () => {
  const list = [{ id: 'D', status: 'open', opened_at: h(1) }];
  applyUpdates(list, new Map([['D', { id: 'D', status: 'dispatched', opened_at: h(1) }]]), NOW);
  assert.equal(list[0].status, 'open');
});

// A fake clock for the throttle.
function fakeClock() {
  let t = 0; const q = [];
  return {
    now: () => t,
    schedule: (fn, ms) => { const e = { at: t + ms, fn }; q.push(e); return e; },
    cancel: (e) => { const i = q.indexOf(e); if (i >= 0) q.splice(i, 1); },
    advance(ms) { t += ms; for (const e of q.filter((x) => x.at <= t)) { q.splice(q.indexOf(e), 1); e.fn(); } },
  };
}

test('makeThrottle: first call runs at once; a burst folds into one trailing run', () => {
  const c = fakeClock(); let runs = 0;
  const th = makeThrottle(() => runs++, 2000, c);
  th(); assert.equal(runs, 1);
  for (let i = 0; i < 500; i++) th();       // a storm inside the window
  assert.equal(runs, 1);
  c.advance(1999); assert.equal(runs, 1);
  c.advance(1); assert.equal(runs, 2, 'the trailing run catches the last change');
  c.advance(10000); assert.equal(runs, 2, 'no runs without events');
});

test('makeThrottle: 1,000 events/s for 10 s -> about 6 runs, not 10,000', () => {
  const c = fakeClock(); let runs = 0;
  const th = makeThrottle(() => runs++, 2000, c);
  for (let ms = 0; ms < 10000; ms++) { th(); c.advance(1); }
  c.advance(2000);
  assert.ok(runs >= 5 && runs <= 7, `runs=${runs}`);
});

test('makeThrottle: an event after a quiet spell runs at once', () => {
  const c = fakeClock(); let runs = 0;
  const th = makeThrottle(() => runs++, 2000, c);
  th(); c.advance(5000); th();
  assert.equal(runs, 2);
});
