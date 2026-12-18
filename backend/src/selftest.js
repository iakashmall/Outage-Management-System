// Boots the real Express app in-process (supertest-free), exercises the API
// against the real SQLite DB, prints results, and exits. Run: node src/selftest.js
import 'dotenv/config'; // loads .env into process.env
process.env.PORT = process.env.PORT || '4100'; // so the restoration publisher's mock-DMS URL matches this test server
import express from 'express';
import { readFileSync } from 'node:fs';
import { db, migrate } from './infra/db.js';
import { seed } from './infra/seed.js';
import { api, pickIncident } from './routes/api.js';
import { distTx } from './infra/geo.js';
import { repo } from './infra/repo.js';
import { initBus } from './domain/bus.js';
import { connectRedis, isRedisConnected } from './infra/redis.js';
import { handleScadaEvent, startScadaConsumer, _resetDedupState } from './realtime/scada.js';
import { startIntakeWorker } from './realtime/intakeWorker.js';
import { publishRestoration, _resetPublishedState } from './realtime/restoration.js';
import { Dnp3Master, Dnp3TestOutstation, _internal as dnp3Internal } from './realtime/dnp3.js';
import { computeIndices, customersServed } from './domain/indices.js';
import { feederAllocations, substationForFeeder } from './domain/prediction.js';
import { sendRestorationCallbacks } from './realtime/notifier.js';
import { errorHandler } from './routes/errors.js';

// Complaint phones are encrypted with ENCRYPTION_KEY (pgcrypto). CI doesn't set
// one; a throwaway key keeps the callback test's complaint contact readable.
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'selftest-only-key';

await migrate();
await seed({ force: true });
await connectRedis();
await initBus();
startScadaConsumer(); // subscribes to scada.alarm.raised — needed for the DNP3 adapter's bus-integration test below
startIntakeWorker({ pollMs: 50 }); // WP2: SCADA events and complaints are processed from the intake queue

const app = express();
app.use(express.json());
// The real app authenticates via Keycloak (see routes/auth.js's requireAuth/
// requireRole, wired in index.js). This test harness builds its own bare
// app and doesn't run a real Keycloak server, so it injects a trusted
// system_admin identity directly — the same shape requireAuth would attach
// to req.user after a real token verifies, letting the role-gated routes
// (assign, status, audit) be exercised without standing up Keycloak.
app.use((req, res, next) => { req.user = { username: 'test-harness', roles: ['system_admin', 'oms_operator'] }; next(); });
app.use('/api', api);
app.use(errorHandler); // as in index.js: route errors come back as JSON with a status and reason

const server = app.listen(Number(process.env.PORT), async () => {
  const base = `http://127.0.0.1:${process.env.PORT}/api`;
  const j = async (m, p, b) => {
    const r = await fetch(base + p, {
      method: m, headers: { 'content-type': 'application/json' },
      body: b ? JSON.stringify(b) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };
  const results = [];
  const check = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name, extra]); };

  const inc = await j('GET', '/incidents');
  // 8 fault incidents + 2 planned outages (OMS-01, seeded through the planned-outage model)
  const seededPlanned = inc.body.filter((i) => i.type === 'Scheduled').length;
  check('GET /incidents returns seeded rows', inc.body.length - seededPlanned === 8 && seededPlanned === 2, `(${inc.body.length - seededPlanned} fault + ${seededPlanned} planned)`);

  // ---- OMS-02 trouble calls: derived state per call (checked first, before the
  // lifecycle tests below move seeded incidents around) ----
  const seededCalls = (await j('GET', '/calls')).body;
  const stateOf = (id) => seededCalls.find((c) => c.id === id);
  const expectState = {
    'CALL-001': 'Assigned', 'CALL-002': 'Unassigned', 'CALL-003': 'Incident', 'CALL-004': 'Completed',
    'CALL-005': 'Assigned', 'CALL-006': 'Unassigned', 'CALL-007': 'Rejected', 'CALL-008': 'Closed',
    'CALL-009': 'Rejected', 'CALL-010': 'Incident', 'CALL-011': 'Assigned',
  };
  for (const [id, want] of Object.entries(expectState)) {
    check(`call ${id} derived state = ${want}`, stateOf(id)?.state === want, `(${stateOf(id)?.state})`);
  }
  check('resolved incident keeps its crew but call shows Completed (terminal before crew test)',
    stateOf('CALL-004')?.crew_id === 'C004' && stateOf('CALL-004')?.state === 'Completed');
  check('rejected call carries its reason', stateOf('CALL-007')?.state_reason === 'Duplicate of CALL-001 (same feeder fault)');
  check('cancelled incident shows call Rejected with reason', stateOf('CALL-009')?.state_reason === 'Incident cancelled (false alarm)');
  check('GET /calls row shape', ['id', 'customer', 'phone', 'address', 'category', 'status', 'linked_id', 'ts', 'area',
    'reject_reason', 'rejected_at', 'rejected_by', 'state', 'state_reason', 'incident_status', 'crew_id'].every((k) => k in seededCalls[0]));
  check('seed has Premium-VIP calls and every category', ['Normal', 'Critical', 'Premium-VIP', 'Medical'].every((c) => seededCalls.some((x) => x.category === c)));
  const scadaOutages = (await j('GET', '/incidents')).body.filter((i) => i.source === 'SCADA');
  check('seed has SCADA outages for the Outages tab', scadaOutages.length >= 4 && scadaOutages.every((i) => i.substation), `(${scadaOutages.length})`);

  const ind = await j('GET', '/indicators');
  check('indicators computed', ind.body.saidi > 0 && ind.body.caidi < 100,
    `saidi=${ind.body.saidi} saifi=${ind.body.saifi} caidi=${ind.body.caidi}`);

  const bad = await j('PATCH', '/incidents/INC-2026-000003/status', { status: 'closed' });
  check('state machine rejects open→closed', bad.status === 409, `(${bad.status})`);

  const good = await j('PATCH', '/incidents/INC-2026-000003/status', { status: 'dispatched' });
  check('state machine allows open→dispatched', good.body.status === 'dispatched');

  const created = await j('POST', '/incidents', { zone: 'Test Zone', severity: 'high', cause: 'Test', feeder: 'FDR-X' });
  check('manual incident create (FR-OMS-002)', created.status === 201 && /INC-2026-/.test(created.body.id), created.body.id);

  const asg = await j('POST', '/incidents/INC-2026-000006/assign', { crewId: 'C004', priority: 'Urgent' });
  check('dispatch assigns crew + creates job', asg.body.crew.status === 'in_transit' && !!asg.body.job);

  const jobId = asg.body.job.id;
  const mob = await j('PATCH', `/mobile/jobs/${jobId}/status`, { status: 'On Site', lat: 30.1, lon: 78.2 });
  check('mobile status update accepted', mob.body.status === 'On Site');
  const incAfter = await j('GET', '/incidents/INC-2026-000006');
  check('mobile On Site flips incident → in_progress', incAfter.body.status === 'in_progress', incAfter.body.status);

  // Pending sync: an update queued offline 10 min ago arrives after a newer one.
  // OMS-03: it is answered 200 { applied:false } (so the phone's queue drops
  // it), must not roll the status back, and the dispatcher sees it on the
  // incident timeline with its real time instead of in the job history.
  const tenMinAgo = new Date(Date.now() - 10 * 60000).toISOString();
  const late = await j('PATCH', `/mobile/jobs/${jobId}/status`, { status: 'En Route', ts: tenMinAgo, sentAt: new Date().toISOString() });
  check('late queued update accepted', late.status === 200, `(${late.status})`);
  check('late queued update does not roll status back', late.body.status === 'On Site' && late.body.applied === false, late.body.status);
  const lateEv = (await j('GET', '/incidents/INC-2026-000006')).body.events.find((e) => /late update from crew not applied/.test(e.note));
  check('late queued update shown on the timeline with its real time',
    !!lateEv && lateEv.note.includes('En Route') && Math.abs(new Date(lateEv.note.match(/made (\S+)\)/)[1]) - new Date(tenMinAgo)) < 5000, lateEv?.note);

  const ack = await j('POST', '/alarms/ack-all');
  check('ack-all clears unacked alarms', ack.body.every(a => a.ack === 1));

  const tcs = await j('POST', '/calls/CALL-002/to-incident');
  check('trouble call → incident (FR-OMS-005)', tcs.status === 201);

  // ---- OMS-02 trouble calls: log, validate, reject, promote ----
  const areas = (await j('GET', '/calls/areas')).body;
  check('GET /calls/areas returns {value,label} from the real substation list',
    areas.length > 0 && areas.every((a) => a.value && a.label) && areas.some((a) => a.value === '33/11 kV BHOOPATWALA S/s' && a.label === 'BHOOPATWALA'), `(${areas.length})`);
  const AREA = '33/11 kV BHOOPATWALA S/s';
  const mk = (category, extra = {}) => j('POST', '/calls', { customer: 'Test Cust', phone: '9000000000', address: '1 Test Rd', category, area: AREA, ...extra });
  const made = {};
  for (const cat of ['Normal', 'Critical', 'Premium-VIP', 'Medical']) {
    made[cat] = await mk(cat);
    check(`POST /calls accepts category ${cat}`, made[cat].status === 201 && made[cat].body.category === cat && made[cat].body.area === AREA && made[cat].body.status === 'unassigned');
  }
  check('POST /calls rejects an unknown category (400)', (await mk('Urgent')).status === 400);
  check('POST /calls rejects a missing field (400)', (await j('POST', '/calls', { customer: 'x', phone: '1', category: 'Normal' })).status === 400);
  check('POST /calls rejects an unknown area (400)', (await mk('Normal', { area: 'Nowhere S/s' })).status === 400);
  const noArea = await mk('Normal', { area: undefined });
  check('POST /calls area is optional', noArea.status === 201 && noArea.body.area === null);

  const rj = (id, body) => j('POST', `/calls/${id}/reject`, body);
  check('reject needs a reason (400)', (await rj(made.Normal.body.id, {})).status === 400);
  check('reject reason too short (400)', (await rj(made.Normal.body.id, { reason: 'x' })).status === 400);
  check('reject reason too long (400)', (await rj(made.Normal.body.id, { reason: 'x'.repeat(501) })).status === 400);
  check('a call linked to an incident cannot be rejected (409)', (await rj('CALL-001', { reason: 'not valid' })).status === 409);
  check('reject unknown call (404)', (await rj('CALL-NOPE', { reason: 'not valid' })).status === 404);
  const rejected = await rj(made.Normal.body.id, { reason: 'Caller hung up, no fault' });
  check('reject sets status + reject_* columns', rejected.status === 200 && rejected.body.status === 'rejected'
    && rejected.body.reject_reason === 'Caller hung up, no fault' && !!rejected.body.rejected_at && !!rejected.body.rejected_by);
  check('rejecting twice is refused (409)', (await rj(made.Normal.body.id, { reason: 'again please' })).status === 409);
  const afterReject = (await j('GET', '/calls')).body.find((c) => c.id === made.Normal.body.id);
  check('rejected call is displayed as Rejected with its reason', afterReject.state === 'Rejected' && afterReject.state_reason === 'Caller hung up, no fault');

  const expectSev = { 'Premium-VIP': 'high', Critical: 'critical', Medical: 'critical' };
  for (const [cat, sev] of Object.entries(expectSev)) {
    const p = await j('POST', `/calls/${made[cat].body.id}/to-incident`);
    check(`promote ${cat} → severity ${sev}, area copied to incident.substation`, p.status === 201 && p.body.severity === sev && p.body.substation === AREA, `(${p.body.severity}, ${p.body.substation})`);
  }
  const pn = await j('POST', `/calls/${noArea.body.id}/to-incident`);
  check('promote Normal → severity medium; no area stays null', pn.status === 201 && pn.body.severity === 'medium' && pn.body.substation === null);
  const afterPromote = (await j('GET', '/calls')).body.find((c) => c.id === made.Medical.body.id);
  check('promoted call is displayed as Incident', afterPromote.state === 'Incident' && afterPromote.linked_id.startsWith('INC-'), afterPromote.state);

  // role guards: a second app instance whose user has none of the allowed roles
  const app2 = express();
  app2.use(express.json());
  app2.use((req, res, next) => { req.user = { username: 'crew-user', roles: ['field_crew_coordinator'] }; next(); });
  app2.use('/api', api);
  // OS-assigned port: a fixed PORT+1 could collide with another test run on this machine
  const server2 = await new Promise((r) => { const sv = app2.listen(0, '127.0.0.1', () => r(sv)); });
  const port2 = server2.address().port;
  const j2 = async (m, p, b) => {
    const r = await fetch(`http://127.0.0.1:${port2}/api` + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    return r.status;
  };
  check('POST /calls is 403 without a permitted role', await j2('POST', '/calls', { customer: 'x', phone: '1', address: 'a', category: 'Normal' }) === 403);
  check('POST /calls/:id/reject is 403 without a permitted role', await j2('POST', '/calls/CALL-006/reject', { reason: 'not valid' }) === 403);
  check('POST /calls/:id/to-incident is 403 without a permitted role', await j2('POST', '/calls/CALL-006/to-incident') === 403);
  check('GET /calls stays readable without those roles', await j2('GET', '/calls') === 200);
  check('POST /alarms/:id/ack is 403 for a crew role', await j2('POST', '/alarms/ALM-001/ack') === 403);
  check('POST /alarms/ack-all is 403 for a crew role', await j2('POST', '/alarms/ack-all') === 403);
  check('GET /alarms stays readable for a crew role', await j2('GET', '/alarms') === 200);
  check('POST /scada/fault is 403 for a crew role (OMS-02)', await j2('POST', '/scada/fault', { tag: 'X.Y.CB1.TRIP' }) === 403);
  server2.close();
  const savedSimFlag = process.env.ENABLE_SIMULATORS;
  delete process.env.ENABLE_SIMULATORS;
  const simOff = await j('POST', '/scada/simulate', { tag: 'X.Y.CB1.TRIP', event: 'trip' });
  check('POST /scada/simulate is 404 without ENABLE_SIMULATORS, even for system_admin', simOff.status === 404);
  if (savedSimFlag !== undefined) process.env.ENABLE_SIMULATORS = savedSimFlag;

  // Phase 1 tail — Redis read-through cache on /indicators
  const first = await j('GET', '/indicators');
  const second = await j('GET', '/indicators');
  check('indicators cache-hit returns consistent payload', JSON.stringify(first.body) === JSON.stringify(second.body));
  check(`redis connected (${isRedisConnected() ? 'live' : 'unavailable — degraded mode, cache no-ops'})`, true);

  // ---- Phase 2 — SCADA auto-detection, dedup, severity ----
  _resetDedupState();
  const beforeCount = (await j('GET', '/incidents')).body.length;

  // 1) A CRITICAL SCADA trip auto-creates an incident (FR-OMS-001)
  const r1 = await handleScadaEvent({ tag: 'DEHRA.FDR7.CB1.TRIP', condition: 'CRITICAL', limit_val: 'TRIP', customers: 1200 });
  const afterOne = (await j('GET', '/incidents')).body.length;
  check('SCADA CRITICAL auto-creates incident (FR-OMS-001)', !!r1 && r1.deduplicated === false && afterOne === beforeCount + 1, r1 && r1.incidentId);

  // 2) Severity escalates to critical for a high-customer trip (FR-OMS-004)
  const autoInc = (await j('GET', `/incidents/${r1.incidentId}`)).body;
  check('SCADA severity classified critical (FR-OMS-004)', autoInc.severity === 'critical' && autoInc.source === 'SCADA', autoInc.severity);
  check('a real customer count on the event wins over the estimate', autoInc.customers === 1200 && autoInc.prediction?.customers_source === 'event' && autoInc.prediction?.method === 'none',
    `${autoInc.customers}, ${autoInc.prediction?.customers_source}, ${autoInc.prediction?.method}`);

  // 3) A second fault on the same feeder within the window is deduplicated (FR-OMS-003)
  const r2 = await handleScadaEvent({ tag: 'DEHRA.FDR7.RELAY2.OC', condition: 'MAJOR', customers: 900 });
  const afterTwo = (await j('GET', '/incidents')).body.length;
  check('SCADA duplicate on same asset deduplicated (FR-OMS-003)', r2 && r2.deduplicated === true && afterTwo === afterOne, `same→${r2 && r2.incidentId}`);

  // 3b) A SCADA confirmation on a customer-reported-only incident should
  // upgrade its severity if SCADA classifies it higher, and log a real
  // "confirmed" event -- not treat it as just another duplicate report.
  _resetDedupState();
  const custInc = await repo.createIncident({
    id: await repo.nextIncidentId(), type: 'Power Outage', severity: 'medium', status: 'open',
    zone: 'TESTSUB', feeder: null, substation: 'TESTSUB', customers: 1, cause: 'No Supply',
    lat: null, lon: null, crew_id: null, opened_at: new Date().toISOString(),
    ert: null, sla_due_at: new Date(Date.now() + 180 * 60000).toISOString(), source: 'Customer',
  });
  const r3b = await handleScadaEvent({ tag: 'TESTSUB.FDR9.CB1.TRIP', condition: 'CRITICAL', customers: 1500 });
  const upgraded = await repo.incident(custInc.id);
  const events3b = await repo.incidentEvents(custInc.id);
  const hasConfirmedEvent = events3b.some((e) => e.kind === 'confirmed');
  check('SCADA confirmation upgrades a customer-reported incident\'s severity',
    r3b && r3b.deduplicated === true && upgraded.severity === 'critical' && hasConfirmedEvent,
    `${upgraded.severity}, confirmed event: ${hasConfirmedEvent}`);

  // 4) A MINOR alarm does NOT create an outage
  _resetDedupState();
  const before4 = (await j('GET', '/incidents')).body.length;
  const r4 = await handleScadaEvent({ tag: 'RK01.SE02.LOAD', condition: 'MINOR', customers: 50 });
  const after4 = (await j('GET', '/incidents')).body.length;
  check('SCADA MINOR does not open an outage', r4 === null && after4 === before4);

  // 5) The originating alarm row gets linked to the incident it triggered (P2.5 —
  //    this is what lets the control-room Alarms table show "this alarm → that incident")
  _resetDedupState();
  const scadaAlarm = { id: 'ALM-linktest', tag: 'MAYA.FDR2.CB1.TRIP', condition: 'CRITICAL', limit_val: 'TRIP', priority: 1, message: 'test', ts: new Date().toISOString(), ack: 0 };
  await repo.createAlarm(scadaAlarm);
  const r5 = await handleScadaEvent({ ...scadaAlarm, customers: 700 });
  const linkedAlarm = (await j('GET', '/alarms')).body.find(a => a.id === 'ALM-linktest');
  check('alarm row linked to the incident it auto-created (P2.5)', !!r5 && linkedAlarm && linkedAlarm.incident_id === r5.incidentId, linkedAlarm && linkedAlarm.incident_id);

  // ---- Phase 2 — restoration command publisher (INT-002) ----
  _resetPublishedState();
  const resolvable = await j('POST', '/incidents', { zone: 'Restore Test', severity: 'high', cause: 'Test', feeder: 'FDR-RESTORE' });
  const rid = resolvable.body.id;
  // walk the incident through the lifecycle to a resolvable state, then resolve it
  await j('PATCH', `/incidents/${rid}/status`, { status: 'dispatched' });
  await j('PATCH', `/incidents/${rid}/status`, { status: 'in_progress' });
  await j('PATCH', `/incidents/${rid}/status`, { status: 'pending' });
  const resolvedInc = (await j('PATCH', `/incidents/${rid}/status`, { status: 'resolved' })).body;

  // The publisher sends to this app's mock DMS (/api/dms/restore), which is a simulator: on only with
  // ENABLE_SIMULATORS=true, 404 otherwise (as in production).
  const simFlagBeforeDms = process.env.ENABLE_SIMULATORS;
  delete process.env.ENABLE_SIMULATORS;
  check('mock DMS /dms/restore is 404 without ENABLE_SIMULATORS',
    (await j('POST', '/dms/restore', { idempotencyKey: 'selftest-off', incidentId: rid })).status === 404);
  process.env.ENABLE_SIMULATORS = 'true';
  const pub1 = await publishRestoration(resolvedInc);
  check('restoration command published to DMS on resolve (INT-002)', pub1.skipped === false && pub1.response?.accepted === true, JSON.stringify(pub1.response));

  const pub2 = await publishRestoration(resolvedInc);
  check('restoration command is idempotent — no duplicate send', pub2.skipped === true);
  if (simFlagBeforeDms === undefined) delete process.env.ENABLE_SIMULATORS; else process.env.ENABLE_SIMULATORS = simFlagBeforeDms;
  check('operator resolve sets resolved_at', !!resolvedInc.resolved_at && !resolvedInc.restored_by);

  // ---- Phase 2 — P2.2 DNP3-over-IP protocol adapter (INT-003) ----
  // Link layer correctness, independent of any network/hardware:
  const crcOk = dnp3Internal.crc16dnp(Buffer.from('123456789', 'ascii')) === 0xea82;
  check('DNP3 CRC-16/DNP matches the standard test vector', crcOk);

  const sampleUserData = Buffer.from([0xC0, 0x81, 0x00, 0x00, 0x02, 0x01, 0x17, 0x01, 0x07, 0x81]);
  const builtFrame = dnp3Internal.buildFrame({ control: 0x44, dest: 1, src: 1024, userData: sampleUserData });
  const parsedFrame = dnp3Internal.parseFrame(builtFrame);
  check('DNP3 link-layer frame round-trips correctly', !!parsedFrame && Buffer.compare(parsedFrame.userData, sampleUserData) === 0);

  const corruptedFrame = Buffer.from(builtFrame); corruptedFrame[15] ^= 0xFF;
  check('DNP3 corrupted frame is rejected by CRC check', dnp3Internal.parseFrame(corruptedFrame) === null);

  // End-to-end: real TCP socket, real framing, simulated outstation reports a
  // trip, master decodes it, and it flows through the SAME auto-detection
  // pipeline as every other alarm source (P2.1/P2.3) — proving the adapter's
  // integration seam, not just its byte-level correctness.
  _resetDedupState();
  const outstation = new Dnp3TestOutstation({ port: 20101 });
  await outstation.listen();
  const master = new Dnp3Master({
    host: '127.0.0.1', port: 20101, substation: 'DNP3TEST', feeder: 'FDR1',
    pointMap: { 7: { tag: 'DNP3TEST.FDR1.CB1.TRIP', description: 'Test breaker 1' } },
  });
  const beforeDnp3 = (await j('GET', '/incidents')).body.length;
  await master.connect();
  outstation.triggerTrip(7);
  master.requestBinaryInputEvents();
  await new Promise((r) => setTimeout(r, 400)); // let the async bus→scada.js pipeline finish
  const afterDnp3 = (await j('GET', '/incidents')).body.length;
  const dnp3Incidents = (await j('GET', '/incidents')).body.filter(i => i.cause && i.cause.includes('DNP3TEST'));
  check('DNP3 trip over real TCP auto-creates an incident via the existing pipeline (P2.2)',
    afterDnp3 === beforeDnp3 + 1 && dnp3Incidents.length === 1, dnp3Incidents[0] && dnp3Incidents[0].id);
  outstation.triggerReclose(7);
  master.requestBinaryInputEvents();
  await new Promise((r) => setTimeout(r, 400));
  const dnp3After = dnp3Incidents[0] && await repo.incident(dnp3Incidents[0].id);
  check('DNP3 point back to closed = reclose, restores the incident (OMS-02)', dnp3After?.status === 'closed' && dnp3After?.momentary === true, dnp3After?.status);
  master.close();
  await outstation.close();

  // Crew trail: the dashboard draws this. A long window must keep the NEWEST points.
  {
    // seed --force keeps crew_locations, so an earlier run's points would
    // still be inside this window: remove this test's own rows first.
    await db.none("DELETE FROM crew_locations WHERE id LIKE 'selftest-trail-%'");
    const t0 = Date.now() - 50 * 60 * 1000;
    const pts = [0, 1, 2, 3, 4].map((k) => ({ id: `selftest-trail-${k}-${t0}`, lat: 30.0 + k * 0.001, lon: 78.0 + k * 0.001, accuracy: 8, recordedAt: t0 + k * 10 * 60 * 1000 }));
    const up = await j('POST', '/mobile/crews/C006/locations', { points: pts });
    check('trail: GPS batch stored', up.status === 200 && up.body.inserted === 5, JSON.stringify(up.body));
    const from = new Date(t0 - 60000).toISOString(), to = new Date().toISOString();
    const all = await j('GET', `/mobile/crews/C006/track?from=${from}&to=${to}`);
    check('trail: returns every point oldest -> newest, with received_at',
      Array.isArray(all.body) && all.body.length === 5 && all.body.every((p, i, a) => !i || new Date(p.recorded_at) >= new Date(a[i - 1].recorded_at)) && all.body.every((p) => p.received_at),
      all.body.length);
    const last2 = await j('GET', `/mobile/crews/C006/track?from=${from}&to=${to}&limit=2`);
    check('trail: ?limit keeps the NEWEST points (still oldest -> newest)',
      last2.body.length === 2 && Math.abs(last2.body[1].lat - 30.004) < 1e-9 && Math.abs(last2.body[0].lat - 30.003) < 1e-9,
      JSON.stringify(last2.body.map((p) => p.lat)));
  }
  // ==== OMS-02 SCADA trip handling + OMS-04 MAIFI ====
  const trip = (tag, feeder, extra = {}) => handleScadaEvent({ tag, condition: 'CRITICAL', limit_val: 'TRIP', feeder, substation: substationForFeeder(feeder), ...extra });
  const reclose = (tag) => handleScadaEvent({ tag, event: 'reclose', condition: 'NORMAL', limit_val: 'CLOSED' });
  const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

  const illegal = await j('POST', '/incidents', { zone: 'Lifecycle Test', severity: 'high', cause: 'Test', feeder: 'FDR-LC' });
  check('PATCH /status open→resolved is still 409 for operators (SCADA bypass is internal only)',
    (await j('PATCH', `/incidents/${illegal.body.id}/status`, { status: 'resolved' })).status === 409);

  const alloc = feederAllocations();
  const allocSum = alloc.reduce((s, f) => s + f.customers, 0);
  check('kVA-share customer estimates over all feeders sum to CUSTOMERS_SERVED', Math.abs(allocSum - customersServed()) <= alloc.length, `${allocSum} vs ${customersServed()} over ${alloc.length} feeders`);

  // 1) trip -> incident with a feeder-level prediction
  _resetDedupState();
  const tp = await trip('JWL3.FDRB.CB1.TRIP', 'UPCL-JP-B');
  const tpInc = await repo.incident(tp.incidentId);
  const jpFeeder = alloc.find((f) => f.feeder === 'UPCL-JP-B');
  const tpEvents = await repo.incidentEvents(tp.incidentId);
  check('trip creates an incident with a feeder-level downstream prediction',
    tp.deduplicated === false && tpInc.prediction?.method === 'feeder' && tpInc.prediction.transformers > 0
      && tpInc.prediction.customers_estimate === jpFeeder.customers && /feeder-level/.test(tpInc.prediction.basis),
    `${tpInc.prediction?.transformers} DTs, ~${tpInc.prediction?.customers_estimate} customers`);
  check('no event count: incident.customers takes the estimate (customers_source=estimated)', tpInc.customers === jpFeeder.customers && tpInc.prediction.customers_source === 'estimated');
  check('trip records trip_tag/open_trip_tags and a prediction timeline event',
    tpInc.trip_tag === 'JWL3.FDRB.CB1.TRIP' && JSON.stringify(tpInc.open_trip_tags) === '["JWL3.FDRB.CB1.TRIP"]' && tpEvents.some((e) => e.kind === 'predicted' && /Predicted downstream/.test(e.note)));
  const tpDup = await trip('JWL3.FDRB.CB1.TRIP', 'UPCL-JP-B');
  check('duplicate trip inside 60 s still dedups, tag not doubled', tpDup.deduplicated === true && tpDup.incidentId === tp.incidentId
    && (await repo.incident(tp.incidentId)).open_trip_tags.length === 1);

  // 2) reclose inside MOMENTARY_MAX_MIN -> momentary, auto-closed
  const rc = await reclose('JWL3.FDRB.CB1.TRIP');
  const tpClosed = await repo.incident(tp.incidentId);
  check('reclose within 5 min → momentary, auto-closed, restored_by SCADA',
    rc.restored.length === 1 && tpClosed.status === 'closed' && tpClosed.momentary === true && tpClosed.restored_by === 'SCADA' && !!tpClosed.resolved_at, tpClosed.status);
  const indM = computeIndices([tpClosed]);
  check('momentary incident is in MAIFI, not in SAIFI/SAIDI', indM.saifi === 0 && indM.saidi === 0 && indM.maifi === +(tpClosed.customers / customersServed()).toFixed(3) && indM.maifi > 0, `maifi=${indM.maifi}`);
  check('second reclose of the same tag is a no-op', (await reclose('JWL3.FDRB.CB1.TRIP')).restored.length === 0);

  // 3) two devices on one feeder: restore only after both reclose
  _resetDedupState();
  const d1 = await trip('JWL2.FDRA.CB1.TRIP', 'UPCL-JL-A');
  const d2 = await trip('JWL2.FDRA.REC2.TRIP', 'UPCL-JL-A');
  check('second device on the same feeder merges into the incident with both tags open',
    d2.incidentId === d1.incidentId && (await repo.incident(d1.incidentId)).open_trip_tags.length === 2);
  await reclose('JWL2.FDRA.CB1.TRIP');
  const half = await repo.incident(d1.incidentId);
  check('one of two devices reclosed → incident stays open', half.status === 'open' && JSON.stringify(half.open_trip_tags) === '["JWL2.FDRA.REC2.TRIP"]', half.status);
  await reclose('JWL2.FDRA.REC2.TRIP');
  check('both devices reclosed → incident restored', (await repo.incident(d1.incidentId)).status === 'closed');

  // 4) a trip merged into a customer-reported incident restores it on reclose
  _resetDedupState();
  const anSub = substationForFeeder('UPCL-AN-B');
  const custOnly = await repo.createIncident({
    id: await repo.nextIncidentId(), type: 'Power Outage', severity: 'high', status: 'open', zone: 'Arya Nagar', feeder: null,
    substation: anSub, customers: 3, cause: 'No Supply', lat: null, lon: null, crew_id: null, opened_at: new Date().toISOString(),
    ert: null, sla_due_at: null, source: 'Customer',
  });
  const merged = await trip('ARYA.FDRB.CB1.TRIP', 'UPCL-AN-B');
  const mergedInc = await repo.incident(custOnly.id);
  check('trip at the same substation merges into the customer-reported incident and records its tag',
    merged.incidentId === custOnly.id && mergedInc.open_trip_tags.includes('ARYA.FDRB.CB1.TRIP') && mergedInc.prediction?.method === 'feeder');
  await reclose('ARYA.FDRB.CB1.TRIP');
  const custRestored = await repo.incident(custOnly.id);
  check('reclose restores the merged customer-reported incident', custRestored.status === 'closed' && custRestored.restored_by === 'SCADA', custRestored.status);

  // 5) sustained: restored after > 5 min, with a crew already assigned
  _resetDedupState();
  const sus = await trip('LALJ.FDRA.CB1.TRIP', 'UPCL-LW-A');
  const susAsg = await j('POST', `/incidents/${sus.incidentId}/assign`, { crewId: 'C005', priority: 'Normal' });
  const jobBefore = susAsg.body.job;
  await repo.updateIncident(sus.incidentId, { opened_at: minutesAgo(12) });
  await reclose('LALJ.FDRA.CB1.TRIP');
  const susInc = await repo.incident(sus.incidentId);
  const susEvents = await repo.incidentEvents(sus.incidentId);
  check('restore after > 5 min → sustained: resolved, restored_by SCADA, resolved_at set, not momentary',
    susInc.status === 'resolved' && susInc.restored_by === 'SCADA' && !!susInc.resolved_at && susInc.momentary === false, susInc.status);
  check('crew assigned: resolved anyway, timeline asks to confirm crew, job untouched',
    susEvents.some((e) => e.note === `Restored by SCADA while crew C005 assigned - confirm whether the crew is still needed`)
      && (await repo.jobs()).find((x) => x.id === jobBefore.id)?.status === jobBefore.status);
  const indS = computeIndices([susInc]);
  const susMin = (new Date(susInc.resolved_at) - new Date(susInc.opened_at)) / 60000;
  check('sustained incident counts in SAIFI/SAIDI using resolved_at, not in MAIFI',
    indS.maifi === 0 && indS.saifi === +(susInc.customers / customersServed()).toFixed(3) && indS.saidi === +(susInc.customers * susMin / customersServed()).toFixed(2),
    `saifi=${indS.saifi} saidi=${indS.saidi} (${susMin.toFixed(1)} min)`);
  const dmsSkip = await publishRestoration(susInc);
  check('no DMS restoration command for a SCADA-restored incident', dmsSkip.skipped === true && dmsSkip.reason === 'restored by SCADA');

  // 6) hand-worked IEEE 1366 example (shown in the PR): 18,500 customers served
  //    momentary A: 556 customers, momentary B: 191  -> MAIFI = 747 / 18500 = 0.040
  //    sustained C: 471 customers for 30 min        -> SAIFI = 471 / 18500 = 0.025
  //                                                     SAIDI = 471*30 / 18500 = 0.76 min, CAIDI = 30.0
  const t0 = '2026-10-01T10:00:00.000Z', t30 = '2026-10-01T10:30:00.000Z';
  const hand = computeIndices([
    { id: 'A', type: 'outage', severity: 'critical', status: 'closed', momentary: true, customers: 556, opened_at: t0, resolved_at: t0 },
    { id: 'B', type: 'outage', severity: 'critical', status: 'closed', momentary: true, customers: 191, opened_at: t0, resolved_at: t0 },
    { id: 'C', type: 'outage', severity: 'critical', status: 'resolved', momentary: false, customers: 471, opened_at: t0, resolved_at: t30 },
  ]);
  check('IEEE 1366 hand-worked example: MAIFI 0.040, SAIFI 0.025, SAIDI 0.76, CAIDI 30.0',
    customersServed() === 18500 && hand.maifi === 0.04 && hand.saifi === 0.025 && hand.saidi === 0.76 && hand.caidi === 30,
    `maifi=${hand.maifi} saifi=${hand.saifi} saidi=${hand.saidi} caidi=${hand.caidi}`);

  // 7) callbacks: linked calls + complaints, opt-outs, no phone, rejected, idempotent
  _resetDedupState();
  const cb = await trip('KNK3.FDRA.CB1.TRIP', 'UPCL-KI-A');
  const cbId = cb.incidentId;
  const mkCall = (id, phone, status = 'incident') => repo.createCall({ id, customer: id, phone, address: 'x', category: 'Normal', status, linked_id: cbId, ts: new Date().toISOString() });
  await mkCall('CALL-CB1', '9811100001');
  await mkCall('CALL-CB2', '9811100002');
  await repo.setOptOut('9811100002', 'sms');
  await mkCall('CALL-CB3', null);
  await mkCall('CALL-CB4', '9811100004', 'rejected');
  // Complaint phones need the pgcrypto migrations in db/migrations (not applied
  // by migrate()); on a database without them the complaint branch is skipped
  // and must not break the call callbacks.
  let complaintsReady = true;
  try {
    await repo.addComplaint({ qid: await repo.nextQueryId(), external_id: 'EXT-CB', customer: 'Complainant', phone: '9811100005', address: 'x',
      category: 'No Supply', lat: null, lon: null, dt_id: null, feeder: 'UPCL-KI-A', substation: substationForFeeder('UPCL-KI-A'), incident_id: cbId, action: 'merged', ts: new Date().toISOString() });
  } catch { complaintsReady = false; }
  await reclose('KNK3.FDRA.CB1.TRIP');
  const cbRows = await repo.callbacksForIncident(cbId);
  const st = (ref) => cbRows.find((n) => n.contact_ref === ref)?.status;
  const expectRows = complaintsReady ? 4 : 3, expectSent = complaintsReady ? 2 : 1;
  check(`callbacks: linked call${complaintsReady ? ' and complaint' : ''} called back, opted-out and no-phone recorded as skipped, rejected call excluded`
      + (complaintsReady ? '' : ' [complaint encryption not set up on this DB: complaint branch skipped]'),
    cbRows.length === expectRows && st('CALL-CB1') === 'logged' && st('CALL-CB2') === 'skipped-optout' && st('CALL-CB3') === 'skipped-no-contact'
      && !st('CALL-CB4') && cbRows.filter((n) => /^QRY-/.test(n.contact_ref) && n.status === 'logged').length === (complaintsReady ? 1 : 0),
    cbRows.map((n) => `${n.contact_ref}:${n.status}`).join(' '));
  check('callback rows never store the phone number in plaintext', cbRows.every((n) => !n.recipient || /^\*+\d{4}$/.test(n.recipient)) && !cbRows.some((n) => (n.recipient || '').includes('981110')));
  const cbNote = `Callback initiated to ${expectSent} customer${expectSent === 1 ? '' : 's'} (1 opted out, 1 no phone)`;
  check(`timeline: "${cbNote}"`, (await repo.incidentEvents(cbId)).some((e) => e.kind === 'callback' && e.note === cbNote));
  const again = await sendRestorationCallbacks(await repo.incident(cbId));
  check('callbacks are idempotent per (incident, contact): a retry sends nothing new',
    again.sent === 0 && again.already === expectRows && (await repo.callbacksForIncident(cbId)).length === expectRows);
  const cbCalls = (await j('GET', '/calls')).body;
  check('GET /calls shows callback_at only for calls actually called back',
    !!cbCalls.find((c) => c.id === 'CALL-CB1')?.callback_at && !cbCalls.find((c) => c.id === 'CALL-CB2')?.callback_at);

  // 7b) a supply complaint arriving AFTER a SCADA trip joins the SCADA ticket
  const scadaCand = { id: 'X', source: 'SCADA', type: 'outage', cause: 'SCADA CRITICAL on A.B.CB1.TRIP' };
  check('complaint matching: No Supply joins a SCADA outage ticket', pickIncident([scadaCand], 'No Supply') === scadaCand);
  check('complaint matching: Wire Down / Meter still do not join a SCADA outage ticket',
    pickIncident([scadaCand], 'Wire Down') === null && pickIncident([scadaCand], 'Meter') === null);
  _resetDedupState();
  const lp = await trip('LALT.FDRA.CB1.TRIP', 'UPCL-LP-A');
  const lpBefore = await repo.incident(lp.incidentId);
  const lpDt = distTx.find((d) => d.feeder === 'UPCL-LP-A');
  const openedBefore = (await j('GET', '/incidents')).body.length;
  // The complaint row itself needs the pgcrypto migrations (db/migrations); without
  // them the route fails AFTER the merge decision, so check the incident, not the status.
  await fetch(base + '/complaints', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ externalId: 'EXT-LP', customer: 'Laltaro caller', phone: '9811100077', category: 'No Supply', lat: lpDt.lat, lon: lpDt.lon }) }).catch(() => {});
  const lpAfter = await repo.incident(lp.incidentId);
  check('end to end: complaint after a SCADA trip merges into the SCADA ticket, no second ticket',
    (await repo.incidentEvents(lp.incidentId)).some((e) => e.kind === 'complaint' && /EXT-LP/.test(e.note))
      && lpAfter.customers === lpBefore.customers + 1 && (await j('GET', '/incidents')).body.length === openedBefore,
    `${lpBefore.customers} -> ${lpAfter.customers}`);

  // 8) the FAT hook end to end: /scada/simulate -> bus -> same handler
  process.env.ENABLE_SIMULATORS = 'true';
  _resetDedupState();
  const simTrip = await j('POST', '/scada/simulate', { tag: 'BHEL2.FDRB.CB1.TRIP', event: 'trip', feeder: 'UPCL-BS-B' });
  await new Promise((r) => setTimeout(r, 400));
  const simInc = (await j('GET', '/incidents')).body.find((i) => i.trip_tag === 'BHEL2.FDRB.CB1.TRIP');
  check('POST /scada/simulate trip (flag on, admin) → SCADA incident with prediction at the right substation',
    simTrip.status === 202 && simInc?.source === 'SCADA' && simInc?.prediction?.method === 'feeder' && simInc?.substation === substationForFeeder('UPCL-BS-B'), simInc?.id);
  const simRe = await j('POST', '/scada/simulate', { tag: 'BHEL2.FDRB.CB1.TRIP', event: 'reclose' });
  await new Promise((r) => setTimeout(r, 400));
  const simAfter = simInc && await repo.incident(simInc.id);
  check('POST /scada/simulate reclose → momentary auto-close', simRe.status === 202 && simAfter?.status === 'closed' && simAfter?.momentary === true, simAfter?.status);
  check('POST /scada/simulate rejects an unknown event (400)', (await j('POST', '/scada/simulate', { tag: 'X.Y', event: 'blink' })).status === 400);
  check('POST /scada/fault still ingests for system_admin (202)', (await j('POST', '/scada/fault', { tag: 'ZZ.FDR1.CB1.MINOR', condition: 'MINOR' })).status === 202);
  if (savedSimFlag === undefined) delete process.env.ENABLE_SIMULATORS; else process.env.ENABLE_SIMULATORS = savedSimFlag;

  // ---- OMS-05: a SCADA event naming its tripped equipment by mRID ----
  // Needs PostGIS and network.* (a separate migration, applied here when
  // missing). Test equipment lives under its own substation/feeder names so
  // no seeded incident can absorb these events through dedup.
  const postgis = await db.oneOrNone("SELECT 1 FROM pg_extension WHERE extname = 'postgis'");
  if (!postgis) {
    check('equipment link (OMS-05) skipped: no PostGIS on this database', true);
  } else {
    if (!(await db.one("SELECT to_regclass('network.conducting_equipment') IS NOT NULL AS ok")).ok) {
      await db.none(readFileSync(new URL('../../db/migrations/network_topology_schema.sql', import.meta.url), 'utf8'));
    }
    await migrate(); // adds incidents_tripped_equipment_id_fkey now that network.* exists
    // A re-run on the same database starts clean: earlier runs' test incidents are closed.
    await db.none("UPDATE incidents SET status = 'closed' WHERE substation LIKE 'SELFTEST EQ%' OR zone LIKE 'SELFTEST%'");
    const addEquipment = async (sub, feeder, mrid, lat, lon) => {
      await db.none(`INSERT INTO network.substations (cim_mrid, name, code) VALUES ($1, $1, $1) ON CONFLICT (cim_mrid) DO NOTHING`, [sub]);
      await db.none(`INSERT INTO network.feeders (cim_mrid, name, code, substation_id)
        VALUES ($1, $1, $1, (SELECT id FROM network.substations WHERE cim_mrid = $2)) ON CONFLICT (cim_mrid) DO NOTHING`, [feeder, sub]);
      await db.none(`INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, feeder_id, geog)
        VALUES ($1, 'Breaker', 'Test CB', (SELECT id FROM network.feeders WHERE cim_mrid = $2),
          ${lat == null ? 'NULL' : 'public.ST_SetSRID(public.ST_MakePoint($4, $3), 4326)::public.geography'})
        ON CONFLICT (cim_mrid) DO NOTHING`, [mrid, feeder, lat, lon]);
      return db.one('SELECT id FROM network.conducting_equipment WHERE cim_mrid = $1', [mrid]);
    };
    const eq1 = await addEquipment('SELFTEST EQ1 S/s', 'SELFTEST-EQ1-A', 'SELFTEST:CB-EQ1', 29.95, 78.16);
    const eq2 = await addEquipment('SELFTEST EQ2 S/s', 'SELFTEST-EQ2-A', 'SELFTEST:CB-EQ2', 29.96, 78.17);
    const eq3 = await addEquipment('SELFTEST EQ3 S/s', 'SELFTEST-EQ3-A', 'SELFTEST:CB-EQ3', null, null);
    _resetDedupState();
    const waitFor = async (fn) => { for (let i = 0; i < 40; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
    const byTag = (tag) => waitFor(() => db.oneOrNone(`SELECT * FROM incidents WHERE trip_tag = $1 OR open_trip_tags ? $1 ORDER BY opened_at DESC LIMIT 1`, [tag]));
    const sameSpot = (incId, table = 'incidents') => db.one(
      `SELECT public.ST_Distance(x.geog, ce.geog) AS m FROM ${table} x, network.conducting_equipment ce WHERE x.id = $1 AND ce.cim_mrid = 'SELFTEST:CB-EQ1'`, [incId]);

    // 1) /scada/fault WITH cim_mrid: the equipment wins over the event's own (deliberately wrong) lat/lon.
    const f1 = await j('POST', '/scada/fault', { tag: 'SELFTEST.EQ1.CB1.TRIP', cim_mrid: 'SELFTEST:CB-EQ1', lat: 10, lon: 10, customers: 300 });
    const i1 = f1.status === 202 && await byTag('SELFTEST.EQ1.CB1.TRIP');
    check('scada/fault with cim_mrid -> incident linked to that equipment', !!i1 && Number(i1.tripped_equipment_id) === Number(eq1.id), i1 && `${i1.id} -> ${i1.tripped_equipment_id}`);
    check('... its location is the equipment\'s own point, not the event\'s lat/lon',
      !!i1 && Math.abs(i1.lat - 29.95) < 1e-9 && Math.abs(i1.lon - 78.16) < 1e-9 && (await sameSpot(i1.id)).m < 0.01, i1 && `${i1.lat},${i1.lon}`);
    check('... feeder and substation from the equipment\'s network.* hierarchy',
      !!i1 && i1.feeder === 'SELFTEST-EQ1-A' && i1.substation === 'SELFTEST EQ1 S/s', i1 && `${i1.feeder} / ${i1.substation}`);
    check('... timeline names the tripped equipment',
      !!i1 && (await repo.incidentEvents(i1.id)).some((e) => e.note.startsWith('Tripped equipment: Breaker Test CB (SELFTEST:CB-EQ1)')));
    const a1 = i1 && await j('POST', `/incidents/${i1.id}/assign`, { crewId: 'C003' });
    const job1 = a1?.body?.job;
    check('a job for it carries the incident\'s geog', !!job1 && (await sameSpot(job1.id, 'jobs')).m < 0.01, job1?.id);

    // 2) Regression: WITHOUT cim_mrid nothing changes -- tag-parsed feeder/substation, no location, no link.
    const f2 = await j('POST', '/scada/fault', { tag: 'SELFTESTNO.FDRX.CB1.TRIP' });
    const i2 = f2.status === 202 && await byTag('SELFTESTNO.FDRX.CB1.TRIP');
    check('scada/fault without cim_mrid: exactly as before (tag hierarchy, no location, no link)',
      !!i2 && i2.feeder === 'SELFTESTNO.FDRX' && i2.substation === 'SELFTESTNO' && i2.lat == null && i2.lon == null
      && i2.geog == null && i2.tripped_equipment_id == null, i2 && `${i2.feeder} ${i2.lat} ${i2.tripped_equipment_id}`);
    const a2 = i2 && await j('POST', `/incidents/${i2.id}/assign`, { crewId: 'C005' });
    check('... and its job has no geog either', !!a2?.body?.job && (await db.one('SELECT geog FROM jobs WHERE id = $1', [a2.body.job.id])).geog == null);
    // GET /incidents/:id (the dashboard drawer) names the tripped equipment only when linked.
    const g1 = i1 && (await j('GET', `/incidents/${i1.id}`)).body;
    const g2 = i2 && (await j('GET', `/incidents/${i2.id}`)).body;
    check('GET /incidents/:id: tripped_equipment {name, cim_mrid} when linked, absent when not',
      g1?.tripped_equipment?.name === 'Test CB' && g1.tripped_equipment.cim_mrid === 'SELFTEST:CB-EQ1'
      && !!g2 && !('tripped_equipment' in g2), JSON.stringify(g1?.tripped_equipment));

    // 3) An mRID not in network.*: reported, and located as if no mRID had been sent.
    const f3 = await j('POST', '/scada/fault', { tag: 'SELFTESTUNK.FDRY.CB1.TRIP', cim_mrid: 'SELFTEST:NO-SUCH-DEVICE' });
    const i3 = f3.status === 202 && await byTag('SELFTESTUNK.FDRY.CB1.TRIP');
    check('unknown cim_mrid: no link, tag location, and the timeline says so',
      !!i3 && i3.tripped_equipment_id == null && i3.feeder === 'SELFTESTUNK.FDRY' && i3.geog == null
      && (await repo.incidentEvents(i3.id)).some((e) => e.note.startsWith('Equipment SELFTEST:NO-SUCH-DEVICE is not in the network model')));

    // 4) Equipment with no position: linked, but no invented point.
    const i4 = (await handleScadaEvent({ tag: 'SELFTESTPOS.X.CB1.TRIP', cim_mrid: 'SELFTEST:CB-EQ3', condition: 'CRITICAL' }))?.incidentId;
    const inc4 = i4 && await repo.incident(i4);
    check('equipment without a position: linked, no location invented',
      !!inc4 && Number(inc4.tripped_equipment_id) === Number(eq3.id) && inc4.lat == null && inc4.geog == null && inc4.substation === 'SELFTEST EQ3 S/s');

    // 5) A tag-only incident is linked when a later event on the same feeder names its equipment.
    const first = await handleScadaEvent({ tag: 'SELFTESTB.X.CB1.TRIP', feeder: 'SELFTEST-EQ2-A', substation: 'SELFTEST EQ2 S/s', condition: 'CRITICAL' });
    const before = first && await repo.incident(first.incidentId);
    const second = await handleScadaEvent({ tag: 'SELFTESTB.X.CB2.TRIP', cim_mrid: 'SELFTEST:CB-EQ2', condition: 'CRITICAL' });
    const after = first && await repo.incident(first.incidentId);
    check('a later event naming the equipment links the tag-only incident it joins',
      !!before && before.tripped_equipment_id == null && before.lat == null && second?.deduplicated === true && second.incidentId === first.incidentId
      && Number(after.tripped_equipment_id) === Number(eq2.id) && Math.abs(after.lat - 29.96) < 1e-9 && after.geog != null,
      after && `${after.tripped_equipment_id} ${after.lat},${after.lon}`);
  }

  // Error handling: a value Postgres refuses is the caller's mistake (400 with the reason), not a
  // 500, and the web app's error reports are accepted and checked.
  {
    const someInc = (await j('GET', '/incidents')).body.find((i) => i.status !== 'resolved') || inc.body[0];
    const nul = await j('POST', `/incidents/${someInc.id}/messages`, { body: 'note with a NUL \u0000 character' });
    check('a value Postgres refuses (NUL in text) is a 400 with the reason, not a 500',
      nul.status === 400 && nul.body.reason === 'invalid_value' && /NUL/.test(nul.body.error), `${nul.status} ${JSON.stringify(nul.body)}`);
    const ok = await j('POST', `/incidents/${someInc.id}/messages`, { body: 'normal note' });
    check('the same route still works with good input', ok.status === 201, `${ok.status}`);
    const sent = await j('POST', '/web-errors', { errors: [{ where: 'incidents:render', message: 'TypeError: x is undefined', stack: 'at A', platform: 'web', count: 2 }] });
    check('POST /web-errors accepts a web app error report', sent.status === 200 && sent.body.stored === 1, `${sent.status} ${JSON.stringify(sent.body)}`);
    const badReport = await j('POST', '/web-errors', { errors: 'nope' });
    check('POST /web-errors refuses a malformed report with 400', badReport.status === 400, `${badReport.status}`);
  }

  console.log('\n  OMS backend self-test\n  ' + '-'.repeat(40));
  results.forEach(([s, n, e]) => console.log(`  [${s}] ${n} ${e}`));
  const fails = results.filter(r => r[0] === 'FAIL').length;
  console.log('  ' + '-'.repeat(40));
  console.log(`  ${results.length - fails}/${results.length} passed\n`);
  server.close();
  process.exit(fails ? 1 : 0);
});