// End-to-end check of the OMS OPC UA client against the Action.NET simulator,
// WITHOUT a database: events and feeder samples are collected in memory, then
// the real feeder KPI maths is run on the samples. Start sim.mjs first.
//   node scripts/actionnet-sim/e2e.mjs [opc.tcp://host:4840/ActionNET] [http://host:4841]
// SIM_USER / SIM_PASSWORD as given to the simulator (SignAndEncrypt is used then).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startOpcuaLinks, stopOpcuaLinks, opcuaStatus } from '../../src/realtime/opcuaLink.js';
import { computeFeederKpis } from '../../src/domain/feederKpi.js';

const endpoint = process.argv[2] || 'opc.tcp://127.0.0.1:4840/ActionNET';
const ctl = process.argv[3] || 'http://127.0.0.1:4841';
const dir = mkdtempSync(join(tmpdir(), 'oms-sim-e2e-'));
const tagsCsv = join(dir, 'tags.csv');
writeFileSync(tagsCsv, execFileSync(process.execPath, [fileURLToPath(new URL('./sim.mjs', import.meta.url)), '--print-tags']));
process.env.OPCUA_PKI_DIR = join(dir, 'pki');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (p) => fetch(`${ctl}/${p}`, { method: 'POST' }).then((r) => r.json());
const secure = !!(process.env.SIM_USER && process.env.SIM_PASSWORD);
const events = [], samples = [];
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failed++; };

await startOpcuaLinks({
  log: (m) => /connected|disconn|not stored|config/.test(m) && console.log(m), env: process.env,
  config: { servers: [{ name: 'Action.NET SIM', endpoint, samplingMs: 200, telemetryMs: 1000, tagsCsv,
    ...(secure ? { securityMode: 'SignAndEncrypt', securityPolicy: 'Basic256Sha256', username: process.env.SIM_USER, passwordEnv: 'SIM_PASSWORD' } : {}) }] },
  ingest: async (b) => { events.push(b); }, storeSamples: async (b) => { samples.push(...b); },
});
for (let i = 0; i < 150 && !opcuaStatus().connected; i++) await wait(200);
const st = () => opcuaStatus().links[0];
check(st()?.connected, `connected to ${endpoint}${secure ? ' (SignAndEncrypt, user)' : ''}: ${st()?.tags} breakers, ${st()?.analogs} analogs`);
await wait(4000);
check(events.length === 0, 'no trips at connect (all breakers closed)');

const t0 = new Date();
await post('trip?bay=HRD_03/L11KV/MA/FD'); await wait(3000);
await post('reclose?bay=HRD_03/L11KV/MA/FD'); await wait(3000);
const ma = events.filter((e) => e.feeder === 'UPCL-LP-C').map((e) => e.event);
check(ma.join() === 'trip,reclose', `Maya Devi trip then reclose reach the OMS (${ma.join(', ')})`);
check(Math.min(...samples.filter((s) => s.feeder === 'UPCL-LP-C').map((s) => s.i_r ?? 1e9)) === 0, 'Maya Devi current drops to 0 while open');

const tSag = new Date();
await post('sag?bay=HRD_03/L11KV/NA/FD&pct=70&sec=4'); await wait(6000);
const k = computeFeederKpis(samples.filter((s) => s.feeder === 'UPCL-LP-E'), { v_nominal_v: 6350.85, i_nominal_a: 200 }, { from: tSag, to: new Date(), maxGapMs: 60_000 }).kpis;
check(k.FVSM_T !== null && Math.abs(k.FVSM_T - 70) < 3, `Narayani sag detected by the feeder KPI: ${k.FVSM_T}% of nominal, ${k.FVLI_T} low-voltage incident(s)`);

await post('commfail?bay=HRD_03/L11KV/GU/FD&sec=3'); await wait(1500);
check(st().badQualityTags >= 6, `communication failure flagged (${st().badQualityTags} bad tags)`);
const before = samples.filter((s) => s.feeder === 'UPCL-LP-A').length; await wait(1000);
check(samples.filter((s) => s.feeder === 'UPCL-LP-A').length === before, 'no Gujrawala samples during the failure (a gap, not a false value)');
await wait(3000);

const ga = samples.filter((s) => s.feeder === 'UPCL-LP-B').at(-1);
check(ga && Math.abs(ga.v_r - 6350) < 100, `Ganesh Ghat voltage scaled from tenths of volts: ${Math.round(ga?.v_r)} V`);

await post('storm?n=4&sec=4'); await wait(7000);
check(events.filter((e) => e.event === 'trip').length === 5, `storm: ${events.filter((e) => e.event === 'trip').length - 1} more trips`);
for (const f of ['GU', 'GA', 'MA', 'NA']) await post(`reclose?bay=HRD_03/L11KV/${f}/FD`);
await wait(2000);
check(st().events.pending === 0 && st().events.stored === events.length, `all ${events.length} events delivered, none pending`);
console.log(`${samples.length} feeder samples collected since ${t0.toISOString()}`);

await stopOpcuaLinks();
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} check(s) FAILED` : 'ALL CHECKS PASSED');
process.exit(failed ? 1 : 0);
