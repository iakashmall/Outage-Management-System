import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ticksToMs, msToTicks, scaleVoltage, prefixFromStatusTag, parseHistorianConfig, planReads, toSamples, pointColumn, readSince,
} from './historianImport.js';

const NOM = 6350.85;
const env = { HISTORIAN_DATABASE_URL: 'postgres://reader@h/ActionNet' };

test('ticks <-> ms (from the Action.NET backup: 639323910000000000 = 2026-12-09T05:30:00Z)', () => {
  assert.equal(new Date(ticksToMs('639323910000000000')).toISOString(), '2026-12-09T05:30:00.000Z');
  const ms = Date.parse('2026-12-09T05:35:00Z');
  assert.equal(ticksToMs(msToTicks(ms)), ms);
});

test('auto voltage scaling picks x1, x10 or x1000 into the 11 kV band', () => {
  assert.deepEqual(scaleVoltage(6.31, 'auto', NOM), { v: 6310, factor: 1000 });
  assert.equal(scaleVoltage(634.3, 'auto', NOM).factor, 10);
  assert.equal(scaleVoltage(6320, 'auto', NOM).factor, 1);
  assert.deepEqual(scaleVoltage(0, 'auto', NOM), { v: 0, factor: null }); // dead phase
  assert.equal(scaleVoltage(3.2, 'auto', NOM).v, 3200);                    // a 50 % sag still placed
  assert.equal(scaleVoltage(0.5, 'auto', NOM).v, null);                    // too deep to tell the unit: dropped
  assert.equal(scaleVoltage(50000, 'auto', NOM).v, null);
  assert.equal(scaleVoltage(6.3, 1000, NOM).v, 6300);                      // fixed factor is trusted
  assert.equal(scaleVoltage(null, 'auto', NOM).v, null);
});

test('historian prefix from the breaker status tag', () => {
  assert.equal(prefixFromStatusTag('ns=2;s=UT/HRD/HRD_03/L11KV/AL/FD.CB.DISC.STATUS'), 'UT/HRD/HRD_03/L11KV/AL/FD');
  assert.equal(prefixFromStatusTag('UT/HRD/HRD_10/L11KV/S1/FD.CB.DISC.STATUS'), 'UT/HRD/HRD_10/L11KV/S1/FD');
  assert.equal(prefixFromStatusTag('ns=2;s=UT/HRD/HRD_03/L33KV/T1.HIGH.CB.DISC.STATUS'), null);
  assert.equal(pointColumn('UT/HRD/HRD_03/L11KV/AL/FD', 'i_r'), 'UT/HRD/HRD_03/L11KV/AL/FD_ANA_IR');
});

const CSV = [
  'nodeId,tag,description,substation,feeder,openValues,closedValues,customers,cim_mrid,lat,lon,kind,quantity,scale',
  'ns=2;s=UT/HRD/HRD_03/L11KV/AL/FD.CB.DISC.STATUS,HRD_03.AL.CB,x,Laltaro,Alaknanda,1,2,,,,,status,,',
  '"ns=2;s=UT/HRD/HRD_03/L11KV/SP/FD.CB.DISC.STATUS",HRD_03.SP.CB,"a, b",Laltaro,Spare (Laltaro),1,2,,,,,status,,',
  'ns=2;s=UT/HRD/HRD_03/L33KV/T1.HIGH.CB.DISC.STATUS,HRD_03.T1.CB,x,Laltaro,,1,2,,,,,status,,',
  'ns=2;s=X.IR,X.IR,x,Laltaro,Alaknanda,,,,,,,analog,i_r,1',
].join('\n');

test('config: feeders from the tag list, an explicit entry wins, defaults', () => {
  const cfg = parseHistorianConfig({
    tagsCsv: 'tags.csv', voltageScale: 'auto',
    feeders: [{ feeder: 'Alaknanda', substation: 'Laltaro', prefix: 'UT/HRD/HRD_03/L11KV/AL/FD', voltageScale: 1000 }],
  }, { baseDir: '/x', readFile: () => CSV, env });
  assert.equal(cfg.feeders.length, 2);
  const al = cfg.feeders.find((f) => f.feeder === 'Alaknanda');
  assert.equal(al.vScale, 1000);
  const sp = cfg.feeders.find((f) => f.feeder === 'Spare (Laltaro)');
  assert.equal(sp.prefix, 'UT/HRD/HRD_03/L11KV/SP/FD');
  assert.equal(sp.vScale, 'auto');
  assert.equal(sp.iScale, 1);
  assert.equal(cfg.pollMs, 300_000);
  assert.deepEqual(cfg.logTypes, [1]);
});

test('config errors', () => {
  const p = (c, e = env) => () => parseHistorianConfig(c, { readFile: () => CSV, env: e });
  assert.throws(p({ feeders: [{ feeder: 'A', prefix: 'UT/HRD/HRD_03/L11KV/AL/FD' }] }, {}), /HISTORIAN_DATABASE_URL/);
  assert.throws(p({}), /no feeders/);
  assert.throws(p({ feeders: [{ feeder: 'A', prefix: 'bad' }] }), /prefix/);
  assert.throws(p({ feeders: [{ feeder: 'A', prefix: 'UT/HRD/HRD_03/L11KV/AL/FD' }, { feeder: 'A', prefix: 'UT/HRD/HRD_03/L11KV/GA/FD' }] }), /twice/);
  assert.throws(p({ feeders: [{ feeder: 'A', prefix: 'UT/HRD/HRD_03/L11KV/AL/FD', voltageScale: -1 }] }), /scale/);
});

const feeders = [
  { feeder: 'Alaknanda', prefix: 'UT/HRD/HRD_03/L11KV/AL/FD', vScale: 'auto', iScale: 1 },
  { feeder: 'Ganesh Ghat', prefix: 'UT/HRD/HRD_03/L11KV/GA/FD', vScale: 1000, iScale: 1 },
];

test('planReads finds each point in whichever table holds it and reports missing ones', () => {
  const located = new Map();
  for (const q of ['v_r', 'v_y', 'v_b', 'i_r', 'i_y', 'i_b']) {
    const c = pointColumn(feeders[0].prefix, q);
    located.set(c, 'HRD03_002'); located.set(`${c}_Q`, 'HRD03_002');
  }
  const c = pointColumn(feeders[1].prefix, 'i_r');
  located.set(c, 'HRD03_001'); located.set(`${c}_Q`, 'HRD03_001');
  const { byTable, missing } = planReads(feeders, located);
  assert.equal(byTable.get('HRD03_002').length, 6);
  assert.equal(byTable.get('HRD03_001').length, 1);
  assert.equal(missing.length, 5);
  assert.ok(missing.includes('Ganesh Ghat:V_R'));
});

test('toSamples: Good only, scaled, merged across tables per feeder and instant', () => {
  const t = '639323913000000000'; // 2026-12-09T05:35:00Z
  const al = (q) => pointColumn(feeders[0].prefix, q);
  const ga = (q) => pointColumn(feeders[1].prefix, q);
  const reads = [
    { points: [{ feeder: 'Alaknanda', quantity: 'v_r', col: al('v_r'), qcol: `${al('v_r')}_Q` },
      { feeder: 'Alaknanda', quantity: 'i_r', col: al('i_r'), qcol: `${al('i_r')}_Q` }],
    rows: [{ ticks: t, [al('v_r')]: 6.3, [`${al('v_r')}_Q`]: 192, [al('i_r')]: 120, [`${al('i_r')}_Q`]: 64 }] },
    { points: [{ feeder: 'Alaknanda', quantity: 'v_y', col: al('v_y'), qcol: `${al('v_y')}_Q` },
      { feeder: 'Ganesh Ghat', quantity: 'v_r', col: ga('v_r'), qcol: `${ga('v_r')}_Q` }],
    rows: [{ ticks: t, [al('v_y')]: 6290, [`${al('v_y')}_Q`]: 192, [ga('v_r')]: 6.25, [`${ga('v_r')}_Q`]: 192 }] },
  ];
  const { samples, stats } = toSamples(feeders, reads, NOM);
  assert.equal(samples.length, 2);
  const a = samples.find((s) => s.feeder === 'Alaknanda');
  assert.equal(a.ts.toISOString(), '2026-12-09T05:35:00.000Z');
  assert.equal(a.v_r, 6300);
  assert.equal(a.v_y, 6290);
  assert.equal(a.i_r, null); // Uncertain quality dropped
  assert.equal(a.source, 'HISTORIAN');
  assert.equal(samples.find((s) => s.feeder === 'Ganesh Ghat').v_r, 6250); // fixed x1000
  assert.equal(stats.notGood, 1);
  assert.deepEqual(stats.factors, { 'Alaknanda x1000': 1, 'Alaknanda x1': 1 });
});

test('readSince resumes at the oldest truncated table so no row is skipped', async () => {
  const col = pointColumn(feeders[0].prefix, 'i_r');
  const rowsA = [1, 2, 3].map((m) => ({ ticks: msToTicks(m * 60_000), [col]: 10, [`${col}_Q`]: 192 }));
  const hdb = {
    any: async (sql, params) => {
      if (/information_schema/.test(sql)) return [{ table_name: 'T1', column_name: col }, { table_name: 'T1', column_name: `${col}_Q` }];
      const after = ticksToMs(params[0]);
      return rowsA.filter((r) => ticksToMs(r.ticks) > after).slice(0, params[2]);
    },
  };
  const cfg = { feeders: [feeders[0]], logTypes: [1], batchRows: 2, nominalV: NOM };
  const r1 = await readSince(hdb, cfg, 0);
  assert.equal(r1.samples.length, 2);
  assert.equal(r1.truncated, true);
  assert.equal(r1.resumeMs, 120_000);
  const r2 = await readSince(hdb, cfg, r1.resumeMs, { plan: r1.plan });
  assert.equal(r2.samples.length, 1);
  assert.equal(r2.truncated, false);
  assert.equal(r2.resumeMs, 180_000);
});
