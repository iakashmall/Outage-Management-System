import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCrewSessionGuard, SESSION_REPLACED } from './crewSessions.js';

const tok = (crew_id, auth_time, azp = 'oms-mobile') => ({ azp, crew_id, auth_time });

test('the newest sign-in wins; the older phone is refused', () => {
  const g = createCrewSessionGuard();
  assert.equal(g.check(tok('C003', 100)), null); // phone A
  assert.equal(g.check(tok('C003', 100)), null); // phone A again (refreshed token, same auth_time)
  assert.equal(g.check(tok('C003', 200)), null); // phone B signs in
  assert.equal(g.check(tok('C003', 100)).code, SESSION_REPLACED); // phone A now refused
  assert.equal(g.check(tok('C003', 200)), null);
  assert.equal(g.check(tok('C003', 300)), null); // A signs in again: B is the old one now
  assert.equal(g.check(tok('C003', 200)).code, SESSION_REPLACED);
});

test('crews are separate; the dashboard and tokens without crew or auth_time are never refused', () => {
  const g = createCrewSessionGuard();
  g.check(tok('C001', 500));
  assert.equal(g.check(tok('C002', 100)), null);
  assert.equal(g.check(tok('C001', 100, 'oms-web')), null);
  assert.equal(g.check({ azp: 'oms-mobile', crew_id: 'C001' }), null);
  assert.equal(g.check({ azp: 'oms-mobile', auth_time: 1 }), null);
  assert.equal(g.check(null), null);
});

test('switched off: nothing is refused', () => {
  const g = createCrewSessionGuard({ enabled: false });
  g.check(tok('C003', 200));
  assert.equal(g.check(tok('C003', 100)), null);
});
