import 'express-async-errors'; // first: lets async route errors reach errorHandler (Express 4 drops them otherwise)
import 'dotenv/config'; // loads .env into process.env
// Log which database we use, but never the password inside the URL.
function redactUrl(raw) {
  if (!raw) return '(unset)';
  try {
    const u = new URL(raw);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(unparseable)';
  }
}
console.log('DATABASE_URL loaded as:', redactUrl(process.env.DATABASE_URL));
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { db, ensureSchema } from './infra/db.js';
import { seed } from './infra/seed.js';
import { api } from './routes/api.js';
import { repo } from './infra/repo.js';
import { requireAuth, socketAuth } from './routes/auth.js';
import { errorHandler, describeError } from './routes/errors.js';
import { requestLog } from './routes/requestLog.js';
import { mountIntakeParsers } from './routes/intake.js';
import { bus, initBus, NOT_BROADCAST } from './domain/bus.js';
import { connectRedis } from './infra/redis.js';
import { startPlannedNotices } from './realtime/plannedNotices.js';
import { publicOutages } from './domain/publicStatus.js';
import { startSimulator } from './realtime/simulator.js';
import { startScadaConsumer } from './realtime/scada.js';
import { startIntakeWorker } from './realtime/intakeWorker.js';
import { healthHandler, setHealthInfo, startHealthRefresher } from './routes/health.js';
import { scadaIntakeTestHooks } from './infra/scadaIntake.js';
import { publicRateLimit } from './routes/intake.js';
import { createCimUploadRoutes } from './routes/cimUpload.js';
import { createCimApprovalRoutes } from './routes/cimApprovals.js';
import { networkVersion } from './infra/cimCompare.js';
import { startCimUploads } from './realtime/cimUploadJob.js';
import { startRestorationPublisher } from './realtime/restoration.js';
import { startNotifier } from './realtime/notifier.js';
import { startScheduledReports } from './realtime/scheduledReports.js';
import { ensureRatings, startFeederKpiJobs } from './realtime/feederKpi.js';
import { startFeederTelemetrySim } from './realtime/feederTelemetrySim.js';
import { startStaleLocationMonitor } from './realtime/staleLocation.js';
import { startCrewNotifications } from './realtime/crewNotify.js';
import { startEscalations } from './realtime/escalation.js';
import { startDnp3Links } from './realtime/dnp3Link.js';
import { startOpcuaLinks, startOpcuaExclusive, opcuaConfigured } from './realtime/opcuaLink.js';
import { startHistorianImport } from './realtime/historianJob.js';
import { historianConfigured } from './infra/historianImport.js';
import { startFeederManagerAlerts } from './realtime/feederManagers.js';
import { deepHealth, startUptimeMonitor } from './realtime/uptime.js';
import { runExclusive, runningJobs, waitingJobs } from './infra/jobs.js';
import { enableBusRelay } from './infra/busRelay.js';

const PORT = process.env.PORT || 4000;

// Process role (runbook v2, WP4):
//   all     (default) one process does everything, exactly as before
//   api     HTTP + Socket.IO only: no background job, no queue consumer
//   worker  intake queue consumer + background jobs; HTTP serves only /api/health
// Run one api and one or more workers against the same database. Each
// background job runs in exactly one process (infra/jobs.js); events cross
// between the processes through the bus relay (infra/busRelay.js).
const ROLE = (process.env.ROLE || 'all').trim().toLowerCase();
if (!['all', 'api', 'worker'].includes(ROLE)) {
  console.error(`ROLE must be api, worker or all (got "${process.env.ROLE}")`);
  process.exit(2);
}
const RUNS_HTTP_API = ROLE !== 'worker';
const RUNS_JOBS = ROLE !== 'api';
process.env.ROLE = ROLE;
console.log(`[role] ${ROLE}`);

// Last-resort crash guards. Registered before the startup awaits below so
// they also cover migrate/seed/bus init, not just post-listen traffic.
//
// Why this exists: a single unhandled DB error on one request used to kill
// the whole process -- taking the SCADA Kafka consumer, the dashboard, and
// every other operator's session down with it, not just the one request
// that failed (see docs/P8_6_CROSS_SOURCE_CORRELATION_RESULTS.md, where a
// burst test killed the backend ~1.2s in). Staying up degraded beats
// vanishing: an OMS that drops SCADA fault detection during a storm because
// one complaint insert lost a race is worse than one that logs and limps.
//
// D1 (4 Nov 2026): that applies once the process is running. A failure BEFORE
// startup finished used to land here too and was only logged: the half-started
// process served nothing and later exited with code 0 (load test section 8.2),
// which a restart-on-failure supervisor does not restart. Until `startupDone`,
// a fatal error now exits with code 1.
let startupDone = false;
function logFatal(kind, err) {
  console.error(`[fatal] ${kind} at ${new Date().toISOString()}: ${describeError(err)}\n`, err?.stack || err);
  if (!startupDone) {
    console.error('[fatal] startup did not finish: exiting with code 1');
    process.exit(1);
  }
}
process.on('unhandledRejection', (reason) => logFatal('unhandledRejection', reason));
process.on('uncaughtException', (err) => logFatal('uncaughtException', err));

// A startup step that can fail for a passing reason (a lock wait over
// lock_timeout, a deadlock while another process takes traffic, the database
// restarting) is retried with a growing delay: STARTUP_RETRY_ATTEMPTS (5),
// STARTUP_RETRY_DELAY_MS (2000, doubled each time, at most 30 s). After the
// last attempt the process exits with code 1.
async function startupStep(name, fn) {
  const attempts = Math.max(1, Number(process.env.STARTUP_RETRY_ATTEMPTS) || 5);
  const base = Math.max(0, Number(process.env.STARTUP_RETRY_DELAY_MS ?? 2000));
  for (let n = 1; ; n++) {
    try { return await fn(); } catch (err) {
      if (n >= attempts) {
        console.error(`[fatal] startup step "${name}" failed ${n} time(s), last: ${err?.message || err}: exiting with code 1`);
        process.exit(1);
      }
      const wait = Math.min(30000, base * 2 ** (n - 1));
      console.warn(`[startup] step "${name}" failed (attempt ${n}/${attempts}): ${err?.message || err}; retrying in ${wait} ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// Schema (D1): when the database already has the current schema version --
// every normal start -- this runs no DDL and no setval and takes no lock, so
// a process can start while others take traffic. Only an older schema is
// migrated, under one advisory lock with a short lock_timeout (infra/db.js).
await startupStep('schema', () => ensureSchema());
// First-run demo data, only on an empty database, one process at a time.
// SEED_DEMO=false (set in docker-compose.deploy.yml) turns it off, so a real
// deployment whose incidents were cleared does not get the demo data back.
const seedDemo = !/^(off|false|0|no)$/i.test(process.env.SEED_DEMO || '');
await startupStep('seed', async () => {
  if (!seedDemo) return;
  const { n } = await db.one('SELECT count(*)::int AS n FROM incidents');
  if (n > 0) return;
  await db.task(async (t) => {
    await t.one('SELECT pg_advisory_lock(41000, 1)');
    try { await seed(); } finally { await t.one('SELECT pg_advisory_unlock(41000, 1)'); }
  });
});
await connectRedis(); // non-fatal if unreachable — see infra/redis.js
await initBus();       // memory driver by default; EVENT_BUS_DRIVER=kafka for the real broker
if (ROLE !== 'all') await enableBusRelay(); // events cross between the api and worker processes

// The simulator fakes crew GPS drift, SCADA alarms and trouble calls so a
// dev stack looks live. It must be off wherever real crews or a real SCADA
// feed are connected, or it mixes fake data into theirs.
const simulatorOn = !/^(off|false|0|no)$/i.test(process.env.SIMULATOR || '');

let intakeConsumer = null;
async function startBackgroundJobs(phase) {
  if (phase === 'boot') {
    intakeConsumer = startIntakeWorker(); // WP2: shared by every worker (SKIP LOCKED), not exclusive
    await runExclusive('scada-bus-intake', startScadaConsumer); // SCADA fault events on the bus -> intake queue
    await runExclusive('restoration', startRestorationPublisher); // Phase 2: restoration commands back to the DMS
    await runExclusive('feeder-kpi', async () => { await ensureRatings(); startFeederKpiJobs(); });
    // Feeder V/I for reports from the Action.NET historian (backend/config/historian.json); no config = off.
    if (historianConfigured()) {
      await runExclusive('historian-import', () => startHistorianImport().catch((e) => console.error('[historian] not started:', e.message)));
    }
    await runExclusive('cim-uploads', startCimUploads); // compares the GIS team's CIM files and applies approved ones
    await runExclusive('stale-location', startStaleLocationMonitor); // alert dispatch when a tracked crew's phone goes quiet
    await runExclusive('scheduled-reports', startScheduledReports);
    await runExclusive('crew-notifications', startCrewNotifications); // tell the crew's phone what dispatch was told
    return;
  }
  if (simulatorOn) {
    await runExclusive('simulator', () => {
      console.log('  [simulator] running - fake crew GPS, alarms and calls (set SIMULATOR=off to disable)');
      startSimulator();
      startFeederTelemetrySim();
    });
  } else {
    console.log('  [simulator] disabled (SIMULATOR=off) - no fake crew GPS, alarms or calls');
  }
  await runExclusive('notifier', startNotifier);
  await runExclusive('planned-notices', startPlannedNotices); // OMS-01 advance notices, after the notifier is listening
  await runExclusive('uptime', startUptimeMonitor);           // P8.6g availability samples + alerts
  await runExclusive('feeder-manager-alerts', startFeederManagerAlerts); // outage / restoration SMS to the feeder's manager
  await runExclusive('escalations', startEscalations);        // FR-OMS-008 SLA escalation SMS to officers
}

setHealthInfo(() => ({
  jobs: runningJobs(),
  waitingJobs: waitingJobs(),
  intakeConsumer: !!intakeConsumer,
}));

if (RUNS_JOBS) await startBackgroundJobs('boot');

const app = express();
app.use(requestLog()); // request ID (X-Request-Id, requestId in error bodies) + one log line per call
if (RUNS_HTTP_API) app.use(cors({ exposedHeaders: ['X-Request-Id'] }));
startHealthRefresher(); // F3: /api/health answers from stats refreshed in the background
// Test-only (selftest-scada-intake.js, F2): die after a SCADA batch commits and
// before its requests are answered. Ignored when NODE_ENV=production.
if (process.env.SCADA_TEST_CRASH_AFTER_COMMIT === '1' && process.env.NODE_ENV !== 'production') {
  scadaIntakeTestHooks.afterCommit = () => { console.log('[test] SCADA batch committed; killing this process before the reply'); process.kill(process.pid, 'SIGKILL'); };
}
app.get('/api/health', healthHandler); // + role, intake queue depth (WP2), jobs here (WP4)

if (!RUNS_HTTP_API) {
  // ROLE=worker: the health check and nothing else.
  app.use((req, res) => res.status(404).json({ error: 'not found (ROLE=worker serves only /api/health)' }));
  createServer(app).listen(PORT, async () => {
    console.log(`\n  OMS worker running (ROLE=worker) - Health → http://localhost:${PORT}/api/health\n`);
    startupDone = true;
    await startBackgroundJobs('listening');
  });
} else {
  // gzip every JSON answer over 1 KB for a client that accepts it (browsers, the crew app, Caddy):
  // the storm-size incident list is 1.25 MB raw and ~90 KB gzipped. The map proxy streams tiles
  // that are already compressed, so it is left alone; the shared screen lists arrive pre-gzipped
  // (infra/listCache.js) and carry Content-Encoding, which this middleware skips.
  app.use(compression({
    threshold: 1024,
    filter: (req, res) => !req.path.startsWith('/api/map') && compression.filter(req, res),
  }));
  mountIntakeParsers(app); // 64 KB on complaints, SCADA and calls; must come before the app-wide parser
  // The GIS team's signed calls: an HMAC key instead of a login, and the file is read as it was sent. It answers every
  // path under /api/cim itself, so nothing from there reaches the login-protected routes below.
  app.use('/api/cim', createCimUploadRoutes());
  app.use(express.json({ limit: '12mb' })); // photo uploads need the large limit
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  app.use('/portal', express.static(path.join(__dirname, '..', 'public')));
  // P8.6g: every dependency, for monitors (no login, no secrets). 503 when a critical one is down.
  app.get('/api/health/deep', async (req, res) => {
    const h = await deepHealth();
    res.status(h.status === 'down' ? 503 : 200).json(h);
  });
  app.get('/api/health/ready', async (req, res) => {
    // A cheap read of the incidents table (was: load every incident).
    try { await db.any('SELECT 1 FROM incidents LIMIT 1'); res.json({ status: 'ready' }); }
    catch (e) { res.status(503).json({ status: 'not ready', error: e.message }); }
  });
  // Public, no-login outage status lookup for customers. Rate-limited (one shared ceiling, routes/intake.js), and
  // its two reads are shared for PUBLIC_STATUS_CACHE_MS (default 5000): a flood of lookups costs one database read
  // per period. Every request still filters by its own ref/zone.
  const PUBLIC_CACHE_MS = Number(process.env.PUBLIC_STATUS_CACHE_MS ?? 5000);
  let publicData = null; // { at, promise }
  const publicSnapshot = () => {
    if (publicData && Date.now() - publicData.at < PUBLIC_CACHE_MS) return publicData.promise;
    const promise = Promise.all([repo.plannedOutages(), repo.incidentsLive({ hours: 1 })]);
    publicData = { at: Date.now(), promise };
    promise.catch(() => { if (publicData?.promise === promise) publicData = null; }); // do not cache a failure
    return promise;
  };
  // A failure goes to errorHandler (it used to answer 500 "lookup failed" and log nothing):
  // a busy or unreachable database gets 503 + Retry-After, and the log says why.
  app.get('/api/public/outage-status', publicRateLimit, async (req, res) => {
    const { ref, zone } = req.query;
    // only active incidents, only safe public fields (domain/publicStatus.js);
    // planned outages (OMS-01) are labelled as planned, with their window
    const [plannedRows, live] = await publicSnapshot();
    const planned = new Map(plannedRows.map((p) => [p.incident_id, p]));
    // The live view holds every unfinished incident (all publicOutages shows); it used to load every
    // incident ever, on a page any customer can hit during a storm.
    const safe = publicOutages(live, planned, { ref, zone });
    res.json({ count: safe.length, outages: safe });
  });
  app.use('/api/cim-approvals', requireAuth, createCimApprovalRoutes({ networkVersion }));
  app.use('/api', requireAuth, api);

  // Global safety net: JSON 503 when the database pool is exhausted, JSON 500
  // for anything else (routes/errors.js).
  app.use(errorHandler);

  const http = createServer(app);
  // Socket.IO needs a Keycloak token (routes/auth.js socketAuth). Browser origins: SOCKET_CORS_ORIGINS
  // (comma-separated, e.g. https://oms.example.in), or any origin when unset. The dashboard is served from
  // the same origin and the crew app is native (no Origin header), so neither needs an entry; the token,
  // not the origin, is what keeps strangers out.
  const socketOrigins = (process.env.SOCKET_CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
  const io = new Server(http, { cors: { origin: socketOrigins.length ? socketOrigins : '*' } });
  io.use(socketAuth);

  // Bridge every domain event straight to WebSocket subscribers.
  // The frontend and mobile app both listen on these topic names.
  // Raw SCADA analog samples are not bridged (see NOT_BROADCAST in bus.js).
  bus.onAny(({ topic, payload }) => { if (!NOT_BROADCAST.has(topic)) io.emit(topic, payload); });

  io.on('connection', (socket) => {
    socket.emit('server.hello', { ts: new Date().toISOString() });
  });

  http.listen(PORT, async () => {
    console.log(`\n  OMS backend running (ROLE=${ROLE})`);
    console.log(`  REST   → http://localhost:${PORT}/api`);
    console.log(`  WS     → ws://localhost:${PORT}`);
    console.log(`  Health → http://localhost:${PORT}/api/health\n`);
    startupDone = true;
    // Live SCADA over DNP3 (backend/config/dnp3.json); no config = no live feed. Runs in the process that
    // serves the API (ROLE=all or api) so /scada/links and the test RTU route see it; events go into the
    // durable intake queue, which the worker drains.
    startDnp3Links().catch((e) => console.error('[dnp3] not started:', e.message));
    // Live SCADA over OPC UA (backend/config/opcua.json, e.g. Action.NET); same rules: no config = no feed.
    // With a config it is an exclusive job: across all app servers on this database, one connects at a time.
    if (opcuaConfigured()) startOpcuaExclusive({ runExclusive }).catch((e) => console.error('[opcua] not started:', e.message));
    else startOpcuaLinks().catch((e) => console.error('[opcua] not started:', e.message));
    if (RUNS_JOBS) await startBackgroundJobs('listening');
    else console.log('  [role] api: no background jobs and no intake consumer in this process (run ROLE=worker)');
  });
}
