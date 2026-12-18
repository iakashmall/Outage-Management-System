import { Router } from 'express';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { repo } from '../infra/repo.js';
import { sendCachedList, clearListCache } from '../infra/listCache.js';
import { requireRole } from './auth.js';
import { bus, TOPICS } from '../domain/bus.js';     
import { canTransition, nextStates, LABELS } from '../domain/lifecycle.js';
import { computeIndices, computePlannedIndices, computeMTTR, computeSLACompliance, computeCrewProductivity, computeOutageFrequency } from '../domain/indices.js';
import { buildCsv, buildPdf } from '../domain/reports.js';
import { REPORTS, buildStandardReport, standardReportCsv } from '../domain/standardReports.js';
import { DAILY_REPORTS, buildDailyReport, istDay } from '../domain/dailyReports.js';
import { registerRepo } from '../infra/feederRegister.js';
import { dailyReportXlsx, dailyReportFileName } from '../infra/dailyReportXlsx.js';
import { fieldList, OPS, runReport, reportCsv, feederSummaries, validateSpec } from '../domain/reportBuilder.js';
import { smsFeederManager } from '../realtime/feederManagers.js';
import { deepHealth, intervalS as uptimeIntervalS } from '../realtime/uptime.js';
import { computeUptime, allowedDownMin, TARGET_PCT } from '../domain/uptime.js';
import { MAX_LOCATION_BATCH, parseLocationBatch, newestLivePoint, parseTileParams } from '../domain/locations.js';
import { createRouter } from '../domain/roadRouter.js';
import { createCrewRoutes } from '../domain/crewRoutes.js';
import { mapProxy } from './mapProxy.js';
import { createMapRegionRoutes } from './mapRegions.js';
import { sendReportNow } from '../realtime/scheduledReports.js';
import { resolve as resolveAsset, substations as netSubstations } from '../infra/geo.js';
import { cacheGet, cacheSet, cacheDel } from '../infra/redis.js';
import { traceSection } from '../domain/sectionalize.js';
import { traceUpstream, simulateOpen } from '../domain/supplyTrace.js';
import { topologyGeoJSON } from '../domain/topology.js';
import { sourceCandidates, energisedSets, dataQuality, pathToSource, setDesignation, setSourceEnabled, designationHistory, DesignationError } from '../domain/networkSource.js';
import { regions as networkRegions, layerCounts, layerGeoJSON, search as networkSearch, isRegion, isGroup, GROUPS } from '../domain/networkLayers.js';
import { decodePhotoDataUrl, compressPhoto, PHOTO_STAGES } from '../domain/photos.js';
import { siteCheck, SITE_STATUSES } from '../domain/geofence.js';
import { notifyCrew } from '../realtime/crewNotify.js';
import { raiseScadaEvent, ScadaEventError } from '../realtime/scadaIngest.js';
import { dnp3Status, dnp3TestTrigger } from '../realtime/dnp3Link.js';
import { opcuaStatusShared } from '../realtime/opcuaLink.js';
import { parseAppErrors } from '../domain/appErrors.js';
import { CALL_CATEGORIES, CALL_SEVERITY, cleanSubstation, deriveCallState } from '../domain/callState.js';
import { nanoid } from 'nanoid';
import { db } from '../infra/db.js';
import { ncaTrace, ncaEnergised, ncaSwitches } from './ncaTrace.js';
import { setSwitchDecision, clearSwitchDecision, switchDecisionHistory, SwitchDecisionError } from '../domain/ncaSwitchDecisions.js';
import { plannedOutageRoutes } from './plannedOutages.js';
import { pickIncident } from '../realtime/complaintIntake.js';
import { submitComplaint, enqueueScadaEvent } from '../realtime/intakeWorker.js';
import { feederKpiRoutes } from './feederKpi.js';
import { dispatchRoutes } from './dispatch.js';
import { PRIORITY_CLASSES, isActive, isMovable, priorityInfo } from '../domain/rebalance.js';
import { isOperator } from '../domain/plannedOutage.js';
import { normalizeStatus, isCrewStatus, decideStatus, undoOpenUntil, isLocked, RESTORED } from '../domain/jobWorkflow.js';
import { validate, validateComplaint, validateScadaEvent, validateCall, requireSimulators, intakeRateLimit, scadaRateLimit } from './intake.js';
import { sendSmsVia, maskPhone, smsDriverName } from '../realtime/sms.js';
import { listEscalations } from '../realtime/escalation.js';
import { slaDueAt } from '../domain/sla.js';
import * as wo from '../domain/workOrder.js';
import { describeError } from './errors.js';

export const api = Router();

// A change made by a person (ack an alarm, move an incident, assign a crew)
// clears the shared screen lists at once, so the screen that made it reloads
// the new state. High-volume machine traffic -- SCADA, complaint and call
// intake, crew GPS -- does not: its bus events refresh the lists at most every
// LIST_CACHE_MIN_MS instead (infra/listCache.js).
const MACHINE_WRITES = /^\/(scada\/(fault|simulate)|complaints(\/simulate)?|calls|mobile\/crews\/[^/]+\/(location|locations|tracking))\/?$/;
api.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && !MACHINE_WRITES.test(req.path)) {
    res.on('finish', () => { if (res.statusCode < 400) clearListCache(); });
  }
  next();
});

// Every route below is an async handler with no try/catch. If the returned
// promise rejects, Express never learns about it and the request just hangs
// until the client times out (http_status=000) instead of getting a JSON
// error response - see docs/P8_6_CROSS_SOURCE_CORRELATION_RESULTS.md, "Fix
// verification". Patch the router's registration methods so every handler
// added from here on is auto-wrapped to forward rejections to next(err).
for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
  const original = api[method].bind(api);
  api[method] = (path, ...handlers) => original(path, ...handlers.map((h) =>
    typeof h === 'function'
      ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next)
      : h));
}

// OMS-01 planned outages. Mounted first: for planned outages it takes over
// GET /incidents/:id, PATCH /incidents/:id/status and PATCH
// /mobile/jobs/:id/status, and passes every other request on unchanged.
api.use(plannedOutageRoutes);
api.use(feederKpiRoutes);
// OMS-03 workload balancing (/dispatch/*, POST /crews, PATCH /crews/:id).
api.use(dispatchRoutes);

// Who did it, for audit_log and the other "by" columns: the verified token's
// username (requireAuth), never a client header -- x-user is ignored.
// incident_events take req.user itself, so the role is recorded next to the login.
const actor = (req) => req.user?.username || 'unknown';

// ---------- crew ownership (OMS-03) ----------
// A token with a crew_id may only read or write its own crew and that crew's
// jobs; a field_crew token without a crew_id gets nothing. The control room
// (oms_operator/system_admin) and the other dashboard logins are unaffected.
const NO_CREW_ID = { code: 'NO_CREW_ID', message: 'this login has no crew id; sign in with a crew account' };
function crewAllowed(req, res, crewId) {
  const who = req.user || {};
  if (isOperator(who)) return true;
  if (who.crewId) {
    if (who.crewId === crewId) return true;
    res.status(403).json({ code: 'NOT_YOUR_CREW', message: 'a crew can only see and report for itself' });
    return false;
  }
  if (who.roles?.includes('field_crew')) {
    res.status(403).json(NO_CREW_ID);
    return false;
  }
  return true;
}
// Loads the job and applies the same rule to the job's crew. Sends the 404/403
// itself and returns null when the request must stop.
async function jobFor(req, res) {
  const job = await repo.job(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'not found' });
    return null;
  }
  const who = req.user || {};
  if (isOperator(who)) return job;
  if (who.crewId) {
    if (job.crew_id === who.crewId) return job;
    res.status(403).json({ code: 'NOT_YOUR_JOB', message: 'this job belongs to another crew' });
    return null;
  }
  if (who.roles?.includes('field_crew')) {
    res.status(403).json(NO_CREW_ID);
    return null;
  }
  return job;
}

// ---------- finished fault jobs: undo window and lock (OMS-03) ----------
// Planned-outage jobs are never locked here (their own rules apply).
async function lockInfo(job) {
  if (job.incident_id && (await repo.isPlannedIncident(job.incident_id))) return { planned: true, locked: false, undoUntil: null };
  const status = job.incident_id ? (await repo.incident(job.incident_id))?.status : null;
  // A job cancelled by the control room takes no more crew writes either.
  if (job.status === 'Cancelled') return { planned: false, locked: true, cancelled: true, undoUntil: null };
  return { planned: false, locked: isLocked(job, status), undoUntil: undoOpenUntil(job, status) };
}
const lockReason = (info) => (info.cancelled ? 'job cancelled by the control room' : 'job locked');
// A crew write that is not applied: 200 { applied:false, reason } so the
// phone's pending-sync queue drops it, plus ONE timeline event per (job,
// what, status, client time) so the dispatcher sees it however often the
// phone resends. rawTs is the time exactly as the phone sent it (the same on
// every resend); clientTs is that time corrected for the phone's clock.
async function notApplied(res, job, { kind, status = '', clientTs, rawTs, reason, detail }) {
  const at = clientTs || new Date().toISOString();
  const key = Number.isFinite(Date.parse(rawTs)) ? new Date(rawTs).toISOString() : at;
  if ((await repo.recordLateUpdate(job.id, kind, status, key, reason)) && job.incident_id) {
    const what = detail || `${kind}${status ? ' ' + status : ''}`;
    await repo.addIncidentEvent(job.incident_id, res.req.user, 'field', `late update from crew not applied: ${reason} (job ${job.id}, ${what}, made ${at})`);
    bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(job.incident_id));
  }
  const current = await repo.job(job.id);
  return res.json({ ...current, applied: false, reason, job: current, ...(await lockInfo(current)) });
}
// ---------- network topology (real Haridwar GIS, loaded once - unchanged, no DB) ----------
const _dir = dirname(fileURLToPath(import.meta.url));
let NETWORK = null;
try { NETWORK = JSON.parse(readFileSync(join(_dir, '..', 'infra', 'network.json'), 'utf8')); }
catch { NETWORK = { counts: {}, substations: [], feederLines: [] }; }
api.get('/network', (req, res) => res.json(NETWORK));
api.get('/network/meta', (req, res) => res.json({ counts: NETWORK.counts, bounds: NETWORK.bounds, feeders: NETWORK.feeders }));
api.get('/network/topology', async (req, res) => res.json(await topologyGeoJSON()));
// Maps tab: everything below reads the network.* tables only (see domain/networkLayers.js).
api.get('/network/regions', async (req, res) => res.json({ regions: await networkRegions() }));
// ?region=<id>            counts per toggle group + the region's feeders (no geometry)
// ?region=<id>&group=<g>  GeoJSON for that one group (&feeder=<mRID> narrows 'feeders' to one feeder)
api.get('/network/layers', async (req, res) => {
  const { region, group, feeder } = req.query;
  if (!isRegion(region)) return res.status(400).json({ error: 'bad_region', message: 'region must be dehradun or haridwar' });
  if (group === undefined) return res.json(await layerCounts(region));
  if (!isGroup(group)) return res.status(400).json({ error: 'bad_group', message: `group must be one of: ${Object.keys(GROUPS).join(', ')}` });
  res.json(await layerGeoJSON(region, group, { feeder: feeder ? String(feeder) : null }));
});
// Phase 3: the virtual source (nearest busbar), the energisation walk from it, and the data-quality lists.
const badRegion = (res) => res.status(400).json({ error: 'bad_region', message: 'region must be dehradun or haridwar' });
api.get('/network/source', async (req, res) => {
  if (!isRegion(req.query.region)) return badRegion(res);
  res.json(await sourceCandidates(req.query.region));
});
// Which roles may do what with a substation's source (realm roles, infra/keycloak-realm.json):
//   designate (confirm or change the busbar): system_admin, dms_operator
//   switch the source on/off for everyone:    oms_operator and above (oms_operator, dms_operator, system_admin)
export const SOURCE_DESIGNATE_ROLES = ['system_admin', 'dms_operator'];
export const SOURCE_TOGGLE_ROLES = ['oms_operator', 'dms_operator', 'system_admin'];
const designationFail = (res, e) => {
  if (e instanceof DesignationError) return res.status(e.status).json({ error: e.code, message: e.message });
  throw e;
};
// NCA traces on the derived (in-memory, cached per import) series topology. Read-only; ?open= is a what-if.
api.get('/network/nca/trace', ncaTrace(db));
// Energisation on the same topology (the map's colours), and the switches that need an operator's decision.
api.get('/network/nca/energised', ncaEnergised(db));
api.get('/network/nca/switches', ncaSwitches(db));
// Decide which lines an ambiguous switch (or a tie) feeds, or clear that decision. Stored, with history, and audited.
// Same weight as choosing a source busbar: it changes what every trace and the energised colouring show.
export const SWITCH_DECIDE_ROLES = ['system_admin', 'dms_operator', 'configuration_engineer'];
const switchFail = (res, e) => {
  if (e instanceof SwitchDecisionError) return res.status(e.status).json({ error: e.code, message: e.message });
  throw e;
};
api.put('/network/nca/switches/decision', requireRole(...SWITCH_DECIDE_ROLES), async (req, res) => {
  const { region, switch: sw, downstream, reason } = req.body || {};
  if (!isRegion(region)) return badRegion(res);
  if (!sw || !Array.isArray(downstream)) return res.status(400).json({ error: 'bad_input', message: 'switch and downstream (a list of line mRIDs) are required' });
  try {
    const out = await setSwitchDecision(db, { region, switchMrid: String(sw), downstream, reason, by: actor(req) });
    if (out.action !== 'unchanged') await repo.audit(actor(req), `network.switch.${out.action}`, `${region}:${out.switch}:${out.downstream.join('+')}`);
    res.json(out);
  } catch (e) { return switchFail(res, e); }
});
api.delete('/network/nca/switches/decision', requireRole(...SWITCH_DECIDE_ROLES), async (req, res) => {
  const { region, switch: sw, reason } = { ...req.query, ...(req.body || {}) };
  if (!isRegion(region)) return badRegion(res);
  if (!sw) return res.status(400).json({ error: 'bad_input', message: 'switch is required' });
  try {
    const out = await clearSwitchDecision(db, { region, switchMrid: String(sw), reason, by: actor(req) });
    await repo.audit(actor(req), 'network.switch.cleared', `${region}:${out.switch}`);
    res.json(out);
  } catch (e) { return switchFail(res, e); }
});
api.get('/network/nca/switches/history', async (req, res) => {
  if (!req.query.switch) return res.status(400).json({ error: 'bad_input', message: 'switch is required' });
  res.json({ history: await switchDecisionHistory(db, String(req.query.switch)) });
});
// Confirm a substation's source busbar or designate another one of that substation's busbars (a reason is required to
// change it). Persisted in network.source_designations (origin 'operator'), each change in source_designation_history;
// the importer keeps it on re-import while the busbar exists.
api.put('/network/source/designation', requireRole(...SOURCE_DESIGNATE_ROLES), async (req, res) => {
  const { region, substation, busbar, reason } = req.body || {};
  if (!isRegion(region)) return badRegion(res);
  if (!substation || !busbar) return res.status(400).json({ error: 'bad_input', message: 'substation and busbar are required' });
  try {
    const out = await setDesignation({ region, substation: String(substation), busbar: String(busbar), by: actor(req), reason: reason == null ? '' : String(reason) });
    await repo.audit(actor(req), `network.source.${out.action}`, `${region}:${out.substation}:${out.busbar}`);
    res.json(out);
  } catch (e) { return designationFail(res, e); }
});
// Switch a substation's source on or off for every user (stored, audited). Off: its network is shown de-energised.
api.put('/network/source/enabled', requireRole(...SOURCE_TOGGLE_ROLES), async (req, res) => {
  const { region, substation, enabled, reason } = req.body || {};
  if (!isRegion(region)) return badRegion(res);
  if (!substation || typeof enabled !== 'boolean') return res.status(400).json({ error: 'bad_input', message: 'substation and enabled (true/false) are required' });
  try {
    const out = await setSourceEnabled({ region, substation: String(substation), enabled, by: actor(req), reason: reason == null ? '' : String(reason) });
    if (out.action !== 'unchanged') await repo.audit(actor(req), `network.source.${out.action}`, `${region}:${out.substation}:${out.busbar ?? ''}`);
    res.json(out);
  } catch (e) { return designationFail(res, e); }
});
api.get('/network/source/history', async (req, res) => {
  if (!req.query.substation) return res.status(400).json({ error: 'bad_input', message: 'substation is required' });
  res.json({ history: await designationHistory(String(req.query.substation)) });
});
// ?region=&source=<busbar mRID> or &sources=<a,b> (several: energised from any). Neither: the designated sources of the
// region's substations, else the nearest busbar. Cached by import run and sources.
api.get('/network/energised', async (req, res) => {
  const { region } = req.query;
  if (!isRegion(region)) return badRegion(res);
  let sources = String(req.query.sources || req.query.source || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!sources.length) {
    const c = await sourceCandidates(region);
    sources = c.designatedSources?.length ? c.designatedSources : c.default ? [c.default.mrid] : [];
    if (!sources.length) return res.status(422).json({ error: 'no_source', message: c.reason || 'this region has no source busbar' });
  }
  const out = await energisedSets(region, sources);
  if (!out) return res.status(404).json({ error: 'bad_source', message: `${sources.join(', ')}: not all are busbars of region ${region}` });
  res.json(out);
});
api.get('/network/data-quality', async (req, res) => {
  if (!isRegion(req.query.region)) return badRegion(res);
  res.json(await dataQuality(req.query.region));
});
// the path from a device to the chosen source busbar, same shape as /network/upstream (which has no source parameter);
// source may list several busbars (a,b): the one that feeds the device is used (sourceChosen)
api.get('/network/trace-to-source', async (req, res) => {
  const { region, mrid, source } = req.query;
  if (!isRegion(region)) return badRegion(res);
  if (!mrid || !source) return res.status(400).json({ error: 'bad_input', message: 'mrid and source are required' });
  const out = await pathToSource(region, String(mrid), String(source));
  if (!out) return res.status(404).json({ error: 'bad_source', message: `${source} is not a busbar of region ${region}` });
  if (out.found === false) return res.status(404).json(out);
  res.json(out);
});
api.get('/network/search', async (req, res) => {
  const { region } = req.query; const q = String(req.query.q || '').trim();
  if (!isRegion(region)) return res.status(400).json({ error: 'bad_region', message: 'region must be dehradun or haridwar' });
  if (q.length < 2) return res.json({ results: [] });
  res.json({ results: await networkSearch(region, q) });
});
api.get('/network/section/:cimMrid', async (req, res) => {
  const result = await traceSection(req.params.cimMrid);
  if (!result.found) return res.status(404).json(result);
  res.json(result);
});
// OMS-05: path from a device to the nearest substation bus node. A device
// with no such path gets 200 with pathFound: false -- a finding, not an error.
api.get('/network/upstream/:cimMrid', async (req, res) => {
  const result = await traceUpstream(req.params.cimMrid);
  if (!result.found) return res.status(404).json(result);
  res.json(result);
});
// OMS-05: what-if -- { assumedOpen: [mRID...], sourceMrid? }. A simulation
// on the network model, never live state; changes nothing.
api.post('/network/whatif', async (req, res) => {
  const out = await simulateOpen(req.body || {});
  if (out.error) return res.status(out.error.status).json(out.error);
  res.json(out);
});

// ---------- incidents ----------
// Screen list. Default: the live view (not finished, or opened/resolved in the
// last LIST_RECENT_HOURS, default 24) -- the full table grows forever and every
// screen used to download all of it. ?q=text searches all incidents (newest 20,
// ?limit up to 100). ?scope=all is the full history (Analytics, until it moves
// to server-side figures).
const listHours = () => Math.min(24 * 31, Math.max(1, Number(process.env.LIST_RECENT_HOURS) || 24));
const intParam = (v, def, max) => Math.min(max, Math.max(1, Number.parseInt(v, 10) || def));
api.get('/incidents', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (q) return res.json(await repo.searchIncidents(q.slice(0, 100), intParam(req.query.limit, 20, 100)));
  if (req.query.scope === 'all') return res.json(await repo.incidents());
  const hours = req.query.hours ? intParam(req.query.hours, 24, 24 * 31) : listHours();
  // The live view is the same for every screen: built once and shared (infra/listCache.js).
  return sendCachedList(req, res, `incidents:live:${hours}`, async () => ({ data: await repo.incidentsLive({ hours }) }));
});

api.get('/incidents/:id', async (req, res) => {
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  // OMS-05: name the tripped equipment when the incident is linked to one;
  // the field is absent when there is no link.
  const tripped = inc.tripped_equipment_id != null ? await repo.trippedEquipment(inc.tripped_equipment_id) : null;
  res.json({ ...inc, ...(tripped ? { tripped_equipment: tripped } : {}), events: await repo.incidentEvents(inc.id), nextStates: nextStates(inc.status), stateLabels: LABELS });
});

// List messages for an incident
api.get('/incidents/:id/messages', async (req, res) => {
  res.json(await repo.messages(req.params.id));
});

// Post a message to an incident (crew <-> dispatcher thread)
api.post('/incidents/:id/messages', async (req, res) => {
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  const { body } = req.body || {};
  if (!body || !String(body).trim()) {
    return res.status(400).json({ error: 'body required' });
  }
  const sender = req.user?.username || 'unknown';
  const KNOWN = ['system_admin','oms_operator','dms_operator','scada_operator','call_centre_attendant','field_crew_coordinator','operations_engineer','configuration_engineer'];
  const role = (req.user?.roles || []).find(r => KNOWN.includes(r)) || 'user';
  const msg = await repo.addMessage(req.params.id, sender, role, String(body).trim());
  bus.publish(TOPICS.MESSAGE_POSTED, msg);
  res.status(201).json(msg);
});

// Combined photos for an incident, across every job ever tied to it
// (crew reassignments mean more than one job can share an incident_id).
api.get('/incidents/:id/photos', async (req, res) => {
  const photos = await repo.photosForIncident(req.params.id);
  res.json(photos);
});

// QR asset scans the crew made on site, across every job tied to the incident.
api.get('/incidents/:id/asset-scans', async (req, res) => res.json(await repo.assetScansForIncident(req.params.id)));

// Every crew QR asset scan of the last `days` (default 7, max 90), with its
// job's incident, for the Asset scans layer on the in-house network map.
api.get('/asset-scans', async (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
  res.json(await repo.recentAssetScans(days));
});

// ---------- crew app job/crew messages ----------
// These reuse the SAME messages thread the web app's incident drawer shows --
// a job's messages ARE that job's incident's messages. No separate storage;
// just resolving job/crew -> incident_id and delegating to the existing
// repo.messages()/repo.addMessage() functions above.
api.get('/mobile/jobs/:id/messages', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  if (!job.incident_id) return res.json([]);
  res.json(await repo.messages(job.incident_id));
});

api.post('/mobile/jobs/:id/messages', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  if (!job.incident_id) return res.status(400).json({ error: 'job has no linked incident' });
  const { body } = req.body || {};
  if (!body || !String(body).trim()) {
    return res.status(400).json({ error: 'body required' });
  }
  const info = await lockInfo(job);
  if (info.locked) {
    return notApplied(res, job, { kind: 'message', reason: lockReason(info), detail: `message "${String(body).trim().slice(0, 200)}"` });
  }
  const sender = actor(req);
  // sender_role 'field_crew' marks a message from the crew app (the dashboard
  // shows it as from the crew; the phone knows it is its own).
  const msg = await repo.addMessage(job.incident_id, sender, 'field_crew', String(body).trim());
  const crewId = job.crew_id;
  bus.publish(TOPICS.MESSAGE_POSTED, { ...msg, job_id: job.id, crew_id: crewId });
  if (job.incident_id) await repo.addIncidentEvent(job.incident_id, req.user, 'message', `Message from crew ${crewId || ''}: ${String(body).trim().slice(0, 120)}`);
  res.status(201).json({ ...msg, job_id: job.id });
});

// A crew's "inbox" -- combined messages across every job currently assigned
// to them, newest last. Simple default: there's no single ongoing crew
// thread, so this unions each active job's incident thread instead.
api.get('/mobile/crews/:id/messages', async (req, res) => {
  if (!crewAllowed(req, res, req.params.id)) return;
  const jobs = await repo.jobsForCrew(req.params.id);
  // Each message names the crew's job on that incident (the newest one).
  const jobByIncident = new Map();
  for (const j of jobs) if (j.incident_id && !jobByIncident.has(j.incident_id)) jobByIncident.set(j.incident_id, j.id);
  const threads = await Promise.all([...jobByIncident.keys()].map((id) => repo.messages(id)));
  const all = threads.flat()
    .map((m) => ({ ...m, job_id: jobByIncident.get(m.incident_id) }))
    .sort((a, b) => new Date(a.ts) - new Date(b.ts));
  res.json(all);
});

// ---------- crew asks for its job to be reassigned ----------
// The crew can't move a job itself: the request shows on the dashboard and
// the operator reassigns it (POST /incidents/:id/assign, which may then move
// a started job) or dismisses the request.
api.post('/mobile/jobs/:id/reassign-request', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ code: 'BAD_REQUEST', message: 'a reason is required' });
  if (!isActive(job)) return res.status(409).json({ code: 'JOB_NOT_ACTIVE', message: `job is ${job.status}` });
  const open = await repo.openReassignRequestForJob(job.id);
  if (open) return res.json({ request: open, duplicate: true });
  const who = actor(req);
  const request = await repo.addReassignRequest({ job_id: job.id, incident_id: job.incident_id, crew_id: job.crew_id, reason: reason.slice(0, 500) });
  await repo.addJobUpdate(job.id, job.status, null, null, `Crew asked for reassignment: ${reason.slice(0, 200)}`, null, 'crew');
  if (job.incident_id) {
    await repo.addIncidentEvent(job.incident_id, req.user, 'reassign_request', `Crew ${job.crew_id} asked to be taken off job ${job.id}: ${reason.slice(0, 200)}`);
    bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(job.incident_id));
  }
  bus.publish(TOPICS.JOB_UPDATED, { ...job, reassignRequest: request });
  res.status(201).json({ request });
});

api.get('/mobile/jobs/:id/reassign-request', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  res.json({ request: await repo.latestReassignRequestForJob(job.id) });
});

api.get('/reassign-requests', requireRole('oms_operator', 'system_admin', 'field_crew_coordinator'), async (req, res) => {
  res.json(await repo.reassignRequests(req.query.status === 'all' ? null : 'open'));
});

api.post('/reassign-requests/:id/dismiss', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  const who = actor(req);
  const note = String(req.body?.note || '').trim().slice(0, 300) || null;
  const request = await repo.resolveReassignRequest(req.params.id, 'dismissed', who, note);
  if (!request) return res.status(404).json({ error: 'no open request with that id' });
  if (request.incident_id) {
    await repo.addIncidentEvent(request.incident_id, req.user, 'reassign_request', `Reassignment request for job ${request.job_id} declined${note ? ': ' + note : ''}`);
    bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(request.incident_id));
  }
  // The crew reads the answer from its job thread.
  if (request.incident_id) {
    const msg = await repo.addMessage(request.incident_id, who, 'oms_operator', `Reassignment request declined: please continue with job ${request.job_id}.${note ? ' ' + note : ''}`);
    bus.publish(TOPICS.MESSAGE_POSTED, msg);
  }
  bus.publish(TOPICS.JOB_UPDATED, await repo.job(request.job_id));
  res.json({ request });
});

// The phone reports a job reached it ('delivered') and the crew opened it
// ('opened'), first time only, so the dashboard shows the crew has seen a
// new assignment. Only the crew that holds the job counts.
api.post('/mobile/jobs/:id/seen', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  if (!req.user?.crewId || req.user.crewId !== job.crew_id) return res.json({ job, changed: false });
  const opened = req.body?.event === 'opened';
  const at = clientTime(req.body?.at, req.body?.sentAt);
  const patch = {};
  if (!job.delivered_at) patch.delivered_at = at;
  if (opened && !job.opened_at) patch.opened_at = at;
  if (!Object.keys(patch).length) return res.json({ job, changed: false });
  const updated = await repo.updateJob(job.id, patch);
  if (job.incident_id && patch.opened_at) await repo.addIncidentEvent(job.incident_id, req.user, 'field', `Crew ${job.crew_id} opened job ${job.id}`, at);
  else if (job.incident_id) await repo.addIncidentEvent(job.incident_id, req.user, 'field', `Job ${job.id} received on crew ${job.crew_id}'s phone`, at);
  bus.publish(TOPICS.JOB_UPDATED, updated);
  if (job.incident_id) bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(job.incident_id));
  res.json({ job: updated, changed: true });
});

api.post('/incidents', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  const b = req.body || {};
  if (!b.zone || !b.severity) return res.status(400).json({ error: 'zone and severity are required (FR-OMS-002)' });
  const id = await repo.nextIncidentId();
  const opened = new Date().toISOString();
  const inc = await repo.createIncident({
    id, type: b.type || 'Power Outage', severity: b.severity, status: 'open',
    zone: b.zone, feeder: b.feeder || null, customers: b.customers || 0, cause: b.cause || 'Unknown',
    lat: b.lat ?? null, lon: b.lon ?? null, crew_id: null, opened_at: opened,
    ert: null, sla_due_at: slaDueAt(b.severity, opened), source: b.source || 'MANUAL',
  });
  await repo.addIncidentEvent(id, req.user, 'created', `Manually created - ${b.cause || 'Unknown'}`);
  await repo.audit(actor(req), 'incident.create', id);
  bus.publish(TOPICS.INCIDENT_CREATED, inc);
  await cacheDel('indicators');
  res.status(201).json(inc);
});

api.patch('/incidents/:id/status', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  const to = req.body?.status;
  if (!canTransition(inc.status, to))
    return res.status(409).json({ error: `illegal transition ${inc.status} - ${to}`, allowed: nextStates(inc.status) });
  const patch = { status: to };
  if (to === 'resolved') { patch.ert = null; patch.resolved_at = new Date().toISOString(); } // SAIDI uses the real restoration time
  const updated = await repo.updateIncident(inc.id, patch);
  await repo.addIncidentEvent(inc.id, req.user, 'status', `${LABELS[inc.status]} - ${LABELS[to]}${req.body?.note ? ' - ' + req.body.note : ''}`);
  await repo.audit(actor(req), 'incident.status', `${inc.id}:${to}`);
  // Cancelled: the crew's unfinished job is cancelled too (the phone moves it
  // to Pending Sync and stops sending updates for it) and the crew is freed.
  if (to === 'cancelled') {
    for (const j of (await repo.jobsForIncident(inc.id)).filter(isActive)) {
      await repo.updateJob(j.id, { status: 'Cancelled', updated_at: new Date().toISOString() });
      await repo.addJobUpdate(j.id, 'Cancelled', null, null, `Incident cancelled by the control room${req.body?.note ? ': ' + req.body.note : ''}`, null, 'dispatch');
      if (j.crew_id) {
        await repo.syncCrew(j.crew_id);
        bus.publish(TOPICS.CREW_UPDATED, await repo.crew(j.crew_id));
      }
      await repo.resolveReassignRequestsForJob(j.id, 'dismissed', actor(req), 'incident cancelled');
      bus.publish(TOPICS.JOB_UPDATED, await repo.job(j.id));
    }
  }
  // Deny (Pending Verification back to In Progress): the same as Return for
  // correction for the crew -- its finished job goes back to it to redo.
  if (inc.status === 'pending' && to === 'in_progress') {
    const now = new Date().toISOString();
    const why = req.body?.note ? String(req.body.note) : 'not accepted at verification';
    for (const j of (await repo.jobsForIncident(inc.id)).filter((x) => x.status === 'Work Complete' && x.crew_id)) {
      if (!(await repo.updateJobIf(j.id, j.crew_id, 'Work Complete', { status: 'Requires Revisit', completed_at: null, updated_at: now }))) continue;
      await repo.addJobUpdate(j.id, 'Requires Revisit', null, null, `Returned by ${actor(req)}: ${why}`, now, 'dispatch');
      if ((await repo.crew(j.crew_id))?.on_shift !== false) await repo.updateCrew(j.crew_id, { status: 'in_service' });
      await repo.syncCrew(j.crew_id);
      bus.publish(TOPICS.JOB_UPDATED, await repo.job(j.id));
      bus.publish(TOPICS.CREW_UPDATED, await repo.crew(j.crew_id));
      await notifyCrew(inc.id, `Job ${j.id} was RETURNED by the control room: ${why}. Go back to the job and redo it.`);
    }
  }
  if (to === 'resolved' || to === 'closed') await releaseVerifiedCrews(inc.id, to === 'resolved' ? 'verified the work and resolved' : 'closed');
  if (to === 'cancelled') await notifyCrew(inc.id, `The control room cancelled incident ${inc.id}${req.body?.note ? `: ${req.body.note}` : ''}. Stop work on this job.`);
  bus.publish(TOPICS.INCIDENT_UPDATED, updated);
  await pushIndices();
  res.json(updated);
});

// The control room verified (resolved) or closed an incident: each crew whose
// job on it is Work Complete was held on site for this (see the status
// route); free it, point it at its next job, and tell the phone.
async function releaseVerifiedCrews(incidentId, what) {
  const done = (await repo.jobsForIncident(incidentId)).filter((j) => j.status === 'Work Complete' && j.crew_id);
  for (const j of done) {
    await repo.syncCrew(j.crew_id);
    bus.publish(TOPICS.CREW_UPDATED, await repo.crew(j.crew_id));
    bus.publish(TOPICS.JOB_UPDATED, await repo.job(j.id));
  }
  if (done.length) await notifyCrew(incidentId, `The control room ${what} incident ${incidentId}. Job ${done.map((j) => j.id).join(', ')} is closed; you may leave the site.`);
}

// Set/update the estimated restoration time; notifies customers if it moves by >30 min
api.patch('/incidents/:id/ert', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  const newErt = req.body?.ert;
  if (!newErt) return res.status(400).json({ error: 'ert required (ISO datetime)' });

  const oldErt = inc.ert;
  await repo.updateIncident(inc.id, { ert: newErt });
  const updated = await repo.incident(inc.id);

  if (oldErt) {
    const diffMin = Math.abs(new Date(newErt) - new Date(oldErt)) / 60000;
    if (diffMin > 30) {
      bus.publish(TOPICS.ERT_CHANGED, { ...updated, previousErt: oldErt });
    }
  }
  await repo.addIncidentEvent(inc.id, req.user, 'ert', `Estimated restoration updated to ${new Date(newErt).toLocaleString()}`);
  await repo.audit(actor(req), 'incident.ert', inc.id);
  bus.publish(TOPICS.INCIDENT_UPDATED, updated);
  res.json(updated);
});
// Customer opt-out (per channel: 'email' or 'sms')
api.post('/notify/opt-out', async (req, res) => {
  const { recipient, channel } = req.body || {};
  if (!recipient || !channel) return res.status(400).json({ error: 'recipient and channel required' });
  await repo.setOptOut(recipient, channel);
  res.status(201).json({ recipient, channel, optedOut: true });
});

api.post('/notify/opt-in', async (req, res) => {
  const { recipient, channel } = req.body || {};
  if (!recipient || !channel) return res.status(400).json({ error: 'recipient and channel required' });
  await repo.clearOptOut(recipient, channel);
  res.status(201).json({ recipient, channel, optedOut: false });
});

// ---------- dispatch ----------
api.post('/incidents/:id/assign', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  // Event, audit and reassignment rows name the verified token user, not a client header.
  const who = req.user?.username;
  if (!who) return res.status(401).json({ code: 'NO_IDENTITY', message: 'token has no username' });
  const inc = await repo.incident(req.params.id);
  const crew = await repo.crew(req.body?.crewId);
  if (!inc || !crew) return res.status(404).json({ error: 'incident or crew not found' });
  // OMS-03 optional fields: priority class, estimated duration, required skill ('any'/blank = none).
  const b = req.body || {};
  const priority = b.priority ?? 'Normal';
  if (!PRIORITY_CLASSES.includes(priority)) return res.status(400).json({ error: `priority must be one of ${PRIORITY_CLASSES.join(', ')}` });
  const dur = b.estimatedDurationMin;
  if (dur != null && !(Number.isInteger(dur) && dur > 0 && dur <= 7 * 24 * 60)) return res.status(400).json({ error: 'estimatedDurationMin must be a whole number of minutes' });
  if (b.requiredSkill != null && typeof b.requiredSkill !== 'string') return res.status(400).json({ error: 'requiredSkill must be a string' });
  const skill = b.requiredSkill?.trim();
  const required_skill = skill && skill.toLowerCase() !== 'any' ? skill : null;
  if (crew.on_shift === false) return res.status(409).json({ code: 'CREW_OFF_SHIFT', error: `${crew.id} is off shift` });

  // One active job per incident. Assigning again moves that job rather than
  // adding a second one: a job left unassigned by a rebalance, or one another
  // crew has not started yet. A started job never moves (409), and a repeat
  // assign to the crew already on a started job changes nothing.
  const planned = await repo.isPlannedIncident(inc.id);
  const active = (await repo.jobsForIncident(inc.id)).filter(isActive);
  const movable = (j) => isMovable({ ...j, planned });
  const mine = active.find((j) => j.crew_id === crew.id);
  if (mine && !movable(mine)) return res.json({ incident: inc, crew, job: mine, unchanged: true });
  const started = !mine && active.find((j) => j.crew_id != null && !movable(j));
  // A started job moves only when its crew asked for that (reassign request).
  const request = started ? await repo.openReassignRequestForJob(started.id) : null;
  if (started && !request) {
    return res.status(409).json({ code: 'JOB_IN_PROGRESS', error: `job ${started.id} is ${started.status} with ${started.crew_id} and cannot move` });
  }
  const existing = mine || (request && started) || active.find((j) => j.crew_id == null) || active.find(movable);

  await repo.updateIncident(inc.id, { crew_id: crew.id, status: inc.status === 'open' ? 'dispatched' : inc.status });
  // An idle crew heads to this incident. A crew already working (OMS-03: a
  // crew may hold several jobs) keeps its status and current job; syncCrew
  // below keeps its pointer in line with its work, as a rebalance does.
  const busy = (await repo.jobsForCrew(crew.id)).some((j) => isActive(j) && j.incident_id !== inc.id);
  if (!busy) await repo.updateCrew(crew.id, { status: 'in_transit', job_id: inc.id, location: inc.zone });
  const fields = { priority, estimated_duration_min: dur ?? null, required_skill };
  let job, fromCrew = null;
  if (existing) {
    // Keeps its id and (unstarted) status; writes the manual_assign log row when the crew changes.
    // A new crew has not received or opened it yet; a started job handed
    // over on request starts again from Acknowledged for the new crew.
    const handover = existing.crew_id && existing.crew_id !== crew.id;
    const reset = handover ? { delivered_at: null, opened_at: null, ...(request ? { status: 'Acknowledged' } : {}) } : {};
    ({ job, fromCrew } = await repo.reassignJob(existing.id, crew.id, { ...fields, ...reset }, who));
    if (request && handover) {
      await repo.resolveReassignRequestsForJob(existing.id, 'reassigned', who, `to ${crew.id}`);
      await repo.addIncidentEvent(inc.id, req.user, 'reassign_request', `Reassignment request granted: job ${existing.id} moved from ${existing.crew_id} to ${crew.id}`);
    }
  } else {
    // An id already taken (an earlier, finished job of this incident, or another
    // incident with the same last 3 digits) gets a suffix instead of colliding.
    const baseId = 'JOB-' + inc.id.slice(-3) + '-' + crew.id;
    const id = (await repo.job(baseId)) ? `${baseId}-${nanoid(4)}` : baseId;
    job = await repo.createJob({ id, incident_id: inc.id, crew_id: crew.id, status: 'Acknowledged',
      address: inc.zone, updated_at: new Date().toISOString(), ...fields });
  }
  await repo.addJobUpdate(job.id, job.status, null, null, existing ? `Assigned to ${crew.id}` : null, null, 'dispatch');
  if (busy) await repo.syncCrew(crew.id);
  if (fromCrew && fromCrew !== crew.id) bus.publish(TOPICS.CREW_UPDATED, await repo.crew(fromCrew));
  await repo.addIncidentEvent(inc.id, req.user, 'assigned', `${crew.name} assigned`);
  await repo.audit(who, 'dispatch.assign', `${inc.id}-${crew.id}`);
  const updated = await repo.incident(inc.id);
  const updatedCrew = await repo.crew(crew.id);
  bus.publish(TOPICS.INCIDENT_UPDATED, updated);
  bus.publish(TOPICS.CREW_UPDATED, updatedCrew);
  bus.publish(TOPICS.JOB_UPDATED, job);
  res.json({ incident: updated, crew: updatedCrew, job });
});

// ---------- crews ----------
api.get('/crews', async (req, res) => res.json(await repo.crews()));

// Crews to offer for an incident: every on-shift crew, idle first, then
// nearest (PostGIS distance-ranked), with each crew's active job count.
// Was previously registered *inside* the POST /assign handler, which meant it
// only existed after the first assign call (and got re-registered on every
// call after that). Hoisted to top-level route registration - fixed as part
// of the Phase 1 regression pass.
api.get('/incidents/:id/nearest-crews', async (req, res) => {
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  const crews = await repo.nearestOnShiftCrews(inc.id);
  res.json(crews);
});

// ---------- alarms ----------
// Screen list: unacknowledged alarms first, then the last LIST_RECENT_HOURS
// (default 24), newest first, at most ?limit (default 500, max 5000).
// ?before=<ISO time> pages further back. Headers carry the true totals so the
// screen can show counts even when the list is capped: X-Alarms-Unacked,
// X-Alarms-Unacked-P1/P2/P3, and X-List-Truncated: true when the cap was hit.
api.get('/alarms', async (req, res) => {
  const limit = intParam(req.query.limit, 500, 5000);
  const before = req.query.before && !Number.isNaN(Date.parse(req.query.before)) ? new Date(req.query.before).toISOString() : null;
  const hours = req.query.hours ? intParam(req.query.hours, 24, 24 * 31) : listHours();
  const produce = async () => {
    const [rows, counts] = await Promise.all([repo.alarmsLive({ hours, limit, before }), repo.alarmCounts()]);
    return {
      data: rows,
      headers: {
        'X-Alarms-Unacked': String(counts.unacked), 'X-Alarms-Unacked-P1': String(counts.p1),
        'X-Alarms-Unacked-P2': String(counts.p2), 'X-Alarms-Unacked-P3': String(counts.p3),
        'X-List-Truncated': String(rows.length >= limit),
        'Access-Control-Expose-Headers': 'X-Alarms-Unacked, X-Alarms-Unacked-P1, X-Alarms-Unacked-P2, X-Alarms-Unacked-P3, X-List-Truncated',
      },
    };
  };
  // The default page is the same for every screen: built once and shared (infra/listCache.js).
  // Older pages (?before) are per user and rare: built per request.
  if (before) {
    const { data, headers } = await produce();
    res.set(headers);
    return res.json(data);
  }
  return sendCachedList(req, res, `alarms:${hours}:${limit}`, produce);
});

// Acknowledging alarms: operators, SCADA operators and admins (was any signed-in user, crew included).
const ALARM_ACK_ROLES = ['oms_operator', 'scada_operator', 'system_admin'];
api.post('/alarms/:id/ack', requireRole(...ALARM_ACK_ROLES), async (req, res) => {
  const a = await repo.updateAlarm(req.params.id, { ack: 1 });
  await repo.audit(actor(req), 'alarm.ack', req.params.id);
  bus.publish(TOPICS.ALARM_ACKED, a);
  res.json(a);
});

// Report spec errors: the validators throw plain Error with a message meant for the user. Anything else
// (a TypeError, a database error) goes on to routes/errors.js, which answers and logs why.
function badSpec(res, e) {
  if (e?.constructor === Error) return res.status(400).json({ error: e.message });
  throw e;
}

// ---------- mock DMS endpoint (Phase 2, INT-002) ----------
// Stands in for the utility's real DMS REST interface so the restoration
// publisher (realtime/restoration.js) is testable end-to-end without a real
// SCADA/DMS connection - exactly like /scada/fault stands in for a live feed.
// A real DMS integration would replace DMS_RESTORATION_URL in .env with the
// utility's actual endpoint; this route then becomes dead code, kept only
// for local dev/demo.
// Only with ENABLE_SIMULATORS=true (off in production: 404, like the other simulators). The key set is
// capped so a long-running dev server cannot grow it without bound.
const seenIdempotencyKeys = new Set();
api.post('/dms/restore', requireSimulators, async (req, res) => {
  const { idempotencyKey, incidentId, feeder, action } = req.body || {};
  if (!idempotencyKey || !incidentId) return res.status(400).json({ error: 'idempotencyKey and incidentId are required' });
  if (seenIdempotencyKeys.has(idempotencyKey)) {
    return res.json({ accepted: true, duplicate: true, message: 'already processed - idempotent no-op' });
  }
  if (seenIdempotencyKeys.size >= 10000) seenIdempotencyKeys.delete(seenIdempotencyKeys.values().next().value);
  seenIdempotencyKeys.add(idempotencyKey);
  console.log(`[mock-dms] restoration command: ${action} on ${feeder || incidentId}`);
  res.json({ accepted: true, duplicate: false, switchState: 'CLOSED', ts: new Date().toISOString() });
});

// ---------- SCADA fault injection (Phase 2) ----------
// Lets an operator (or the demo) push a synthetic SCADA fault through the exact
// same auto-detection path the live DNP3/IEC-61968 adapter will use in
// production. Publishes to the ALARM_RAISED topic; the SCADA consumer does the
// rest (detect - dedup - classify - auto-create). INT-001.
// Shared by /scada/fault (ingestion) and /scada/simulate (FAT/test hook).
// event 'trip' (default) or 'reclose' (the same tag's device closed again).
async function ingestScadaEvent(req, res, auditAction) {
  const b = req.body || {};
  const condition = b.condition || (b.event === 'reclose' ? 'NORMAL' : 'CRITICAL');
  const message = b.event === 'reclose' ? undefined : `${condition} injected on ${b.tag}`;
  try {
    const r = await raiseScadaEvent({ ...b, ...(message ? { message } : {}) }, actor(req), auditAction);
    if (r.duplicate) return res.status(200).json({ accepted: true, duplicate: true, alarmId: r.alarmId });
    res.status(202).json({ accepted: true, event: r.event });
  } catch (e) {
    if (e instanceof ScadaEventError) return res.status(400).json({ error: e.message });
    throw e; // routes/errors.js: bad data -> 400 with the reason, busy database -> 503, a bug -> 500 + stack
  }
}

// Ingestion route (stand-in for a live SCADA feed). Behaviour change: was open
// to any signed-in user, now SCADA operators and admins only.
api.post('/scada/fault', requireRole('scada_operator', 'system_admin'), scadaRateLimit, validate(validateScadaEvent), (req, res) => ingestScadaEvent(req, res, 'scada.fault.inject'));

// FAT/test hook: trip or reclose a device without a real RTU. Admin only, and
// only when ENABLE_SIMULATORS=true (off by default; never set it in production):
// otherwise 404, as if the route did not exist.
api.post('/scada/simulate', requireSimulators, requireRole('system_admin'), scadaRateLimit, validate(validateScadaEvent),
  (req, res) => ingestScadaEvent(req, res, 'scada.simulate'));

// Live DNP3 feed: one row per configured RTU/gateway (connected, last poll and
// response, last event, error). Any signed-in user: the header badge uses it.
// DNP3 fields at the top level (unchanged), the OPC UA feed under "opcua".
api.get('/scada/links', async (req, res) => res.json({ ...dnp3Status(), opcua: await opcuaStatusShared() }));

// Built-in test RTU (DNP3_TEST_OUTSTATION_PORT set): change one of its binary
// inputs so the live DNP3 link sees a real trip/reclose over TCP. SCADA operators and admins.
api.post('/scada/dnp3-test/:index/:action', requireRole('scada_operator', 'system_admin'), async (req, res) => {
  const index = Number(req.params.index);
  const action = req.params.action;
  if (!Number.isInteger(index) || index < 0 || index > 255) return res.status(400).json({ error: 'index must be 0-255' });
  if (!['trip', 'reclose'].includes(action)) return res.status(400).json({ error: "action must be 'trip' or 'reclose'" });
  if (!dnp3TestTrigger(index, action)) return res.status(403).json({ error: 'The test RTU is off. Set DNP3_TEST_OUTSTATION_PORT on the backend (test environments only).' });
  await repo.audit(actor(req), 'scada.dnp3.test', `${index}:${action}`);
  res.status(202).json({ accepted: true, index, action, note: 'The DNP3 link picks this up on its next poll.' });
});

api.post('/alarms/ack-all', requireRole(...ALARM_ACK_ROLES), async (req, res) => {
  // NOTE: was `.forEach(async ...)` - that pattern doesn't await, so it's a
  // correctness bug once repo calls are async. Use a real loop instead.
  for (const a of await repo.unackedAlarms()) {
    await repo.updateAlarm(a.id, { ack: 1 });
    bus.publish(TOPICS.ALARM_ACKED, { ...a, ack: 1 });
  }
  res.json(await repo.alarmsLive({ hours: listHours() }));
});

// ---------- trouble calls ----------
const CALL_ROLES = ['call_centre_attendant', 'oms_operator', 'system_admin'];

// Areas of Responsibility = substations. `value` is the exact string stored in
// incidents.substation (geo.resolve writes the same name), `label` is for display.
api.get('/calls/areas', (req, res) =>
  res.json(netSubstations.map((s) => ({ value: s.name, label: cleanSubstation(s.name) }))));

// TCS list: the last LIST_RECENT_HOURS (24), every call still waiting for an incident however old, and every
// call on an unfinished incident. It used to load every call, every incident and every notification ever, on
// each TCS reload. Now only the incidents and callbacks of the listed calls are read.
api.get('/calls', async (req, res) => {
  const calls = await repo.callsLive({ hours: listHours() });
  const [incidents, callbacks] = await Promise.all([
    repo.incidentsByIds([...new Set(calls.map((c) => c.linked_id).filter(Boolean))]),
    repo.callbacksFor(calls.map((c) => c.id)),
  ]);
  const byId = new Map(incidents.map((i) => [i.id, i]));
  const sentAt = new Map(callbacks.filter((n) => ['logged', 'sent'].includes(n.status)).map((n) => [n.contact_ref, n.ts]));
  res.json(calls.map((c) => {
    const inc = c.linked_id ? byId.get(c.linked_id) : null;
    const { state, reason } = deriveCallState(c, inc);
    return { ...c, state, state_reason: reason, incident_status: inc ? inc.status : null, crew_id: inc ? inc.crew_id : null, callback_at: sentAt.get(c.id) || null };
  }));
});

api.post('/calls', requireRole(...CALL_ROLES), intakeRateLimit, validate(validateCall), async (req, res) => {
  const b = req.body || {};
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const customer = str(b.customer), phone = str(b.phone), address = str(b.address), category = str(b.category);
  if (!customer || !phone || !address || !category) return res.status(400).json({ error: 'customer, phone, address and category are required' });
  if (!CALL_CATEGORIES.includes(category)) return res.status(400).json({ error: `category must be one of ${CALL_CATEGORIES.join(', ')}` });
  const area = str(b.area) || null;
  if (area && !netSubstations.some((s) => s.name === area)) return res.status(400).json({ error: 'unknown area' });
  const call = await repo.createCall({
    id: 'CALL-' + nanoid(5), customer, phone, address, category, status: 'unassigned',
    linked_id: null, ts: new Date().toISOString(), area,
  });
  await repo.audit(actor(req), 'call.create', call.id);
  bus.publish(TOPICS.CALL_RECEIVED, call);
  res.status(201).json(call);
});

api.post('/calls/:id/reject', requireRole(...CALL_ROLES), async (req, res) => {
  const call = await repo.call(req.params.id);
  if (!call) return res.status(404).json({ error: 'not found' });
  const reason =typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) return res.status(400).json({ error: 'reason is required (3-500 characters)' });
  if (call.linked_id) return res.status(409).json({ error: 'call is already linked to an incident' });
  if (call.status === 'rejected') return res.status(409).json({ error: 'call is already rejected' });
  const updated = await repo.updateCall(call.id, {
    status: 'rejected', reject_reason: reason, rejected_at: new Date().toISOString(), rejected_by: actor(req),
  });
  await repo.audit(actor(req), 'call.reject', call.id);
  bus.publish(TOPICS.CALL_UPDATED, updated);
  res.json(updated);
});

api.post('/calls/:id/to-incident', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  const call = await repo.call(req.params.id);
  if (!call) return res.status(404).json({ error: 'not found' });
  const id = await repo.nextIncidentId();
  const opened = new Date().toISOString();
  const inc = await repo.createIncident({
    id, type: 'Power Outage', severity: CALL_SEVERITY[call.category] || 'medium',
    status: 'open', zone: call.address, feeder: null, customers: 1, cause: 'Customer reported',
    lat: null, lon: null, crew_id: null, opened_at: opened, ert: null,
    sla_due_at: new Date(Date.now() + 180 * 60000).toISOString(), source: 'TCS', substation: call.area || null,
  });
  await repo.updateCall(call.id, { status: 'incident', linked_id: id });
  await repo.addIncidentEvent(id, req.user, 'created', `From trouble call ${call.id} (${call.customer})`);
  bus.publish(TOPICS.INCIDENT_CREATED, inc);
  await cacheDel('indicators');
  res.status(201).json(inc);
});

// ---------- complaints (external REST intake - dedup - merge - traceability) ----------
// The intake itself (burst-safe, idempotent, one transaction) is realtime/complaintIntake.js.
export { pickIncident };

// Complaints screen: the last LIST_RECENT_HOURS (24) plus every complaint on an unfinished incident, newest
// first, at most ?limit (default 1000, max 5000); ?before=<ISO time> pages further back. The table only grows.
api.get('/complaints', async (req, res) => {
  const limit = intParam(req.query.limit, 1000, 5000);
  const before = req.query.before && !Number.isNaN(Date.parse(req.query.before)) ? new Date(req.query.before).toISOString() : null;
  const hours = req.query.hours ? intParam(req.query.hours, 24, 24 * 31) : listHours();
  const rows = await repo.complaintsLive({ hours, limit, before });
  res.set({ 'X-List-Truncated': String(rows.length >= limit), 'Access-Control-Expose-Headers': 'X-List-Truncated' });
  res.json(rows);
});

// REST intake used by the external complaint service. Call-centre, operator
// or admin role (an external service needs a service account with one of them).
// Role check, rate limit and validation (routes/intake.js) run first: a
// rejected request is answered 403/429/400 and never reaches the queue.
api.post('/complaints', requireRole(...CALL_ROLES), intakeRateLimit, validate(validateComplaint), async (req, res) => {
  // Queued durably, then answered once processed (realtime/intakeWorker.js):
  // 201 as before; 200 + duplicate: true for an externalId already stored
  // (nothing new is created); 202 + status: 'queued' if it is still waiting
  // after INTAKE_SYNC_WAIT_MS.
  const r = await submitComplaint(req.body || {}, req.user);
  res.status(r.status).json(r.body);
});

// Full traceback: complaint - query - incident/problem - feeder - substation
api.get('/complaints/:qid/trace', async (req, res) => {
  const c = await repo.complaint(req.params.qid);
  if (!c) return res.status(404).json({ error: 'not found' });
  const inc = c.incident_id ? await repo.incident(c.incident_id) : null;
  const siblings = c.incident_id ? await repo.complaintsForIncident(c.incident_id) : [c];
  res.json({
    complaint: { qid: c.qid, externalId: c.external_id, customer: c.customer, category: c.category, address: c.address, ts: c.ts, action: c.action },
    incident: inc ? { id: inc.id, type: inc.type, severity: inc.severity, status: inc.status, customers: inc.customers } : null,
    feeder: c.feeder, substation: c.substation, dt: c.dt_id, locationSource: c.location_source ?? null,
    grouped: siblings.length, groupedIds: siblings.map((s) => s.qid),
  });
});

// Demo helper: generate a realistic incoming complaint near a random substation.
// 404 unless ENABLE_SIMULATORS=true.
api.post('/complaints/simulate', requireSimulators, async (req, res) => {
  const cats = ['No Supply', 'No Supply', 'Partial Supply', 'Voltage', 'Wire Down', 'Meter'];
  const names = ['Rakesh Verma', 'Sunita Devi', 'Imran Khan', 'Pooja Sharma', 'Deepak Rana', 'Anjali Bisht', 'Mohit Saini', 'Kavita Joshi'];
  const s = netSubstations[Math.floor(Math.random() * netSubstations.length)] || { lat: 29.95, lon: 78.13 };
  const body = {
    // nanoid, not a 6-digit random number: externalId is unique now, and a
    // collision would turn a demo complaint into a "duplicate".
    externalId: 'EXT-SIM-' + nanoid(10),
    customer: names[Math.floor(Math.random() * names.length)],
    phone: '9' + Math.floor(100000000 + Math.random() * 899999999),
    category: cats[Math.floor(Math.random() * cats.length)],
    address: 'Near ' + (s.name || '').replace(/33\/11 kV/i, '').replace(/S\/s/i, '').trim(),
    lat: s.lat + (Math.random() - 0.5) * 0.006, lon: s.lon + (Math.random() - 0.5) * 0.006,
  };
  const r = await submitComplaint(body, req.user);
  const b = r.body;
  res.status(r.status).json({ queryId: b.queryId, action: b.action, incidentId: b.incidentId, substation: b.substation, feeder: b.feeder, category: body.category, customer: body.customer,
    ...(b.status ? { status: b.status } : {}),
    ...(b.plannedOutage ? { plannedOutage: b.plannedOutage } : {}) });
});

// ---------- indicators / analytics ----------
// Read-through cache (Redis RTDB, SDP -3): dashboards poll this endpoint
// frequently and the underlying computation re-scans every incident, so a
// short TTL cache takes the repeat load off Postgres without risking a
// stale value for more than a few seconds. Cache is invalidated explicitly
// wherever an incident is created/updated (see invalidateIndicators below).
// The indices read the WHOLE incident history. The Redis copy is deleted on
// every new or changed incident, so in a storm every dashboard's refresh
// recomputed them -- many at once -- on the same CPU that accepts SCADA trips
// (storm test, 3 Dec 2026: 50 screens, 100 trips/s). Now one computation at a
// time is shared by every request, and it runs at most every
// INDICATORS_MIN_MS (default 5 s) however often the cache is deleted.
const indicatorsMinMs = () => Math.max(0, Number(process.env.INDICATORS_MIN_MS ?? 5000));
let indicatorsMemo = { at: 0, value: null, pending: null };
async function currentIndicators() {
  if (indicatorsMemo.value && Date.now() - indicatorsMemo.at < indicatorsMinMs()) return indicatorsMemo.value;
  const cached = await cacheGet('indicators');
  if (cached) return cached;
  if (indicatorsMemo.pending) return indicatorsMemo.pending;
  indicatorsMemo.pending = (async () => {
    // `planned` (OMS-01) is additive: planned outages, reported separately.
    const fresh = { ...computeIndices(await repo.incidents()), planned: computePlannedIndices(await repo.plannedOutagesForIndices()) };
    await cacheSet('indicators', fresh, 15);
    indicatorsMemo = { at: Date.now(), value: fresh, pending: null };
    return fresh;
  })();
  try { return await indicatorsMemo.pending; } finally { indicatorsMemo.pending = null; }
}
api.get('/indicators', async (req, res) => res.json(await currentIndicators()));
api.get('/analytics/monthly', async (req, res) => {
  // Real, stored monthly snapshots -- see POST /analytics/snapshot below for
  // how these get captured. Falls back to the live current-month figure only
  // if a month has no snapshot yet (e.g. right after this feature shipped,
  // before a full year of real history has accumulated).
  const snapshots = await repo.getMonthlySnapshots(12);
  const byMonth = Object.fromEntries(snapshots.map((s) => [s.month_key, s]));
  const now = new Date();
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    months.push(key);
  }
  const fresh = computeIndices(await repo.incidents());
  const currentKey = months[months.length - 1];
  const saidi = months.map((key) =>
    byMonth[key] ? Number(byMonth[key].saidi) : (key === currentKey ? fresh.saidi : null));
  res.json({ months, saidi, hasRealData: snapshots.length > 0 });
});
// Captures this month's real, currently-computed reliability indices into a
// permanent record -- the actual data a regulatory report should be built
// from, rather than a live number that changes every time someone looks.
// Call manually for now (Admin screen action); wire to a monthly cron once
// deployed for real.
api.post('/analytics/snapshot', requireRole('system_admin', 'oms_operator'), async (req, res) => {
  const now = new Date();
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const indices = computeIndices(await repo.incidents());
  await repo.saveMonthlySnapshot(monthKey, indices);
  await repo.audit(actor(req), 'analytics.snapshot', monthKey);
  res.json({ monthKey, ...indices, saved: true });
});
// P7.1 -- Supervisor dashboard: Mean Time To Restore, grouped by zone.
// Reads real incident_events history, not just current status, so this
// stays accurate for incidents that have moved on to Closed.
api.get('/analytics/mttr', async (req, res) => {
  const [incidents, events] = await Promise.all([repo.incidents(), repo.allIncidentEvents()]);
  const mttr = computeMTTR(incidents, events);
  res.json(mttr);
});
// P7.1 -- Supervisor dashboard: SLA compliance (resolved before/after deadline).
// FR-OMS-021 SMS log: every SMS the OMS recorded (customer, callback,
// officer, escalation), newest first. Numbers are stored masked.
api.get('/sms', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const rows = await db.any(
    `SELECT n.id, n.ts, n.incident_id, COALESCE(n.feeder, i.feeder) AS feeder, n.recipient, n.body, n.status, n.error, n.sent_by,
            COALESCE(n.kind, CASE WHEN n.subject = 'Restoration callback' THEN 'callback' ELSE 'customer' END) AS kind
     FROM notifications n LEFT JOIN incidents i ON i.id = n.incident_id
     WHERE n.channel = 'sms' ORDER BY n.ts DESC LIMIT $1`, [limit]);
  res.json({ driver: smsDriverName(), rows });
});

// Operator-composed SMS to a lineman / officer.
api.post('/sms', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  const b = req.body || {};
  const recipient = String(b.recipient || '').trim().slice(0, 80);
  const phone = String(b.phone || '').replace(/[^\d+]/g, '');
  const message = String(b.message || '').trim();
  const feeder = String(b.feeder || '').trim() || null;
  const incidentId = String(b.incidentId || '').trim() || null;
  if (!recipient) return res.status(400).json({ error: 'Recipient is required' });
  if (phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'A valid phone number (10+ digits) is required' });
  if (message.length < 3 || message.length > 500) return res.status(400).json({ error: 'Message must be 3-500 characters' });
  if (incidentId && !(await repo.incident(incidentId))) return res.status(400).json({ error: `Unknown incident ${incidentId}` });
  const label = `${recipient} (${maskPhone(phone)})`;
  const r = await sendSmsVia({ to: phone, body: message, label });
  const row = await db.one(
    `INSERT INTO notifications (id, incident_id, channel, recipient, subject, body, status, error, ts, feeder, kind, sent_by)
     VALUES ($/id/, $/incidentId/, 'sms', $/label/, NULL, $/message/, $/status/, $/error/, now(), $/feeder/, 'officer', $/by/)
     RETURNING id, ts, status`,
    { id: 'NOT' + nanoid(8), incidentId, label, message, status: r.status, error: r.error || null, feeder, by: actor(req) });
  if (incidentId) await repo.addIncidentEvent(incidentId, req.user, 'sms', `SMS to ${label}: ${message}`);
  bus.publish(TOPICS.SMS_LOGGED, { id: row.id, incidentId, kind: 'officer' });
  res.status(201).json({ ...row, recipient: label, driver: smsDriverName() });
});

// Live SLA escalation tracker (active incidents with an SLA clock).
api.get('/escalations', async (req, res) => res.json(await listEscalations()));

api.get('/analytics/sla', async (req, res) => {
  const [incidents, events] = await Promise.all([repo.incidents(), repo.allIncidentEvents()]);
  const sla = computeSLACompliance(incidents, events);
  res.json(sla);
});
// P7.1 -- Supervisor dashboard: crew productivity (jobs completed, avg time per job).
api.get('/analytics/crew-productivity', async (req, res) => {
  const [jobs, jobUpdates, crews] = await Promise.all([repo.jobs(), repo.allJobUpdates(), repo.crews()]);
  const productivity = computeCrewProductivity(jobs, jobUpdates, crews);
  res.json(productivity);
});
// P7.1 -- Supervisor dashboard: outage frequency by zone, split by severity.
api.get('/analytics/outage-frequency', async (req, res) => {
  const incidents = await repo.incidents();
  const freq = computeOutageFrequency(incidents);
  res.json(freq);
});
  
// ---------- Standard reports (Analytics -> Standard reports) ----------
// Outage History, Cause Analysis, Recurring Trouble, Worst-Performing Feeders/Devices,
// Closed Cases. Query: from, to, zone (+ windowDays/minCount for recurring, limit for worst);
// format=csv downloads the same report.
// ---------- daily reports in the client's formats (SAIFI/SAIDI, supply hours) ----------
// One row per feeder of the feeder register (imported from the client's sheet: npm run import:feeder-register),
// for one IST day. ?format=xlsx downloads the client's layout (infra/dailyReportXlsx.js).
api.get('/reports/daily', async (req, res) => {
  const info = await registerRepo.info();
  res.json({ kinds: Object.entries(DAILY_REPORTS).map(([kind, title]) => ({ kind, title })), register: info });
});
api.get('/reports/daily/:kind', async (req, res) => {
  if (!DAILY_REPORTS[req.params.kind]) return res.status(404).json({ error: `unknown report "${req.params.kind}"` });
  let day;
  try { day = istDay(req.query.date); } catch { return res.status(400).json({ error: 'date must be YYYY-MM-DD' }); }
  const register = await registerRepo.all();
  if (!register.length) return res.status(409).json({ error: 'The feeder register is empty: import the client sheet first (npm run import:feeder-register).', code: 'NO_REGISTER' });
  const report = buildDailyReport(req.params.kind, register, await repo.incidentsOverlapping(day.start, day.end), req.query.date);
  if (req.query.format === 'xlsx') {
    const buf = await dailyReportXlsx(report);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${dailyReportFileName(report)}"`);
    return res.send(Buffer.from(buf));
  }
  res.json(report);
});

api.get('/reports/standard', (req, res) => res.json(Object.entries(REPORTS).map(([kind, title]) => ({ kind, title }))));
api.get('/reports/standard/:kind', async (req, res) => {
  const { from, to, zone, windowDays, minCount, limit, format } = req.query;
  const r = buildStandardReport(req.params.kind, await repo.incidents(), { from, to, zone, windowDays, minCount, limit });
  if (!r) return res.status(404).json({ error: `unknown report "${req.params.kind}"` });
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${r.kind}-report.csv"`);
    return res.send(standardReportCsv(r));
  }
  res.json(r);
});

// ---------- P8.6g availability report (Admin -> System uptime) ----------
// Uptime for 24 h / 7 d / 30 d against the 99.9% target, per component, with outage periods.
api.get('/uptime', async (req, res) => {
  const now = Date.now();
  const rows = await db.any("SELECT ts, status, components FROM uptime_checks WHERE ts > now() - interval '30 days' ORDER BY ts");
  const windows = [['24h', 1], ['7d', 7], ['30d', 30]].map(([key, days]) => {
    const from = new Date(now - days * 86400000).toISOString();
    const r = computeUptime(rows, { from, to: new Date(now).toISOString(), intervalS: uptimeIntervalS() });
    return { key, days, ...r, allowedDownMin: allowedDownMin(days * 86400000), meetsTarget: r.pct === null ? null : r.pct >= TARGET_PCT };
  });
  res.json({ target: TARGET_PCT, intervalS: uptimeIntervalS(), current: await deepHealth(), windows,
    outages: windows[2].outages.slice(-50).reverse(), firstSample: rows[0]?.ts || null });
});

// ---------- Feeder managers (Admin -> Feeder managers) ----------
// One manager per feeder gets that feeder's outage / restoration SMS and report summaries.
// Phones are stored in full (needed to send) but only ever returned masked.
const FM_WRITE = requireRole('oms_operator', 'system_admin');
api.get('/feeder-managers', async (req, res) => {
  const [managers, feeders] = await Promise.all([
    db.any('SELECT feeder, name, phone, active, updated_by, updated_at FROM feeder_managers ORDER BY feeder'),
    db.any("SELECT DISTINCT feeder FROM incidents WHERE feeder IS NOT NULL AND feeder <> '' ORDER BY feeder"),
  ]);
  res.json({
    managers: managers.map(({ phone, ...m }) => ({ ...m, phone: maskPhone(phone) })),
    feeders: [...new Set([...feeders.map((f) => f.feeder), ...managers.map((m) => m.feeder)])].sort(),
  });
});
api.put('/feeder-managers/:feeder', FM_WRITE, async (req, res) => {
  const feeder = String(req.params.feeder || '').trim().slice(0, 60);
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const phone = String(b.phone || '').replace(/[^\d+]/g, '');
  const active = b.active !== false;
  if (!feeder) return res.status(400).json({ error: 'Feeder is required' });
  if (!name) return res.status(400).json({ error: 'Manager name is required' });
  const existing = await db.oneOrNone('SELECT phone FROM feeder_managers WHERE feeder = $1', [feeder]);
  // An edit may leave the phone blank to keep the stored one.
  if (!phone && !existing) return res.status(400).json({ error: 'A phone number is required' });
  if (phone && phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'A valid phone number (10+ digits) is required' });
  const row = await db.one(
    `INSERT INTO feeder_managers (feeder, name, phone, active, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (feeder) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, active = EXCLUDED.active,
       updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING feeder, name, phone, active, updated_by, updated_at`,
    [feeder, name, phone || existing.phone, active, actor(req)]);
  await repo.audit(actor(req), 'feeder_manager.set', `${feeder}: ${name} (${maskPhone(row.phone)})${active ? '' : ', inactive'}`);
  res.json({ ...row, phone: maskPhone(row.phone) });
});
api.delete('/feeder-managers/:feeder', FM_WRITE, async (req, res) => {
  const r = await db.result('DELETE FROM feeder_managers WHERE feeder = $1', [req.params.feeder]);
  if (!r.rowCount) return res.status(404).json({ error: 'No manager for that feeder' });
  await repo.audit(actor(req), 'feeder_manager.remove', req.params.feeder);
  res.status(204).end();
});
// Operator-sent SMS to the manager of an incident's feeder (incident drawer).
api.post('/incidents/:id/sms-feeder-manager', FM_WRITE, async (req, res) => {
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'Unknown incident' });
  if (!inc.feeder) return res.status(400).json({ error: 'This incident has no feeder' });
  const message = String(req.body?.message || '').trim() ||
    `GridQ: update on ${inc.id}, feeder ${inc.feeder}: status ${String(inc.status).replace('_', ' ')}, ~${inc.customers || 0} customers.`;
  if (message.length > 500) return res.status(400).json({ error: 'Message must be at most 500 characters' });
  const r = await smsFeederManager({ feeder: inc.feeder, body: message, incidentId: inc.id, subject: 'Operator message', by: actor(req) });
  if (!r) return res.status(404).json({ error: `No active manager set for feeder ${inc.feeder} (Admin -> Feeder managers)` });
  res.status(201).json({ ...r, driver: smsDriverName() });
});

// ---------- Report builder (Analytics -> Report builder) ----------
const specFrom = (b) => ({ columns: b.columns, filters: b.filters, groupBy: b.groupBy, sort: b.sort, from: b.from, to: b.to });
api.get('/report-builder/fields', (req, res) => res.json({ fields: fieldList(), ops: OPS }));
api.post('/report-builder/run', async (req, res) => {
  let result;
  try { result = runReport(await repo.incidents(), specFrom(req.body || {})); } catch (e) { return badSpec(res, e); }
  if (req.query.format === 'csv') {
    const name = String(req.body?.name || 'Custom report').slice(0, 80);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w-]+/g, '-').toLowerCase() || 'report'}.csv"`);
    return res.send(reportCsv(result, name));
  }
  res.json({ ...result, rows: result.rows.slice(0, 1000), truncated: result.rows.length > 1000 });
});
api.get('/report-builder/saved', async (req, res) =>
  res.json(await db.any('SELECT id, name, spec, created_by, created_at FROM saved_reports ORDER BY lower(name)')));
// Saving under an existing name (any case) replaces that report.
api.post('/report-builder/saved', FM_WRITE, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Give the report a name' });
  let spec;
  try { spec = validateSpec(specFrom(req.body?.spec || {})); } catch (e) { return badSpec(res, e); }
  const same = await db.oneOrNone('SELECT id FROM saved_reports WHERE lower(name) = lower($1)', [name]);
  const row = same
    ? await db.one('UPDATE saved_reports SET name = $2, spec = $3, created_by = $4, created_at = now() WHERE id = $1 RETURNING id, name, spec, created_by, created_at', [same.id, name, spec, actor(req)])
    : await db.one('INSERT INTO saved_reports (id, name, spec, created_by) VALUES ($1, $2, $3, $4) RETURNING id, name, spec, created_by, created_at', ['RPT' + nanoid(8), name, spec, actor(req)]);
  await repo.audit(actor(req), 'report.saved', name);
  res.status(same ? 200 : 201).json(row);
});
api.delete('/report-builder/saved/:id', FM_WRITE, async (req, res) => {
  const r = await db.result('DELETE FROM saved_reports WHERE id = $1', [req.params.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'No such saved report' });
  res.status(204).end();
});
// SMS each feeder manager their feeder's slice of the report.
api.post('/report-builder/sms', FM_WRITE, async (req, res) => {
  const name = String(req.body?.name || 'Custom report').trim().slice(0, 60);
  let list;
  try { list = feederSummaries(await repo.incidents(), specFrom(req.body?.spec || {}), name); } catch (e) { return badSpec(res, e); }
  const sent = [], noManager = [];
  for (const { feeder, body } of list) {
    const r = await smsFeederManager({ feeder, body, subject: `Report: ${name}`, by: actor(req) });
    if (r) sent.push({ feeder, recipient: r.recipient, status: r.status }); else noManager.push(feeder);
  }
  await repo.audit(actor(req), 'report.sms', `${name}: ${sent.length} sent, ${noManager.length} feeders without a manager`);
  res.json({ sent, noManager, driver: smsDriverName() });
});

// ---------- P7.2: regulatory reliability reports ----------
  api.get('/reports/reliability', requireRole('system_admin', 'oms_operator'), async (req, res) => {
    const { from, to, zone, assetType, format = 'json' } = req.query;
    const filters = { from, to, zone, assetType };
    const incidents = await repo.incidents();
    const indices = { ...computeIndices(incidents, filters), planned: computePlannedIndices(await repo.plannedOutagesForIndices(), filters) };
    const meta = { generatedAt: new Date().toISOString(), filters: indices.filters };

    if (format === 'csv') {
      const csv = buildCsv(indices, meta);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="reliability-report.csv"');
      return res.send(csv);
    }

    if (format === 'pdf') {
      const pdf = await buildPdf(indices, meta);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="reliability-report.pdf"');
      return res.send(pdf);
    }

    res.json({ ...indices, generatedAt: meta.generatedAt });
  });

  api.post('/reports/reliability/send-now', requireRole('system_admin'), async (req, res) => {
  try {
    await sendReportNow();
    res.json({ sent: true });
  } catch (err) {
    console.error(`[send-now] failed: ${describeError(err)}\n`, err?.stack || err);
    res.status(500).json({ sent: false, error: err.message });
  }
});
// ---------- crew app (mobile) ----------
api.get('/mobile/crews/:id/jobs', async (req, res) => {
  if (!crewAllowed(req, res, req.params.id)) return;
  // NOTE: was a sync `.map()` with a repo lookup inside - under async repo
  // calls that returns an array of unresolved Promises. Use Promise.all instead.
  const rawJobs = await repo.jobsForCrew(req.params.id);
  // OMS-03: the phone shows the priority dispatch planned with, not just the
  // job's own column (a Medical call on the incident makes it Critical).
  const jobs = await Promise.all(rawJobs.map(async (j) => {
    const { priority: effectivePriority, medical } = priorityInfo(j);
    // OMS-03: locked / undoUntil let the app show a finished job read-only or offer Reopen.
    return { ...j, effectivePriority, medical, incident: await repo.incident(j.incident_id), ...(await lockInfo(j)) };
  }));
  res.json(jobs);
});

api.get('/mobile/crews/:id', async (req, res) => {
  if (!crewAllowed(req, res, req.params.id)) return;
  const crew = await repo.crew(req.params.id);
  if (!crew) return res.status(404).json({ error: 'not found' });
  res.json(crew);
});

// Continuous background location ping from the crew's phone. Persists the
// crew's live lat/lon (the crews.geog column auto-updates via DB trigger,
// which is what nearestAvailableCrews() and the dispatch map already read).
api.post('/mobile/crews/:id/location', async (req, res) => {
  // Coerce: the older mobile-native-fixed app may send numeric strings.
  const lat = Number(req.body?.lat);
  const lon = Number(req.body?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return res.status(400).json({ error: 'lat/lon required' });
  }
  if (!crewAllowed(req, res, req.params.id)) return;
  const crew = await repo.crew(req.params.id);
  if (!crew) return res.status(404).json({ error: 'not found' });
  const updated = await repo.updateCrew(req.params.id, { lat, lon, location_updated_at: new Date().toISOString() });
  bus.publish(TOPICS.CREW_UPDATED, updated);
  res.json({ ok: true, crew: updated });
});

// Batched, offline-tolerant location upload. The phone records every GPS
// fix into a local queue (even with no network) and flushes it here in
// chunks once connectivity returns. Each point carries a client-generated
// id, so a retried batch is idempotent. The response acks every id the
// server is done with (stored, duplicate, or rejected as invalid) so the
// client can delete exactly those and never retries garbage forever.
// Validation rules live in domain/locations.js (shared with the map test server).

// A crew token may only report its own position. Tokens without a crew_id
// claim (demo accounts mapped by username) fall back to the route id.
const ownsCrew = (req, crewId) => !req.user?.crewId || req.user.crewId === crewId;

// When something the crew app sends actually happened. Queued offline
// updates carry `ts` (when it happened, phone clock) and `sentAt` (when it
// was sent, same clock); the difference is applied to the server's clock, so
// a phone whose clock is off still lands at the right time. No ts, an
// unparsable one, or one older than a week -> now. Never in the future.
const MAX_CLIENT_AGE_MS = 7 * 24 * 3600 * 1000;
function clientTime(ts, sentAt) {
  const now = Date.now();
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return new Date(now).toISOString();
  const s = Date.parse(sentAt);
  const at = Number.isFinite(s) ? now - (s - t) : t;
  if (at > now || now - at > MAX_CLIENT_AGE_MS) return new Date(now).toISOString();
  return new Date(at).toISOString();
}

api.post('/mobile/crews/:id/locations', async (req, res) => {
  const crewId = req.params.id;
  if (!ownsCrew(req, crewId)) return res.status(403).json({ error: 'cannot report location for another crew' });
  if (!crewAllowed(req, res, crewId)) return;
  const input = req.body?.points;
  if (!Array.isArray(input) || !input.length) return res.status(400).json({ error: 'points[] required' });
  if (input.length > MAX_LOCATION_BATCH) return res.status(413).json({ error: `max ${MAX_LOCATION_BATCH} points per batch` });

  const crew = await repo.crew(crewId);
  if (!crew) return res.status(404).json({ error: 'not found' });

  const { valid, ack } = parseLocationBatch(input);
  const inserted = await repo.addCrewLocations(crewId, valid);

  const newest = newestLivePoint(valid);
  if (newest && (await repo.updateCrewLivePosition(crewId, newest))) {
    bus.publish(TOPICS.CREW_UPDATED, await repo.crew(crewId));
  }

  res.json({ ack, inserted, rejected: input.length - valid.length });
});

// The crew app reports whether continuous tracking is running, so dispatch
// knows when a crew on duty is not being tracked (and why) instead of just
// seeing their position go stale. Signing out is off duty, not an alert.
const TRACKING_OFF_REASONS = {
  permission_denied: 'location permission was denied',
  background_permission_denied: 'background location ("Allow all the time") was denied',
  turned_off: 'the crew turned tracking off',
  location_services_off: "the phone's Location is switched off",
  start_failed: 'tracking failed to start on the phone',
  signed_out: 'the crew signed out',
};

api.post('/mobile/crews/:id/tracking', async (req, res) => {
  const crewId = req.params.id;
  if (!ownsCrew(req, crewId)) return res.status(403).json({ error: 'cannot report tracking for another crew' });
  if (!crewAllowed(req, res, crewId)) return;
  const { state, reason } = req.body || {};
  if (state !== 'on' && state !== 'off') return res.status(400).json({ error: 'state must be "on" or "off"' });
  if (state === 'off' && !TRACKING_OFF_REASONS[reason]) {
    return res.status(400).json({ error: `reason must be one of: ${Object.keys(TRACKING_OFF_REASONS).join(', ')}` });
  }
  const crew = await repo.crew(crewId);
  if (!crew) return res.status(404).json({ error: 'not found' });

  const trackingReason = state === 'off' ? reason : null;
  // The app re-reports on every start; only a real change notifies dispatch.
  if (crew.tracking_state === state && crew.tracking_reason === trackingReason) return res.json({ changed: false });

  const ts = new Date().toISOString();
  const updated = await repo.updateCrew(crewId, { tracking_state: state, tracking_reason: trackingReason, tracking_changed_at: ts });
  bus.publish(TOPICS.CREW_TRACKING_CHANGED, {
    crewId,
    crewName: crew.name,
    state,
    reason: trackingReason,
    reasonText: trackingReason ? TRACKING_OFF_REASONS[trackingReason] : null,
    alert: state === 'off' && trackingReason !== 'signed_out',
    ts,
  });
  bus.publish(TOPICS.CREW_UPDATED, updated);
  res.json({ changed: true });
});

// Errors the crew app recorded on the phone (src/lib/errorLog.js): written to
// the backend log, one line each, so a problem on a crew's phone can be found
// by crew id. Nothing is stored in the database.
api.post('/mobile/crews/:id/app-errors', async (req, res) => {
  const crewId = req.params.id;
  if (!ownsCrew(req, crewId)) return res.status(403).json({ error: 'cannot report errors for another crew' });
  if (!crewAllowed(req, res, crewId)) return;
  const parsed = parseAppErrors(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  for (const e of parsed.errors) {
    console.warn('[crew-app-error]', JSON.stringify({ crewId, user: actor(req), ...e }));
  }
  res.json({ stored: parsed.errors.length });
});

// Errors the web app caught in a browser (frontend/src/lib/errorReport.js): a screen that
// crashed, an uncaught error or rejected promise, a background load that failed. Same format and
// limits as the crew app's above; written to the backend log, one line each, with the user, so an
// operator's "the screen went blank" can be found and explained. Nothing is stored in the database.
api.post('/web-errors', async (req, res) => {
  const parsed = parseAppErrors(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  for (const e of parsed.errors) {
    console.warn('[web-app-error]', JSON.stringify({ user: actor(req), ...e }));
  }
  res.json({ stored: parsed.errors.length });
});

// Breadcrumb trail for dispatch, e.g. /mobile/crews/C003/track?from=...&to=...
api.get('/mobile/crews/:id/track', async (req, res) => {
  if (!crewAllowed(req, res, req.params.id)) return;
  const to = req.query.to ? new Date(req.query.to) : new Date();
  const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 12 * 3600 * 1000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return res.status(400).json({ error: 'invalid from/to' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 2000, 1), 10000);
  res.json(await repo.crewTrack(req.params.id, from.toISOString(), to.toISOString(), limit));
});

// ---------- in-house map server (vector map + "give me this area" API) ----------
// Forwarded to the internal map server; see routes/mapProxy.js. Sits under requireAuth like everything in /api.
api.use('/map', createMapRegionRoutes({ getNetwork: () => NETWORK, getCrew: (id) => repo.crew(id) }), mapProxy);

// ---------- offline map tile pack ----------
// Raster tiles for the crew app's offline map, pre-seeded once on the server
// by backend/scripts/fetch-tiles.mjs. Served behind the normal auth so this
// never becomes an open public tile server; phones download the pack from
// here (not from a third-party tile CDN) and then render fully offline.
const TILES_DIR = process.env.TILES_DIR || join(_dir, '..', '..', 'tiles');

api.get('/tiles/manifest', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile('manifest.json', { root: TILES_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'offline map pack has not been generated on the server' });
  });
});

// Road graph for offline routing on the phone (scripts/build-road-graph.mjs).
api.get('/tiles/roads.json', (req, res) => {
  res.sendFile('roads.json', { root: TILES_DIR, maxAge: '1d' }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'road graph has not been generated on the server' });
  });
});

// Road route between two points, e.g. /route?from=30.3243,78.0418&to=30.3476,78.0808
// Same graph and code the phone uses offline, so both give the same route.
// Reloads the graph when roads.json is regenerated.
let roadRouter = null;
let roadRouterMtime = 0;
function getRoadRouter() {
  const file = join(TILES_DIR, 'roads.json');
  let mtime;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    return null;
  }
  if (!roadRouter || mtime !== roadRouterMtime) {
    roadRouter = createRouter(JSON.parse(readFileSync(file, 'utf8')));
    roadRouterMtime = mtime;
  }
  return roadRouter;
}
const parsePoint = (value) => {
  const [lat, lon] = String(value ?? '').split(',').map(Number);
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
};

api.get('/route', (req, res) => {
  const from = parsePoint(req.query.from);
  const to = parsePoint(req.query.to);
  if (!from || !to) return res.status(400).json({ error: 'from and to must be "lat,lon"' });
  const router = getRoadRouter();
  if (!router) return res.status(503).json({ error: 'road graph has not been generated on the server' });
  const route = router.route(from, to);
  if (!route) return res.status(404).json({ error: 'no road route between these points (outside the mapped area?)' });
  res.json({ ...route, source: 'server' });
});

// Live road route from each crew to its assigned incident (Network Map,
// "Crew routes"). Cached per crew and job; recomputed only after the crew
// has moved 75 m, so the dashboard can ask on every crew.updated.
const crewRoutes = createCrewRoutes({ getRouter: getRoadRouter });
api.get('/crew-routes', async (req, res) => {
  try {
    // only the crews' own jobs: repo.incidents() reads the whole history, which a storm makes large (bounded lists, #64)
    const crews = await repo.crews();
    const incidents = await repo.incidentsByIds([...new Set(crews.map((c) => c.job_id).filter(Boolean))]);
    res.json({ routes: crewRoutes.compute(crews, incidents) });
  } catch (e) {
    console.error('[crew-routes]', e);
    res.status(500).json({ error: 'could not compute crew routes' });
  }
});

api.get('/tiles/:z/:x/:y.:ext(png|webp)', (req, res) => {
  const tile = parseTileParams(req.params);
  if (!tile) return res.status(400).json({ error: 'invalid tile' });
  res.sendFile(`${tile.z}/${tile.x}/${tile.y}.${req.params.ext}`, { root: TILES_DIR, maxAge: '1d', dotfiles: 'deny' }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

api.get('/mobile/crews/:id/messages', async (req, res) => {
  const crew = await repo.crew(req.params.id);
  if (!crew) return res.status(404).json({ error: 'not found' });
  res.json(await repo.messagesForCrew(req.params.id));
});

api.get('/mobile/jobs/:id/messages', async (req, res) => {
  const job = await repo.job(req.params.id);
  if (!job) return res.status(404).json({ error: 'not found' });
  res.json(job.incident_id ? await repo.messages(job.incident_id) : []);
});

api.get('/mobile/jobs/:id/history', async (req, res) => {
  if (!(await jobFor(req, res))) return;
  res.json(await repo.jobUpdates(req.params.id));
});

api.post('/mobile/jobs/:id/assets/scans', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  const { rawValue, assetId, assetDetails, lat, lon, crewId, scannedAt, sentAt } = req.body || {};
  if (!rawValue || typeof rawValue !== 'string') {
    return res.status(400).json({ error: 'rawValue is required' });
  }
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) {
    return res.status(400).json({ error: 'latitude and longitude are required' });
  }
  // A crew is the token's crew; only the control room may name one in the body.
  const scanCrew = req.user?.crewId || (isOperator(req.user) && typeof crewId === 'string' ? crewId : null) || job.crew_id || null;
  const scannedTs = clientTime(scannedAt, sentAt);
  // A scan that reaches a locked job is kept but marked and hidden from the crew.
  const info = await lockInfo(job);
  const locked = info.locked;
  const scan = await repo.addAssetScan({
    id: `AS${Date.now()}${Math.random().toString(36).slice(2, 8)}`,
    job_id: job.id,
    crew_id: scanCrew,
    asset_id: assetId || rawValue,
    raw_value: rawValue,
    asset_details: assetDetails && typeof assetDetails === 'object' ? assetDetails : {},
    lat: Number(lat),
    lon: Number(lon),
    scanned_at: scannedTs,
    not_applied_reason: locked ? lockReason(info) : null,
  });
  bus.publish(TOPICS.JOB_UPDATED, job); // dashboard's asset-scan panel refreshes
  if (locked) return notApplied(res, job, { kind: 'scan', clientTs: scannedTs, rawTs: scannedAt, reason: lockReason(info), detail: `QR scan ${scan.asset_id} (kept, id ${scan.id})` });
  res.status(201).json({ ...scan, applied: true });
});

api.get('/mobile/jobs/:id/assets/scans', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  res.json(await repo.assetScansForJob(job.id, isOperator(req.user)));
});

// Compress every incoming photo before PostgreSQL storage.
api.post('/mobile/jobs/:id/photos', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  const { dataUrl, lat, lon, note, technicianId, metadata, capturedAt, sentAt } = req.body || {};
  if (!dataUrl || typeof dataUrl !== 'string') {
    return res.status(400).json({ error: 'dataUrl required' });
  }
  const capturedTs = clientTime(capturedAt, sentAt);
  // Stamped on the photo: the stage tag (work started / finished), where and when.
  const stage = PHOTO_STAGES[metadata?.stage] ? metadata.stage : null;
  let original, image;
  try {
    original = decodePhotoDataUrl(dataUrl);
    image = await compressPhoto(original.buffer, { stage, lat, lon, at: capturedTs });
  } catch (e) {
    return res.status(400).json({ error: `invalid image: ${e.message}` });
  }
  // A photo that reaches a locked job is kept but marked and hidden from the crew.
  const info = await lockInfo(job);
  const photo = await repo.addJobPhoto(req.params.id, {
    image, originalContentType: original.contentType, originalBytes: original.buffer.length,
  }, lat, lon, note, technicianId, { ...(metadata ?? {}), stage, watermarked: true }, capturedTs, info.locked ? lockReason(info) : null);
  if (info.locked) return notApplied(res, job, { kind: 'photo', clientTs: capturedTs, rawTs: capturedAt, reason: lockReason(info), detail: `photo (kept, id ${photo.id})` });
  if (job.incident_id) bus.publish(TOPICS.JOB_UPDATED, job); // dashboard's photo panel refreshes
  res.status(201).json({ ...photo, applied: true });
});

// List photo metadata for a job
api.get('/mobile/jobs/:id/photos', async (req, res) => {
  if (!(await jobFor(req, res))) return;
  res.json(await repo.jobPhotos(req.params.id, isOperator(req.user)));
});

// Fetch one full photo (data URL) by id
api.get('/mobile/photos/:photoId', async (req, res) => {
  const row = await repo.jobPhotoById(req.params.photoId);
  if (!row) return res.status(404).json({ error: 'not found' });
  req.params.id = row.job_id;
  if (!(await jobFor(req, res))) return;
  const { image_data, ...photo } = row;
  // Compressed rows keep only the bytes; rebuild the data URL the dashboard expects.
  if (image_data) photo.data_url = `data:${row.content_type};base64,${image_data.toString('base64')}`;
  res.json(photo);
});

api.patch('/mobile/jobs/:id/status', async (req, res) => {
  const job = await repo.job(req.params.id);
  if (!job) return res.status(404).json({ error: 'not found' });
  // OMS-03: a job can be reassigned while a phone is offline. Refuse an
  // update from a crew that no longer holds the job (or for a job left
  // unassigned) instead of letting it move another crew's work. Same rules
  // as plannedOutages.js: a crew is the verified crew_id claim of a
  // field_crew token (never the request body); other logins get 403. The
  // control room may update on a crew's behalf, and its crewId (sent by the
  // crew app's demo login) is still checked so a stale queue item is refused.
  const who = req.user || {};
  const operator = isOperator(who);
  if (!operator) {
    if (!who.roles?.includes('field_crew')) return res.status(403).json({ code: 'FORBIDDEN', message: 'only the assigned crew or the control room can update a job' });
    if (!who.crewId) return res.status(403).json({ code: 'NO_CREW_ID', message: 'this login has no crew id; sign in with a crew account' });
  }
  const namedCrew = operator ? (typeof req.body?.crewId === 'string' ? req.body.crewId : null) : who.crewId;
  const notYours = () => res.status(409).json({ code: 'NOT_YOUR_JOB', message: 'this job was reassigned to another crew' });
  if (job.crew_id == null || (namedCrew && namedCrew !== job.crew_id)) return notYours();
  const { lat, lon, note } = req.body || {};
  // OMS-03: the server decides (domain/jobWorkflow.js). An unknown status is
  // malformed (400); a late, backward, identical or locked one is answered
  // 200 { applied:false, reason } so the phone's queue drops it.
  const status = normalizeStatus(req.body?.status);
  if (!isCrewStatus(status)) return res.status(400).json({ code: 'BAD_STATUS', message: 'status must be one of: Acknowledged, En Route, On Site, Work Started, Work Complete (or Work Finished)' });
  // When the crew made the change, which is earlier than now if the phone
  // was offline and this comes from its pending-sync queue.
  const ts = clientTime(req.body?.ts, req.body?.sentAt);
  const source = operator ? 'dispatch' : 'crew';
  const info = await lockInfo(job);
  if (info.locked) return notApplied(res, job, { kind: 'status', status, clientTs: ts, rawTs: req.body?.ts, reason: lockReason(info) });
  // On Site / Work Started only from the site (the position the phone sent,
  // taken when the crew pressed the button). A Work Complete that skips On
  // Site (the job never got there on the server) is checked as On Site, so
  // the crew can't close a job it was never at. The control room is not checked.
  if (!operator) {
    const skipsSite = status === 'Work Complete' && !SITE_STATUSES.includes(job.status);
    const checkAs = skipsSite ? 'On Site' : status;
    const inc = job.incident_id ? await repo.incident(job.incident_id) : null;
    const away = siteCheck({ status: checkAs, site: inc, lat, lon });
    if (away) {
      if (job.incident_id) {
        await repo.addIncidentEvent(job.incident_id, req.user, 'field', `${status} refused for job ${job.id}: ${away.message}`, ts);
        await notifyCrew(job.incident_id, `${status} was not accepted for job ${job.id}: ${away.message}. Go to the site first.`);
      }
      return res.status(409).json(away);
    }
  }

  // Decided on the job as it is now; the write only lands if the job is still
  // on this crew and at that status, else it is decided again on the new state.
  let current = job, decision, written;
  for (let attempt = 0; attempt < 3; attempt++) {
    decision = decideStatus({ current: current.status, next: status, ts, latestCrewTs: await repo.latestCrewUpdateTs(job.id) });
    if (!decision.applied) break;
    const patch = { status, updated_at: new Date(Math.max(Date.parse(ts), Date.parse(current.updated_at || 0) || 0)).toISOString() };
    if (status === 'Work Complete') patch.completed_at = new Date().toISOString(); // server time: starts the undo window
    written = await repo.updateJobIf(job.id, current.crew_id, current.status, patch);
    if (written) break;
    current = await repo.job(job.id);
    if (!current || current.crew_id !== job.crew_id) return notYours();
  }
  if (!decision.applied) {
    if (!decision.notify) {
      const now = await repo.job(job.id);
      return res.json({ ...now, applied: false, reason: decision.reason, job: now, ...(await lockInfo(now)) });
    }
    return notApplied(res, job, { kind: 'status', status, clientTs: ts, rawTs: req.body?.ts, reason: decision.reason });
  }
  if (!written) return res.status(503).json({ code: 'BUSY', message: 'the job kept changing; try again' });

  const skipped = decision.skipped.length ? ` (skipped ${decision.skipped.join(', ')})` : '';
  await repo.addJobUpdate(job.id, status, lat ?? null, lon ?? null, [note, skipped.trim()].filter(Boolean).join(' ') || null, ts, source);
  if (job.incident_id) await repo.addIncidentEvent(job.incident_id, req.user, 'field', 'Status: ' + status + skipped, ts);
  // reflect crew status + incident progress back to control room (an
  // off-shift crew stays off_shift: availability is the dispatcher's call)
  // A fault job's Work Complete keeps the crew in_service at the site: the job
  // is done only once the control room verifies it (incident resolved), and
  // that frees the crew (releaseVerifiedCrews). A job with no incident to
  // verify frees the crew at once.
  const awaitsVerification = status === 'Work Complete' && !!job.incident_id;
  const map = { 'En Route': 'in_transit', 'On Site': 'in_service', 'Work Started': 'in_service', 'Work Complete': awaitsVerification ? 'in_service' : 'available' };
  if (map[status] && (await repo.crew(written.crew_id))?.on_shift !== false) await repo.updateCrew(written.crew_id, { status: map[status] });
  // A finished job: point the crew at its next active job (a rebalance can
  // leave several), back to in_transit if one remains.
  if (!isActive({ status }) && !awaitsVerification) await repo.syncCrew(written.crew_id);
  // A skipped On Site still means the crew got there.
  if ((status === 'On Site' || status === 'Work Started') && job.incident_id) {
    const inc = await repo.incident(job.incident_id);
    if (inc && ['open', 'dispatched'].includes(inc.status)) await repo.updateIncident(job.incident_id, { status: 'in_progress' });
  }
  if (status === 'Work Complete' && job.incident_id) {
    await repo.updateIncident(job.incident_id, { status: 'pending' });
    await repo.addIncidentEvent(job.incident_id, req.user, 'field', 'Work complete - awaiting verification', ts);
    await notifyCrew(job.incident_id, `Job ${job.id}: work complete received. Stay at the site until the control room verifies it; you will get a message here.`);
  }
  if (job.incident_id) await cacheDel('indicators');
  const updated = await repo.job(job.id);
  const updatedCrew = await repo.crew(written.crew_id);
  bus.publish(TOPICS.JOB_UPDATED, updated);
  bus.publish(TOPICS.CREW_UPDATED, updatedCrew);
  if (job.incident_id) bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(job.incident_id));
  // The job's fields stay at the top level for app versions that read them there.
  res.json({ ...updated, applied: true, skipped: decision.skipped, job: updated, ...(await lockInfo(updated)) });
});

// ---------- OMS-03: completion form, undo, return for correction ----------
// Fault jobs only; planned-outage jobs have their own close-out (permits).
const notAFaultJob = (res) => res.status(409).json({ code: 'NOT_A_FAULT_JOB', message: 'planned-outage jobs are closed out through their permit' });
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
// A checklist as the crew app sends it: [{ label, checked, at }]. Returns the
// stored shape, or null when it is not a list of { label: string, checked: boolean }.
const checklistItems = (v) => (Array.isArray(v) && v.every((x) => isObj(x) && typeof x.label === 'string' && typeof x.checked === 'boolean')
  ? v.map((x) => ({ label: x.label, checked: x.checked, at: typeof x.at === 'string' ? x.at : null }))
  : null);

// The crew's completion form (diagnosis, parts used, restored, sign-off).
// Optional for now: a job reaches Work Complete without it. Idempotent: the
// same clientRequestId (or, without one, the same job + submittedAt) returns
// the stored row instead of adding another.
api.post('/mobile/jobs/:id/completion', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  const info = await lockInfo(job);
  if (info.planned) return notAFaultJob(res);
  const b = req.body || {};
  if (b.diagnosis != null && !isObj(b.diagnosis)) return res.status(400).json({ code: 'BAD_REQUEST', message: 'diagnosis must be an object' });
  if (b.partsUsed != null && !Array.isArray(b.partsUsed)) return res.status(400).json({ code: 'BAD_REQUEST', message: 'partsUsed must be a list' });
  if (b.signOff != null && !isObj(b.signOff)) return res.status(400).json({ code: 'BAD_REQUEST', message: 'signOff must be an object' });
  if (b.restored != null && !RESTORED.includes(b.restored)) return res.status(400).json({ code: 'BAD_REQUEST', message: 'restored must be yes, partial or no' });
  const checklist = b.checklist == null ? null : checklistItems(b.checklist);
  if (b.checklist != null && !checklist) return res.status(400).json({ code: 'BAD_REQUEST', message: 'checklist must be a list of { label, checked }' });
  const submittedAt = clientTime(b.submittedAt, b.sentAt);
  const clientRequestId = typeof b.clientRequestId === 'string' && b.clientRequestId ? b.clientRequestId : `${job.id}@${submittedAt}`;
  if (info.locked) return notApplied(res, job, { kind: 'completion', clientTs: submittedAt, rawTs: b.submittedAt, reason: lockReason(info) });
  if (!['Work Started', 'Work Complete'].includes(job.status)) {
    return notApplied(res, job, { kind: 'completion', clientTs: submittedAt, rawTs: b.submittedAt, reason: `job is ${job.status}, not started` });
  }
  const { row, created } = await repo.addJobCompletion({
    job_id: job.id, incident_id: job.incident_id, crew_id: job.crew_id, client_request_id: clientRequestId,
    diagnosis: b.diagnosis ?? null, parts_used: b.partsUsed ?? null, restored: b.restored ?? null, sign_off: b.signOff ?? null, checklist,
    submitted_at: submittedAt, submitted_by: req.user?.username || null,
  });
  if (created && job.incident_id) {
    const restored = row.restored ? `, supply restored: ${row.restored}` : '';
    await repo.addIncidentEvent(job.incident_id, req.user, 'field', `Field completion report submitted for job ${job.id}${restored}`, submittedAt);
    bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(job.incident_id));
  }
  bus.publish(TOPICS.JOB_UPDATED, await repo.job(job.id));
  res.status(created ? 201 : 200).json({ applied: true, duplicate: !created, completion: row });
});

api.get('/mobile/jobs/:id/completion', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  res.json(await repo.jobCompletions(job.id));
});

// The pre-work priority checklist, ticked before Work Started (so it cannot
// ride on the completion form). A record for the timeline, not a lock: the
// phone gates its own UI. The event note is a summary line, a newline, then
// the items as JSON, so the dashboard can list them. A resend of the same
// ticks (same labels and times) adds no second event.
api.post('/mobile/jobs/:id/checklist', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  const b = req.body || {};
  const items = checklistItems(b.items);
  if (!items || !items.length) return res.status(400).json({ code: 'BAD_REQUEST', message: 'items must be a non-empty list of { label, checked }' });
  const passedAt = clientTime(b.passedAt, b.sentAt);
  const done = items.filter((x) => x.checked).length;
  const note = `Priority checklist ${done === items.length ? 'passed' : 'incomplete'} (${done}/${items.length}) for job ${job.id}\n${JSON.stringify(items)}`;
  let event = null, duplicate = false;
  if (job.incident_id) {
    event = (await repo.incidentEvents(job.incident_id)).find((e) => e.kind === 'checklist' && e.note === note) || null;
    duplicate = !!event;
    if (!event) {
      event = await repo.addIncidentEvent(job.incident_id, req.user, 'checklist', note, passedAt);
      bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(job.incident_id));
    }
  }
  res.status(event && !duplicate ? 201 : 200).json({ ...job, applied: true, duplicate, job, event });
});

// Undo: the crew reopens its own finished job while the window is open
// (JOB_UNDO_WINDOW_MIN, default 10) and the incident is still pending.
api.post('/mobile/jobs/:id/reopen', async (req, res) => {
  const job = await jobFor(req, res);
  if (!job) return;
  const info = await lockInfo(job);
  if (info.planned) return notAFaultJob(res);
  const who = req.user || {};
  const now = new Date().toISOString();
  if (job.status !== 'Work Complete') return notApplied(res, job, { kind: 'reopen', clientTs: now, reason: `job is ${job.status}, not completed` });
  if (!info.undoUntil) return notApplied(res, job, { kind: 'reopen', clientTs: now, reason: 'job locked' });
  const written = await repo.updateJobIf(job.id, job.crew_id, 'Work Complete', { status: 'Work Started', completed_at: null, updated_at: now });
  if (!written) return notApplied(res, job, { kind: 'reopen', clientTs: now, reason: 'job changed meanwhile' });
  const by = actor(req);
  await repo.addJobUpdate(job.id, 'Work Started', null, null, `Reopened by ${by} (undo of Work Complete)`, now, isOperator(who) ? 'dispatch' : 'crew');
  if ((await repo.crew(job.crew_id))?.on_shift !== false) await repo.updateCrew(job.crew_id, { status: 'in_service' });
  await repo.syncCrew(job.crew_id);
  if (job.incident_id) {
    await repo.updateIncident(job.incident_id, { status: 'in_progress' });
    await repo.addIncidentEvent(job.incident_id, req.user, 'field', `Crew reopened job ${job.id} (undo of Work Complete); back to In Progress`, now);
    await cacheDel('indicators');
  }
  await repo.audit(by, 'job.reopen', job.id);
  const updated = await repo.job(job.id);
  bus.publish(TOPICS.JOB_UPDATED, updated);
  bus.publish(TOPICS.CREW_UPDATED, await repo.crew(job.crew_id));
  if (job.incident_id) bus.publish(TOPICS.INCIDENT_UPDATED, await repo.incident(job.incident_id));
  res.json({ ...updated, applied: true, job: updated, ...(await lockInfo(updated)) });
});

// The dispatcher sends a Pending Verification fault incident back to its
// crew: incident -> in_progress, the completed job -> Requires Revisit (the
// crew starts again), crew -> in_service. Reason required.
api.post('/incidents/:id/return-for-correction', requireRole('oms_operator', 'system_admin'), async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason) return res.status(400).json({ code: 'REASON_REQUIRED', message: 'say what needs correcting' });
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  if (await repo.isPlannedIncident(inc.id)) return notAFaultJob(res);
  if (inc.status !== 'pending') return res.status(409).json({ code: 'NOT_PENDING', message: 'only a Pending Verification incident can be returned for correction' });
  const job = (await repo.jobsForIncident(inc.id)).find((j) => j.status === 'Work Complete' && j.crew_id);
  if (!job) return res.status(409).json({ code: 'NO_COMPLETED_JOB', message: 'this incident has no completed crew job to return' });
  const by = actor(req);
  const now = new Date().toISOString();
  const written = await repo.updateJobIf(job.id, job.crew_id, 'Work Complete', { status: 'Requires Revisit', completed_at: null, updated_at: now });
  if (!written) return res.status(409).json({ code: 'JOB_CHANGED', message: 'the job changed meanwhile; reload and try again' });
  await repo.addJobUpdate(job.id, 'Requires Revisit', null, null, `Returned for correction by ${by}: ${reason}`, now, 'dispatch');
  if ((await repo.crew(job.crew_id))?.on_shift !== false) await repo.updateCrew(job.crew_id, { status: 'in_service' });
  await repo.syncCrew(job.crew_id);
  await repo.updateIncident(inc.id, { status: 'in_progress' });
  await repo.addIncidentEvent(inc.id, req.user, 'status', `Returned for correction (job ${job.id}): ${reason}`, now);
  await notifyCrew(inc.id, `Job ${job.id} was RETURNED by the control room: ${reason}. Go back to the job and redo it.`);
  await repo.audit(by, 'incident.return_for_correction', inc.id);
  await cacheDel('indicators');
  const updated = await repo.incident(inc.id);
  const updatedJob = await repo.job(job.id);
  bus.publish(TOPICS.JOB_UPDATED, updatedJob);
  bus.publish(TOPICS.CREW_UPDATED, await repo.crew(job.crew_id));
  bus.publish(TOPICS.INCIDENT_UPDATED, updated);
  res.json({ incident: updated, job: updatedJob });
});

// The dashboard's "Field completion report": every crew job of the incident
// with its lock state, newest completion form, and the photos/scans that
// reached it after it was locked (kept, not applied).
api.get('/incidents/:id/field-report', async (req, res) => {
  const inc = await repo.incident(req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  const jobs = await repo.jobsForIncident(inc.id);
  res.json(await Promise.all(jobs.map(async (j) => ({
    job: j,
    ...(await lockInfo(j)),
    completions: await repo.jobCompletions(j.id),
    notApplied: {
      photos: (await repo.jobPhotos(j.id, true)).filter((p) => p.not_applied_reason),
      scans: (await repo.assetScansForJob(j.id, true)).filter((x) => x.not_applied_reason),
    },
  }))));
});

// ---------- OMS-03: daily work orders ----------
// One per crew per working day (domain/workOrder.js). The crew lead starts
// the day and ends it; both are idempotent by clientRequestId and answered
// 200 { applied:false, reason } when they don't apply (already started,
// closed, not started), so the phone's pending sync drops a stale resend.
const badRequest = (res, message, code = 'BAD_REQUEST') => res.status(400).json({ code, message });

// The day as the crew or the control room sees it: the work order (or a
// not-started placeholder), the day's jobs in working order, and a summary.
async function workOrderView(crewId, date) {
  const row = await repo.workOrder(crewId, date);
  const day = wo.dayJobs(await repo.jobsForCrew(crewId), date);
  const brief = (j) => ({ id: j.id, incidentId: j.incident_id ?? null, status: j.status, priority: priorityInfo(j).priority, estimatedDurationMin: j.estimated_duration_min ?? null });
  return {
    workOrder: row || { id: wo.workOrderId(crewId, date), crew_id: crewId, work_date: date, status: 'not_started' },
    jobs: { open: day.open.map(brief), done: day.done.map(brief) },
    summary: wo.summarize(day),
  };
}

// The date in the body or query, else today; null (after a 400) if malformed.
function workDateFrom(res, value) {
  if (value == null || value === '') return wo.workDate();
  if (!wo.isWorkDate(value)) { badRequest(res, 'date must be YYYY-MM-DD', 'BAD_DATE'); return null; }
  return value;
}

api.get('/mobile/crews/:id/work-order', async (req, res) => {
  if (!crewAllowed(req, res, req.params.id)) return;
  const date = workDateFrom(res, req.query.date);
  if (!date) return;
  if (!(await repo.crew(req.params.id))) return res.status(404).json({ error: 'not found' });
  res.json(await workOrderView(req.params.id, date));
});

api.post('/mobile/crews/:id/work-order/start', async (req, res) => {
  const crewId = req.params.id;
  if (!crewAllowed(req, res, crewId)) return;
  const b = req.body || {};
  const date = workDateFrom(res, b.date);
  if (!date) return;
  if (!(await repo.crew(crewId))) return res.status(404).json({ error: 'not found' });
  const form = wo.parseStart(b);
  if (form.error) return badRequest(res, form.error, form.code);
  const startedAt = clientTime(b.startedAt, b.sentAt);
  const clientRequestId = typeof b.clientRequestId === 'string' && b.clientRequestId ? b.clientRequestId : `${crewId}@${date}@start@${startedAt}`;
  const answer = async (status, extra) => res.status(status).json({ ...extra, ...(await workOrderView(crewId, date)) });
  if (!wo.dateAllowed(date)) return answer(200, { applied: false, reason: `work date ${date} is not open` });
  const lat = Number(b.lat), lon = Number(b.lon);
  const { row, created } = await repo.startWorkOrder({
    id: wo.workOrderId(crewId, date), crew_id: crewId, work_date: date,
    members: form.members, start_checks: form.checks, start_note: form.note,
    started_at: startedAt, started_by: req.user?.username || null,
    start_lat: Number.isFinite(lat) ? lat : null, start_lon: Number.isFinite(lon) ? lon : null,
    start_client_id: clientRequestId,
  });
  if (!created) {
    if (row?.start_client_id === clientRequestId) return answer(200, { applied: true, duplicate: true });
    return answer(200, { applied: false, reason: row?.status === 'closed' ? 'day already ended' : 'day already started' });
  }
  await repo.audit(actor(req), 'work_order.start', row.id);
  bus.publish(TOPICS.CREW_UPDATED, await repo.crew(crewId));
  answer(201, { applied: true });
});

api.post('/mobile/crews/:id/work-order/close', async (req, res) => {
  const crewId = req.params.id;
  if (!crewAllowed(req, res, crewId)) return;
  const b = req.body || {};
  const date = workDateFrom(res, b.date);
  if (!date) return;
  if (!(await repo.crew(crewId))) return res.status(404).json({ error: 'not found' });
  const form = wo.parseClose(b);
  if (form.error) return badRequest(res, form.error);
  const closedAt = clientTime(b.closedAt, b.sentAt);
  const clientRequestId = typeof b.clientRequestId === 'string' && b.clientRequestId ? b.clientRequestId : `${crewId}@${date}@close@${closedAt}`;
  const answer = async (status, extra) => res.status(status).json({ ...extra, ...(await workOrderView(crewId, date)) });
  const current = await repo.workOrder(crewId, date);
  if (!current) return answer(200, { applied: false, reason: 'day not started' });
  if (current.status === 'closed') {
    if (current.close_client_id === clientRequestId) return answer(200, { applied: true, duplicate: true });
    return answer(200, { applied: false, reason: 'day already ended' });
  }
  const day = wo.dayJobs(await repo.jobsForCrew(crewId), date);
  const closed = await repo.closeWorkOrderIf(current.id, {
    closed_at: closedAt, closed_by: req.user?.username || null, close_remarks: form.remarks,
    close_sign_off: form.signOff, close_snapshot: wo.closeSnapshot(day, form.carryOver), close_client_id: clientRequestId,
  });
  if (!closed) return answer(200, { applied: false, reason: 'day already ended' });
  await repo.audit(actor(req), 'work_order.close', closed.id);
  bus.publish(TOPICS.CREW_UPDATED, await repo.crew(crewId));
  answer(200, { applied: true });
});

// The control room's view of every crew's day.
api.get('/work-orders', requireRole('oms_operator', 'system_admin', 'field_crew_coordinator'), async (req, res) => {
  const date = workDateFrom(res, req.query.date);
  if (!date) return;
  const crews = await repo.crews();
  res.json({ date, crews: await Promise.all(crews.map(async (c) => ({ crew: { id: c.id, name: c.name, lead: c.lead }, ...(await workOrderView(c.id, date)) }))) });
});

// ---------- admin ----------
api.get('/audit', requireRole('system_admin'), async (req, res) => res.json(await repo.auditLog()));

async function pushIndices() {
  await cacheDel('indicators');
  bus.publish(TOPICS.INDICES_UPDATED, computeIndices(await repo.incidents()));
}
export { pushIndices };