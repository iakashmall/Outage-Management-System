// node --test (frontend `npm test`): the web app's error reporter, without a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReporter, shouldReport, ignorable, installGlobalHandlers, MAX_BATCH, MAX_PER_SESSION, FLUSH_MS } from './errorReport.js';

// A reporter with a fake clock, timer and sender.
function setup({ fail = null } = {}) {
  const sent = [];
  const timers = [];
  const logs = [];
  const r = createReporter({
    now: () => Date.UTC(2026, 11, 18, 10, 0, 0),
    schedule: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    log: (...a) => logs.push(a),
    send: async (batch, opts) => {
      if (fail) throw fail;
      sent.push({ batch, opts });
    },
  });
  const runTimers = async () => { while (timers.length) { timers.shift().fn(); await new Promise((res) => setTimeout(res, 0)); } };
  return { r, sent, timers, logs, runTimers };
}

test('a crash is sent with the screen, the error type, the stack and the component stack', async () => {
  const { r, sent, timers, runTimers } = setup();
  r.setScreen('incidents');
  let npe; try { undefined.status; } catch (e) { npe = e; } // eslint-disable-line no-unused-expressions
  r.report('render', npe, '\n    at IncidentPanel\n    at ScreenBoundary');
  assert.equal(timers[0].ms, FLUSH_MS);
  await runTimers();
  assert.equal(sent.length, 1);
  const [e] = sent[0].batch;
  assert.equal(e.where, 'incidents:render');
  assert.equal(e.message, "TypeError: Cannot read properties of undefined (reading 'status')");
  assert.match(e.stack, /errorReport\.test\.js/);
  assert.match(e.stack, /--- component stack ---\n {4}at IncidentPanel/);
  assert.equal(e.platform, 'web');
  assert.equal(e.count, 1);
  assert.equal(e.at, '2026-12-18T10:00:00.000Z');
  assert.ok(e.stack.length <= 1500);
});

test('repeats count up instead of filling the queue', async () => {
  const { r, sent, runTimers } = setup();
  for (let i = 0; i < 5; i += 1) r.report('map.trail', new Error('trail failed (HTTP 400)'));
  r.report('map.regions', new Error('other'));
  await runTimers();
  assert.deepEqual(sent[0].batch.map((e) => [e.where, e.count]), [['-:map.trail', 5], ['-:map.regions', 1]]);
});

test('quiet() resolves to undefined, logs to the console, and skips what the server already knows', async () => {
  const { r, sent, logs, runTimers } = setup();
  const http = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
  assert.equal(r.quiet('a')(http(500)), undefined);
  r.quiet('b')(http(401));
  r.quiet('c')(new TypeError('Failed to fetch'));
  r.quiet('d')(http(403));
  r.quiet('e')(new TypeError("Cannot read properties of null (reading 'rows')"));
  assert.equal(logs.length, 5, 'every failure shows in the console');
  await runTimers();
  assert.deepEqual(sent[0].batch.map((x) => [x.where, x.message]), [
    ['-:d', 'HTTP 403 (HTTP 403)'],
    ['-:e', "TypeError: Cannot read properties of null (reading 'rows')"],
  ]);
});

test('shouldReport and ignorable', () => {
  assert.equal(shouldReport(null), false);
  assert.equal(shouldReport(Object.assign(new Error('x'), { name: 'AbortError' })), false);
  assert.equal(shouldReport(new TypeError('NetworkError when attempting to fetch resource.')), false);
  assert.equal(shouldReport(Object.assign(new Error('bad request'), { status: 400 })), true);
  assert.equal(shouldReport(new RangeError('Invalid time value')), true);
  assert.equal(ignorable('ResizeObserver loop completed with undelivered notifications.'), true);
  assert.equal(ignorable('Script error.'), true);
  assert.equal(ignorable('boom', 'chrome-extension://abc/content.js'), true);
  assert.equal(ignorable('boom', 'https://oms/assets/index.js'), false);
});

test('batches of at most 20; a failed send is kept, a refused one dropped', async () => {
  const { r, sent, runTimers } = setup();
  for (let i = 0; i < 25; i += 1) r.report('x', new Error(`e${i}`));
  await runTimers();
  assert.deepEqual(sent.map((s) => s.batch.length), [MAX_BATCH, 5]);

  const offline = setup({ fail: new TypeError('Failed to fetch') });
  offline.r.report('x', new Error('kept'));
  await offline.r.flush();
  assert.equal(offline.r.pending().length, 1);

  const refused = setup({ fail: Object.assign(new Error('400'), { status: 400 }) });
  refused.r.report('x', new Error('dropped'));
  await refused.r.flush();
  assert.equal(refused.r.pending().length, 0);
});

test('a page that keeps throwing stops reporting after the session limit', () => {
  const { r, logs } = setup();
  for (let i = 0; i < MAX_PER_SESSION + 30; i += 1) r.report('loop', new Error(`distinct ${i}`));
  assert.ok(r.pending().length <= 50);
  assert.equal(logs.filter((l) => /session limit/.test(l[0])).length, 1);
});

test('nothing is sent before a sender exists; non-Error values are described', async () => {
  const r = createReporter({ schedule: () => 0, log: () => {} });
  r.report('x', 'a string');
  r.report('y', { message: 'an object' });
  r.report('z', undefined);
  assert.deepEqual(r.pending().map((e) => e.message), ['a string', 'an object', 'undefined']);
  const got = [];
  r.setSender(async (b) => { got.push(...b); });
  await r.flush();
  assert.equal(got.length, 3);
});

test('global handlers report uncaught errors and unhandled rejections, flush on pagehide', async () => {
  const listeners = {};
  const target = { addEventListener: (type, fn) => { listeners[type] = fn; } };
  const { r, sent } = setup();
  installGlobalHandlers(target, r);
  listeners.error({ message: 'x is not defined', filename: 'https://oms/assets/index.js', lineno: 3, colno: 9, error: new ReferenceError('x is not defined') });
  listeners.error({ message: 'ResizeObserver loop limit exceeded' });
  listeners.unhandledrejection({ reason: Object.assign(new Error('HTTP 502'), { status: 502 }) });
  listeners.unhandledrejection({ reason: new Error('save failed: bad state') });
  listeners.error({ message: 'boom', filename: 'https://oms/a.js', lineno: 1, colno: 2, error: null });
  listeners.pagehide();
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(sent[0].opts.keepalive, true);
  assert.deepEqual(sent[0].batch.map((e) => [e.where, e.message]), [
    ['-:uncaught', 'ReferenceError: x is not defined'],
    ['-:unhandled-promise', 'save failed: bad state'],
    ['-:uncaught', 'boom (https://oms/a.js:1:2)'],
  ]);
});
