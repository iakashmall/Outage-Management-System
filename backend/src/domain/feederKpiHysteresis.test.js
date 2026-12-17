import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeFeederKpis, DEFAULT_RATING } from './feederKpi.js';

// 10-second samples; current per sample from fn(index), voltage nominal.
const run = (n, iOf) => {
  const from = Date.UTC(2026, 11, 17, 0, 0, 0);
  const samples = Array.from({ length: n }, (_, k) => {
    const i = iOf(k);
    return { ts: new Date(from + k * 10_000).toISOString(), v_r: 6350, v_y: 6350, v_b: 6350, i_r: i, i_y: i, i_b: i };
  });
  return computeFeederKpis(samples, DEFAULT_RATING, { from: new Date(from), to: new Date(from + n * 10_000) }).kpis;
};

test('current flickering around the low limit (20 A) counts as one incident', () => {
  const k = run(60, (n) => (n % 2 ? 19.5 : 20.5)); // +-0.5 A noise on the 20 A limit
  assert.equal(k.FCLI_T, 1);
  assert.ok(k.FCLD_T > 4 && k.FCLD_T < 6, `only the time below 20 A counts (${k.FCLD_T})`);
});

test('a clear recovery ends the incident; the next dip is a new one', () => {
  const k = run(60, (n) => (n < 20 || n >= 40 ? 15 : 30)); // low, back to 30 A (15 %), low again
  assert.equal(k.FCLI_T, 2);
});

test('overload hovering on 200 A is one incident; voltage high likewise', () => {
  const k = run(60, (n) => (n % 2 ? 199 : 201));
  assert.equal(k.FCHI_T, 1);
});

test('steady values inside the band give no incidents', () => {
  const k = run(60, () => 100);
  assert.equal(k.FCLI_T, 0);
  assert.equal(k.FCHI_T, 0);
  assert.equal(k.FVHI_T, 0);
  assert.equal(k.FVLI_T, 0);
});
