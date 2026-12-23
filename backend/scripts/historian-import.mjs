#!/usr/bin/env node
// Dry run of the Action.NET historian import: shows what WOULD be imported,
// writes nothing. Use it to check a new historian.json, the units, and which
// feeders are found, before enabling the job.
//
//   HISTORIAN_DATABASE_URL=postgres://reader:...@host:5432/ActionNet \
//     node scripts/historian-import.mjs [--config config/historian.json] [--since 2026-12-09T00:00:00Z] [--rows 3]
//
// Prints per feeder: samples, first/last time, min/avg/max of each quantity in
// OMS units (V phase-to-neutral, A), and the voltage factors auto scaling chose.
import pgPromise from 'pg-promise';
import { loadHistorianConfig, readSince, POINTS, DEFAULT_CONFIG } from '../src/infra/historianImport.js';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const cfg = loadHistorianConfig(arg('config', process.env.HISTORIAN_CONFIG || DEFAULT_CONFIG));
const since = arg('since') ? Date.parse(arg('since')) : Date.now() - cfg.firstLookbackMs;
const showRows = Number(arg('rows', 0));
const pgp = pgPromise();
const hdb = pgp({ connectionString: cfg.url, max: 1, application_name: 'oms-historian-dryrun' });

try {
  const all = [];
  let cursor = since;
  let stats = { notGood: 0, unscaled: 0, factors: {} };
  let plan;
  for (let round = 0; round < 200; round++) {
    const r = await readSince(hdb, cfg, cursor, { plan });
    plan = r.plan; all.push(...r.samples);
    stats = { notGood: stats.notGood + r.stats.notGood, unscaled: stats.unscaled + r.stats.unscaled, factors: { ...stats.factors } };
    for (const [k, n] of Object.entries(r.stats.factors)) stats.factors[k] = (stats.factors[k] || 0) + n;
    cursor = r.resumeMs;
    if (!r.truncated) break;
  }
  console.log(`since ${new Date(since).toISOString()}: ${all.length} samples for ${new Set(all.map((s) => s.feeder)).size}/${cfg.feeders.length} feeders`);
  console.log(`dropped: ${stats.notGood} values not Good, ${stats.unscaled} voltages outside the plausible band`);
  if (plan.missing.length) console.log(`not in the historian: ${plan.missing.join(', ')}`);
  const fmt = (x) => (x == null ? '-' : Math.round(x * 10) / 10);
  for (const f of cfg.feeders) {
    const s = all.filter((x) => x.feeder === f.feeder);
    if (!s.length) { console.log(`\n${f.feeder}: no Good samples`); continue; }
    console.log(`\n${f.feeder} (${f.prefix}) ${s.length} samples ${s[0].ts.toISOString()} .. ${s[s.length - 1].ts.toISOString()}`);
    for (const q of Object.keys(POINTS)) {
      const v = s.map((x) => x[q]).filter((x) => x != null);
      if (v.length) console.log(`  ${q.padEnd(4)} n=${String(v.length).padEnd(4)} min ${fmt(Math.min(...v))}  avg ${fmt(v.reduce((a, b) => a + b, 0) / v.length)}  max ${fmt(Math.max(...v))}`);
    }
    const fac = Object.entries(stats.factors).filter(([k]) => k.startsWith(`${f.feeder} x`)).map(([k, n]) => `${k.slice(f.feeder.length + 1)}: ${n}`);
    if (fac.length) console.log(`  voltage factors used: ${fac.join(', ')}`);
    for (const x of s.slice(0, showRows)) console.log('  ', JSON.stringify(x));
  }
} finally {
  await hdb.$pool.end();
}
