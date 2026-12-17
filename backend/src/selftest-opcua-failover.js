// One SCADA connection across app servers (docs/DB_SERVER_20_PLAN.md). Starts the real backend (src/index.js)
// twice, as two app servers on one database, both with the same OPC UA config, against an in-process OPC UA
// server, and checks:
//   - only one of them connects to the SCADA server (one channel), the other is standby
//   - when the active one dies, the standby takes over the lock and connects
//   - the old one, started again, stays standby (it does not take the link back)
//   DATABASE_URL=<scratch db> node src/selftest-opcua-failover.js
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.DATABASE_URL || (!/scratch/i.test(process.env.DATABASE_URL) && process.env.CI !== 'true')) {
  console.error('selftest-opcua-failover: set DATABASE_URL to a scratch database (its name must contain "scratch")');
  process.exit(2);
}
const { OPCUAServer } = await import('node-opcua-server');
const { DataType } = await import('node-opcua-client');
const { db } = await import('./infra/db.js');

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, timeoutMs, everyMs = 200) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch { /* not yet */ } await sleep(everyMs); }
  return null;
}
const freePort = () => new Promise((r) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

// The test SCADA server: one breaker tag, no security (the link's security is covered by opcuaLink.test.js).
const tmp = mkdtempSync(join(tmpdir(), 'oms-opc-failover-'));
const opcPort = await freePort();
const server = new OPCUAServer({ port: opcPort, resourcePath: '/ActionNET', allowAnonymous: true,
  securityModes: [1], securityPolicies: ['http://opcfoundation.org/UA/SecurityPolicy#None'] });
await server.initialize();
const ns = server.engine.addressSpace.getOwnNamespace();
const folder = ns.addFolder(server.engine.addressSpace.rootFolder.objects, { browseName: 'UPCL' });
const v = ns.addVariable({ componentOf: folder, browseName: 'T.CB', nodeId: 'ns=1;s=T.CB', dataType: 'Boolean' });
v.setValueFromSource({ dataType: DataType.Boolean, value: false });
await server.start();
const channels = () => server.currentChannelCount;

const configPath = join(tmp, 'opcua.json');
writeFileSync(configPath, JSON.stringify({ servers: [{ name: 'Test SCADA', endpoint: `opc.tcp://127.0.0.1:${opcPort}/ActionNET`,
  samplingMs: 200, tags: [{ nodeId: 'ns=1;s=T.CB', tag: 'T.CB', feeder: 'Test feeder' }] }] }));

const procs = [];
async function start(name) {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, ROLE: 'api', PORT: String(port), SIMULATOR: 'off', FEEDER_TELEMETRY_SIM: 'off',
      JOB_LOCK_RETRY_MS: '1000', OPCUA_CONFIG: configPath, OPCUA_PKI_DIR: join(tmp, `pki-${name}`), OMS_SERVER_NAME: name,
      OPCUA_STATUS_PUBLISH_MS: '500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.output = '';
  child.stdout.on('data', (d) => { child.output += d; });
  child.stderr.on('data', (d) => { child.output += d; });
  child.exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
  child.base = `http://127.0.0.1:${port}`;
  child.label = name;
  procs.push(child);
  const up = await waitUntil(async () => (await fetch(child.base + '/api/health')).ok, 60000, 250);
  if (!up) console.log(`--- ${name} did not come up ---\n${child.output.slice(-3000)}`);
  return child;
}
const health = async (p) => (await fetch(p.base + '/api/health')).json();
const holds = async (p) => (await health(p)).jobs?.includes('opcua-link');
const waits = async (p) => (await health(p)).waitingJobs?.includes('opcua-link');
async function stop(p) { p.kill('SIGKILL'); await p.exited; }
const linkLocks = async () => (await db.one(`SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND granted
  AND classid = 41010 AND objid::bigint = (hashtext('opcua-link')::bigint & 4294967295)`)).n;

try {
  console.log('selftest-opcua-failover');
  const a = await start('server-a');
  check('A: holds the SCADA link lock and connects', !!(await waitUntil(() => holds(a), 20000)) && !!(await waitUntil(() => channels() === 1, 20000)),
    `(channels=${channels()})`);

  const b = await start('server-b');
  await sleep(3000); // several lock retries (JOB_LOCK_RETRY_MS=1000)
  check('B: standby (waiting for the lock), not running the link', (await waits(b)) && !(await holds(b)));
  check('one connection to the SCADA server, not two', channels() === 1, `(channels=${channels()})`);
  check('one lock holder in the database', (await linkLocks()) === 1);
  check('B logs that it is waiting', /SCADA link: waiting for the lock/.test(b.output));

  const t0 = Date.now();
  await stop(a);
  const took = await waitUntil(() => holds(b), 20000);
  check('A dies: B takes over the lock', !!took, `(${Date.now() - t0} ms)`);
  check('B connects to the SCADA server', !!(await waitUntil(() => /Test SCADA connected/.test(b.output), 20000)) && !!(await waitUntil(() => channels() === 1, 20000)),
    `(channels=${channels()})`);

  const a2 = await start('server-a');
  await sleep(3000);
  check('A back: stays standby, B keeps the link', (await waits(a2)) && (await holds(b)) && channels() === 1, `(channels=${channels()})`);
  check('still one lock holder', (await linkLocks()) === 1);
} catch (e) {
  fails++;
  console.error('selftest-opcua-failover crashed:', e);
} finally {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) await stop(p);
  await server.shutdown(0);
  await db.$pool.end();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
