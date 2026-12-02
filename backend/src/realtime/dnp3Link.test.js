// Live DNP3 link over a real TCP socket against the built-in test RTU:
// config checks, trip/reclose mapping, change-only events, reconnect.
// No database: ingest is replaced by a collector.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDnp3Links, stopDnp3Links, dnp3Status, dnp3TestTrigger, parseDnp3Config, pointToEvent } from './dnp3Link.js';

const PORT = 20177;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(50); }
  return false;
}

after(() => stopDnp3Links());

test('config: bad entries are reported, good ones kept', () => {
  const { outstations, errors } = parseDnp3Config({ outstations: [
    { name: 'ok', host: '10.0.0.1', points: { 3: { tag: 'A.B.CB1' } } },
    { name: 'nohost', points: { 0: { tag: 'X' } } },
    { name: 'nopoints', host: '10.0.0.2', points: { 999: { tag: 'X' } } },
  ] });
  assert.equal(outstations.length, 1);
  assert.equal(outstations[0].port, 20000);
  assert.equal(outstations[0].points[3].trippedWhen, 'on');
  assert.ok(errors.some((e) => e.startsWith('nohost')));
  assert.ok(errors.some((e) => e.startsWith('nopoints')));
});

test('point mapping: trippedWhen, unmapped, unchanged', () => {
  const link = { name: 'L', feeder: 'F', substation: 'S', points: { 0: { tag: 'T0', description: 'd', trippedWhen: 'on', cim_mrid: 'SW:1' }, 1: { tag: 'T1', description: 'd', trippedWhen: 'off', lat: 28.5, lon: 77.3 } } };
  const last = new Map();
  const a = pointToEvent(link, { index: 0, online: true, state: true }, last);
  assert.deepEqual([a.tag, a.event, a.cim_mrid, a.feeder, a.substation], ['T0', 'trip', 'SW:1', 'F', 'S']);
  assert.equal(pointToEvent(link, { index: 0, online: true, state: true }, last), null, 'same state again: no event');
  assert.equal(pointToEvent(link, { index: 0, online: true, state: false }, last).event, 'reclose');
  const b = pointToEvent(link, { index: 1, online: true, state: false }, last);
  assert.deepEqual([b.event, b.lat, b.lon], ['trip', 28.5, 77.3], 'trippedWhen off: input 0 = tripped');
  assert.equal(pointToEvent(link, { index: 9, online: true, state: true }, last), null, 'unmapped point');
  assert.equal(pointToEvent(link, { index: 0, online: false, state: true }, last), null, 'offline point');
});

test('trip and reclose arrive over DNP3/TCP from the test RTU', async () => {
  const got = [];
  await startDnp3Links({
    testPort: PORT, log: () => {},
    config: { outstations: [{ name: 'Test RTU', host: '127.0.0.1', port: PORT, pollMs: 500,
      points: { 0: { tag: 'ARYANAGAR.ANA.RMU001.STATUS', cim_mrid: 'SW:07H1511RMUT001', feeder: 'UPCL-AN-A' } } }] },
    ingest: async (body) => { got.push(body); },
  });
  assert.ok(await until(() => dnp3Status().connected === 1), 'link connects');
  assert.equal(dnp3Status().testRtu, true);

  assert.equal(dnp3TestTrigger(0, 'trip'), true);
  assert.ok(await until(() => got.length === 1), 'trip received');
  assert.deepEqual([got[0].tag, got[0].event, got[0].cim_mrid], ['ARYANAGAR.ANA.RMU001.STATUS', 'trip', 'SW:07H1511RMUT001']);

  dnp3TestTrigger(0, 'trip');           // same state again: ignored
  await wait(1200);
  assert.equal(got.length, 1);

  dnp3TestTrigger(0, 'reclose');
  assert.ok(await until(() => got.length === 2), 'reclose received');
  assert.equal(got[1].event, 'reclose');

  dnp3TestTrigger(7, 'trip');           // not in the point list: ignored
  await wait(1200);
  assert.equal(got.length, 2);
  const s = dnp3Status().links[0];
  assert.ok(s.lastPollAt && s.lastRxAt && s.lastEvent.event === 'reclose');
});

test('an unreachable RTU is shown as down and retried', async () => {
  stopDnp3Links();
  await startDnp3Links({ testPort: '', log: () => {}, ingest: async () => {},
    config: { outstations: [{ name: 'Down RTU', host: '127.0.0.1', port: PORT + 1, points: { 0: { tag: 'X.Y.Z' } } }] } });
  assert.ok(await until(() => dnp3Status().links[0].reconnects >= 1 && dnp3Status().links[0].error));
  assert.equal(dnp3Status().connected, 0);
});
