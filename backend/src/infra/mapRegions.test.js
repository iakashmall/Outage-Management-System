import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalogue, crewRegion, aorBbox, crewRegionId } from './mapRegions.js';

// Two substations ~50 km apart, each with one short feeder, and two divisions around them.
const network = {
  bounds: { minLon: 77.9, minLat: 29.9, maxLon: 78.3, maxLat: 30.4 },
  substations: [
    { id: 'S1', name: '33/11 kV NORTH S/s', code: 'N', lat: 30.35, lon: 78.0 },
    { id: 'S2', name: '33/11 kV SOUTH S/s', code: 'S', lat: 29.95, lon: 78.15 },
  ],
  feederLines: [
    { ss: '33/11 kV NORTH S/s', path: [[30.35, 78.0], [30.36, 78.02]] },
    { ss: '33/11 kV SOUTH S/s', path: [[29.95, 78.15], [29.96, 78.17]] },
  ],
};
const config = {
  defaultCrewRegion: 'south',
  regions: [
    { id: 'north', name: 'North division', lat: 30.35, lon: 78.0, radiusKm: 12, forCrews: true },
    { id: 'south', name: 'South division', lat: 29.95, lon: 78.15, radiusKm: 12, forCrews: true },
  ],
};
const catalogue = buildCatalogue({ network, config });

test('no AoR: the usual choice', () => {
  const { region, reason } = crewRegion(catalogue, config, { crewId: 'C1', lat: 30.35, lon: 78.0 });
  assert.equal(region.id, 'north');
  assert.equal(reason, 'position');
});

test('own substation already inside the chosen area: unchanged', () => {
  const { region } = crewRegion(catalogue, config, { crewId: 'C1', aor: ['33/11 kV SOUTH S/s'] });
  assert.equal(region.id, 'south');
});

test('own substation elsewhere: the area is widened to cover it, never narrowed', () => {
  const { region, reason } = crewRegion(catalogue, config, { crewId: 'C1', lat: 30.35, lon: 78.0, aor: [' 33/11 kv south s/s '] });
  assert.equal(region.id, crewRegionId('C1'));
  assert.equal(reason, 'position+aor');
  const north = catalogue.find((r) => r.id === 'north');
  const own = aorBbox(catalogue, ['33/11 kV SOUTH S/s']);
  assert.ok(region.bbox[0] <= Math.min(north.bbox[0], own[0]) + 1e-4 && region.bbox[3] >= Math.max(north.bbox[3], own[3]) - 1e-4);
  assert.equal(region.forCrews, true);
});

test('unknown substations, a pinned crew, or useCrewAor:false keep the usual choice', () => {
  assert.equal(crewRegion(catalogue, config, { crewId: 'C1', aor: ['NOWHERE'] }).region.id, 'south');
  assert.equal(crewRegion(catalogue, { ...config, crewOverrides: { C1: 'north' } }, { crewId: 'C1', aor: ['33/11 kV SOUTH S/s'] }).region.id, 'north');
  assert.equal(crewRegion(catalogue, { ...config, useCrewAor: false }, { crewId: 'C1', lat: 30.35, lon: 78.0, aor: ['33/11 kV SOUTH S/s'] }).region.id, 'north');
});

test('a widened area too big to export falls back to the usual choice', () => {
  const far = buildCatalogue({ network: { ...network, substations: [...network.substations, { id: 'S3', name: 'FAR', code: 'F', lat: 15.0, lon: 92.0 }] }, config });
  assert.equal(crewRegion(far, config, { crewId: 'C1', lat: 30.35, lon: 78.0, aor: ['FAR'] }).region.id, 'north');
});
