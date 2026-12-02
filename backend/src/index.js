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
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { migrate } from './infra/db.js';
import { seed } from './infra/seed.js';
import { api } from './routes/api.js';
import { repo } from './infra/repo.js';
import { requireAuth } from './routes/auth.js';
import { bus, initBus, NOT_BROADCAST } from './domain/bus.js';
import { connectRedis } from './infra/redis.js';
import { startPlannedNotices } from './realtime/plannedNotices.js';
import { publicOutages } from './domain/publicStatus.js';
import { startSimulator } from './realtime/simulator.js';
import { startScadaConsumer } from './realtime/scada.js';
import { startRestorationPublisher } from './realtime/restoration.js';
import { startNotifier } from './realtime/notifier.js';
import { startScheduledReports } from './realtime/scheduledReports.js';
import { ensureRatings, startFeederKpiJobs } from './realtime/feederKpi.js';
import { startFeederTelemetrySim } from './realtime/feederTelemetrySim.js';
import { startStaleLocationMonitor } from './realtime/staleLocation.js';
import { startCrewNotifications } from './realtime/crewNotify.js';
import { startEscalations } from './realtime/escalation.js';
import { startDnp3Links } from './realtime/dnp3Link.js';
import { startFeederManagerAlerts } from './realtime/feederManagers.js';
import { deepHealth, startUptimeMonitor } from './realtime/uptime.js';
// ...alongside your other startX() calls at boot:
startScheduledReports();
const PORT = process.env.PORT || 4000;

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
function logFatal(kind, err) {
  console.error(`[fatal] ${kind} at ${new Date().toISOString()}:`, err?.stack || err);
}
process.on('unhandledRejection', (reason) => logFatal('unhandledRejection', reason));
process.on('uncaughtException', (err) => logFatal('uncaughtException', err));

 await migrate();
 await seed(); // idempotent — only seeds an empty DB
 await connectRedis(); // non-fatal if unreachable — see infra/redis.js
 await initBus();       // memory driver by default; EVENT_BUS_DRIVER=kafka for the real broker
 startScadaConsumer();  // Phase 2: auto-detect outages from SCADA fault events
 startRestorationPublisher(); // Phase 2: publish restoration commands back to the DMS
await ensureRatings();
startFeederKpiJobs();
 startStaleLocationMonitor(); // alert dispatch when a tracked crew's phone goes quiet
 startCrewNotifications(); // ...and tell the crew's phone what dispatch was told

const app = express();
app.use(cors());
app.use(express.json({ limit: '12mb' }));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use('/portal', express.static(path.join(__dirname, '..', 'public')));
app.get('/api/health', (req, res) => res.json({ ok: true, ts: new Date().toISOString() }));
// P8.6g: every dependency, for monitors (no login, no secrets). 503 when a critical one is down.
app.get('/api/health/deep', async (req, res) => {
  const h = await deepHealth();
  res.status(h.status === 'down' ? 503 : 200).json(h);
});
app.get('/api/health/ready', async (req, res) => {
  try { await repo.incidents(); res.json({ status: 'ready' }); }
  catch (e) { res.status(503).json({ status: 'not ready', error: e.message }); }
});
// Public, no-login outage status lookup for customers.
app.get('/api/public/outage-status', async (req, res) => {
  try {
    const { ref, zone } = req.query;
    // only active incidents, only safe public fields (domain/publicStatus.js);
    // planned outages (OMS-01) are labelled as planned, with their window
    const planned = new Map((await repo.plannedOutages()).map((p) => [p.incident_id, p]));
    const safe = publicOutages(await repo.incidents(), planned, { ref, zone });
    res.json({ count: safe.length, outages: safe });
  } catch (e) {
    res.status(500).json({ error: 'lookup failed' });
  }
});
app.use('/api', requireAuth, api);

// Global safety net: any request that reaches here already failed to get a
// response from its own route (an unhandled/forwarded error). Without this,
// such requests hang until the client times out instead of getting a clean
// JSON error - see docs/P8_6_CROSS_SOURCE_CORRELATION_RESULTS.md.
app.use((err, req, res, next) => {
  console.error('[unhandled route error]', err?.stack || err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'internal server error' });
});

const http = createServer(app);
const io = new Server(http, { cors: { origin: '*' } });

// Bridge every domain event straight to WebSocket subscribers.
// The frontend and mobile app both listen on these topic names.
// Raw SCADA analog samples are not bridged (see NOT_BROADCAST in bus.js).
bus.onAny(({ topic, payload }) => { if (!NOT_BROADCAST.has(topic)) io.emit(topic, payload); });

io.on('connection', (socket) => {
  socket.emit('server.hello', { ts: new Date().toISOString() });
});

http.listen(PORT, () => {
  console.log(`\n  OMS backend running`);
  console.log(`  REST   → http://localhost:${PORT}/api`);
  console.log(`  WS     → ws://localhost:${PORT}`);
  console.log(`  Health → http://localhost:${PORT}/api/health\n`);
  // The simulator fakes crew GPS drift, SCADA alarms and trouble calls so a
  // dev stack looks live. It must be off wherever real crews or a real SCADA
  // feed are connected, or it mixes fake data into theirs.
  if (/^(off|false|0|no)$/i.test(process.env.SIMULATOR || '')) {
    console.log('  [simulator] disabled (SIMULATOR=off) - no fake crew GPS, alarms or calls');
  } else {
    console.log('  [simulator] running - fake crew GPS, alarms and calls (set SIMULATOR=off to disable)');
    startSimulator();
    startFeederTelemetrySim();
  }
  startNotifier();
  startPlannedNotices(); // OMS-01 advance notices, after the notifier is listening
  startUptimeMonitor();       // P8.6g availability samples + alerts
  startFeederManagerAlerts(); // outage / restoration SMS to the feeder's manager
  startEscalations();    // FR-OMS-008 SLA escalation SMS to officers
  // Live SCADA over DNP3 (backend/config/dnp3.json); no config = no live feed.
  startDnp3Links().catch((e) => console.error('[dnp3] not started:', e.message));
});