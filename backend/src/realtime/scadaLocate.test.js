// Where a SCADA event is placed when it carries lat/lon: a named feeder or
// substation (from a SCADA tag list) wins over the nearest transformer, which
// can belong to the substation next door (Laltaro Pul vs Laljiwala).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locateFromEvent } from './scada.js';

const LALTARO_PUL = { lat: 29.944346, lon: 78.160506 };   // nearest transformer is on Laljiwala's UPCL-LW-B

test('a named feeder and substation win over the nearest transformer', () => {
  const l = locateFromEvent({ ...LALTARO_PUL, feeder: 'UPCL-LP-C', substation: '33/11 kV LALTARO PUL S/s' });
  assert.deepEqual([l.feeder, l.substation, l.dt_id, l.lat, l.lon], ['UPCL-LP-C', '33/11 kV LALTARO PUL S/s', null, LALTARO_PUL.lat, LALTARO_PUL.lon]);
});

test('a substation-level breaker (no feeder) gets no feeder from a neighbour', () => {
  const l = locateFromEvent({ ...LALTARO_PUL, substation: '33/11 kV LALTARO PUL S/s' });
  assert.deepEqual([l.feeder, l.substation], [null, '33/11 kV LALTARO PUL S/s']);
});

test('the nearest transformer is kept when it is on the named feeder', () => {
  const l = locateFromEvent({ ...LALTARO_PUL, feeder: 'UPCL-LW-B' });
  assert.equal(l.feeder, 'UPCL-LW-B');
  assert.ok(l.dt_id, 'transformer kept');
  assert.equal(l.substation, '33/11 kV LALJIWALA S/s');
});

test('an event that names nothing is still placed by the nearest transformer', () => {
  const l = locateFromEvent({ ...LALTARO_PUL });
  assert.deepEqual([l.feeder, l.substation], ['UPCL-LW-B', '33/11 kV LALJIWALA S/s']);
});

test('without lat/lon the tag path still gives the identity', () => {
  const l = locateFromEvent({ tag: 'DEHRA.SE01.T2.MW' });
  assert.deepEqual([l.substation, l.feeder, l.lat], ['DEHRA', 'DEHRA.SE01', null]);
});
