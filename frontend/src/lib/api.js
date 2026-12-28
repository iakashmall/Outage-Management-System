import { io } from 'socket.io-client';
import { authHeader, freshAuthHeader, refreshToken } from './auth.js';

const BASE = '/api';
export async function req(method, path, body, retried = false) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(await freshAuthHeader()) },
    body: body ? JSON.stringify(body) : undefined,
  });
  // The server can still reject a token we thought was valid (clock skew, session revoked): renew it once and
  // retry. A 401 is answered before anything is processed, so the retry is safe.
  if (r.status === 401 && !retried) {
    try { await refreshToken(true); return req(method, path, body, true); } catch { /* sign-in redirect triggered */ }
  }
  const data = await r.json().catch(() => ({}));
  // requestId: the backend's id for this call (also in its log line). On a server error, show its first 8
  // characters so a user can quote it and an admin can find the call: docker compose logs oms-backend | grep <ref>.
  if (!r.ok) {
    const ref = r.status >= 500 && data.requestId ? ` (ref ${String(data.requestId).slice(0, 8)})` : '';
    throw Object.assign(new Error((data.error || r.statusText) + ref), { data, status: r.status, requestId: data.requestId });
  }
  return data;
}
async function exportReliabilityReport(format, filters = {}) {
  const params = new URLSearchParams({ format, ...filters });
  const r = await fetch(`${BASE}/reports/reliability?${params}`, {
    method: 'GET',
    headers: { ...(await freshAuthHeader()) },
  });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    throw Object.assign(new Error(data.error || r.statusText), { data, status: r.status });
  }
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `reliability-report.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
// Downloads a file from the API (with the login token) under the name the server gives it.
export async function download(path, fallbackName, body) {
  const r = await fetch(`${BASE}${path}`, body
    ? { method: 'POST', headers: { 'content-type': 'application/json', ...(await freshAuthHeader()) }, body: JSON.stringify(body) }
    : { headers: { ...(await freshAuthHeader()) } });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    throw Object.assign(new Error(data.error || r.statusText), { data, status: r.status });
  }
  const name = (r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || fallbackName;
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v != null));
// Daily reports in the client's formats (SAIFI/SAIDI, supply hours): JSON for the screen, .xlsx in the client's layout.
const exportDailyReport = (kind, date) => download(`/reports/daily/${kind}?${new URLSearchParams({ date, format: 'xlsx' })}`, `${date}_${kind}.xlsx`);
const exportStandardReport = (kind, params = {}) => download(`/reports/standard/${kind}?${new URLSearchParams({ ...clean(params), format: 'csv' })}`, `${kind}-report.csv`);
const exportFeederKpi = (params = {}) => download(`/analytics/feeder-kpi/export?${new URLSearchParams(params)}`, 'feeder-kpi.csv');
const exportFeederKpiPdf = (params = {}, feeders = []) => {
  const { feeder, ...rest } = params; // the PDF names its own feeders
  return download(`/analytics/feeder-kpi/export.pdf?${new URLSearchParams({ ...rest, feeders: feeders.join(',') })}`, 'feeder-kpi.pdf');
};
// GET returning { data, headers }: for lists whose true totals come in headers.
async function reqWithHeaders(path, retried = false) {
  const r = await fetch(BASE + path, { headers: { ...(await freshAuthHeader()) } });
  if (r.status === 401 && !retried) {
    try { await refreshToken(true); return reqWithHeaders(path, true); } catch { /* sign-in redirect triggered */ }
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText), { data, status: r.status });
  return { data, headers: r.headers };
}
export const api = {
  // Live view: unfinished incidents + those opened/resolved in the last 24 h (the server's default).
  incidents: () => req('GET', '/incidents'),
  // Full history: Analytics only.
  incidentsAll: () => req('GET', '/incidents?scope=all'),
  // Search over all incidents, newest 20.
  searchIncidents: (q) => req('GET', `/incidents?${new URLSearchParams({ q, limit: 20 })}`),
  smsLog: () => req('GET', '/sms'),
  sendSms: (b) => req('POST', '/sms', b),
  escalations: () => req('GET', '/escalations'),
  incident: (id) => req('GET', `/incidents/${id}`),
  createIncident: (b) => req('POST', '/incidents', b),
  setStatus: (id, status, note) => req('PATCH', `/incidents/${id}/status`, { status, note }),
  // extra (OMS-03, optional): { requiredSkill, estimatedDurationMin }
  assign: (id, crewId, priority, extra = {}) => req('POST', `/incidents/${id}/assign`, { crewId, priority, ...extra }),
  messages: (id) => req('GET', `/incidents/${id}/messages`),
  photos: (id) => req('GET', `/incidents/${id}/photos`),
  assetScans: (id) => req('GET', `/incidents/${id}/asset-scans`),
  // Every crew QR scan of the last `days` days, for the network map's Asset scans layer.
  recentAssetScans: (days = 7) => req('GET', `/asset-scans?days=${days}`),
  // Crews asking for their job to go to another crew; granting = assign another crew.
  reassignRequests: (all = false) => req('GET', `/reassign-requests${all ? '?status=all' : ''}`),
  dismissReassignRequest: (id, note) => req('POST', `/reassign-requests/${id}/dismiss`, { note }),
  // OMS-03 crew job workflow: each crew job's lock state, completion form and
  // the photos/scans that reached it after it was locked.
  fieldReport: (id) => req('GET', `/incidents/${id}/field-report`),
  returnForCorrection: (id, reason) => req('POST', `/incidents/${id}/return-for-correction`, { reason }),
  photoDetail: (photoId) => req('GET', `/mobile/photos/${photoId}`),
  postMessage: (id, body) => req('POST', `/incidents/${id}/messages`, { body }),
  setErt: (id, ert) => req('PATCH', `/incidents/${id}/ert`, { ert }),
  crews: () => req('GET', '/crews'),
  // Road route from each crew to its assigned incident: { routes: [{ crewId, incidentId, state, meters, seconds, coords }] }
  crewRoutes: () => req('GET', '/crew-routes'),
  // GPS trail of one crew between two instants (newest `limit` fixes, oldest -> newest).
  crewTrack: (id, from, to, limit = 5000) => req('GET', `/mobile/crews/${encodeURIComponent(id)}/track?${new URLSearchParams({ from, to, limit })}`),
  nearestCrews: (incidentId) => req('GET', `/incidents/${incidentId}/nearest-crews`),
  alarms: () => req('GET', '/alarms'),
  // The capped list plus the true unacknowledged totals (the list holds at most 500).
  alarmsPage: async ({ before } = {}) => {
    const { data, headers } = await reqWithHeaders(`/alarms${before ? `?${new URLSearchParams({ before })}` : ''}`);
    const n = (h) => (headers.get(h) == null ? null : Number(headers.get(h)));
    return {
      rows: Array.isArray(data) ? data : [],
      unacked: n('X-Alarms-Unacked'),
      byPriority: [n('X-Alarms-Unacked-P1'), n('X-Alarms-Unacked-P2'), n('X-Alarms-Unacked-P3')],
      truncated: headers.get('X-List-Truncated') === 'true',
    };
  },
  ackAlarm: (id) => req('POST', `/alarms/${id}/ack`),
  ackAll: () => req('POST', '/alarms/ack-all'),
  calls: () => req('GET', '/calls'),
  callToIncident: (id) => req('POST', `/calls/${id}/to-incident`),
  callAreas: () => req('GET', '/calls/areas'),
  createCall: (b) => req('POST', '/calls', b),
  rejectCall: (id, reason) => req('POST', `/calls/${id}/reject`, { reason }),
  indicators: () => req('GET', '/indicators'),
  monthly: () => req('GET', '/analytics/monthly'),
  exportReliabilityReport,
  dailyReportsInfo: () => req('GET', '/reports/daily'),
  dailyReport: (kind, date) => req('GET', `/reports/daily/${kind}?${new URLSearchParams({ date })}`),
  exportDailyReport,
  standardReport: (kind, params = {}) => req('GET', `/reports/standard/${kind}?${new URLSearchParams(clean(params))}`),
  exportStandardReport,
  uptime: () => req('GET', '/uptime'),
  feederManagers: () => req('GET', '/feeder-managers'),
  setFeederManager: (feeder, b) => req('PUT', `/feeder-managers/${encodeURIComponent(feeder)}`, b),
  removeFeederManager: (feeder) => req('DELETE', `/feeder-managers/${encodeURIComponent(feeder)}`),
  smsFeederManager: (incidentId, message) => req('POST', `/incidents/${incidentId}/sms-feeder-manager`, { message }),
  reportFields: () => req('GET', '/report-builder/fields'),
  runReport: (spec) => req('POST', '/report-builder/run', spec),
  exportBuiltReport: (spec, name) => download('/report-builder/run?format=csv', 'report.csv', { ...spec, name }),
  savedReports: () => req('GET', '/report-builder/saved'),
  saveReport: (name, spec) => req('POST', '/report-builder/saved', { name, spec }),
  deleteReport: (id) => req('DELETE', `/report-builder/saved/${id}`),
  smsReport: (name, spec) => req('POST', '/report-builder/sms', { name, spec }),
  mttr: () => req('GET', '/analytics/mttr'),
  slaCompliance: () => req('GET', '/analytics/sla'),
  crewProductivity: () => req('GET', '/analytics/crew-productivity'),
  outageFrequency: () => req('GET', '/analytics/outage-frequency'),
  feederKpiDefs: () => req('GET', '/analytics/feeder-kpi/defs'),
  feederKpi: (params) => req('GET', `/analytics/feeder-kpi?${new URLSearchParams(params)}`),
  feederKpiRatings: () => req('GET', '/analytics/feeder-kpi/ratings'),
  feederKpiChildSeries: (params) => req('GET', `/analytics/feeder-kpi/child-series?${new URLSearchParams(params)}`),
  feederKpiSeries: (params) => req('GET', `/analytics/feeder-kpi/series?${new URLSearchParams(params)}`),
  updateFeederKpiRating: (feeder, patch) => req('PUT', `/analytics/feeder-kpi/ratings/${encodeURIComponent(feeder)}`, patch),
  feederKpiRollup: (range) => req('POST', '/analytics/feeder-kpi/rollup', range),
  exportFeederKpi,
  exportFeederKpiPdf,
  audit: () => req('GET', '/audit'),
  network: () => req('GET', '/network'),
  networkTopology: () => req('GET', '/network/topology'),
  // Maps tab (network.* tables): regions with their data label, per-group counts + feeders, one group's GeoJSON, search
  networkRegions: () => req('GET', '/network/regions'),
  networkLayerCounts: (region) => req('GET', `/network/layers?region=${encodeURIComponent(region)}`),
  networkLayer: (region, group) => req('GET', `/network/layers?region=${encodeURIComponent(region)}&group=${encodeURIComponent(group)}`),
  // Phase 3: the virtual source (nearest busbar), the energisation walk from it, data quality, path to the chosen source
  networkSource: (region) => req('GET', `/network/source?region=${encodeURIComponent(region)}`),
  // an operator confirms a substation's source busbar or picks another one (persisted): { region, substation, busbar }
  networkDesignateSource: (body) => req('PUT', '/network/source/designation', body),
  // switch a substation's source on/off for every user (stored, audited): { region, substation, enabled, reason? }
  networkSourceEnabled: (body) => req('PUT', '/network/source/enabled', body),
  // source: one busbar mRID or several, comma separated (energised from any of them)
  networkEnergised:(region, source) => req('GET', `/network/energised?region=${encodeURIComponent(region)}&source=${encodeURIComponent(source)}`),
  networkDataQuality: (region) => req('GET', `/network/data-quality?region=${encodeURIComponent(region)}`),
  networkTraceToSource: (region, mrid, source) => req('GET', `/network/trace-to-source?region=${encodeURIComponent(region)}&mrid=${encodeURIComponent(mrid)}&source=${encodeURIComponent(source)}`),
  networkSearch: (region, q) => req('GET', `/network/search?region=${encodeURIComponent(region)}&q=${encodeURIComponent(q)}`),
  mapRegions: () => req('GET', '/map/regions'),   // regions the OMS can cut out of the in-house map
  networkSection: (mrid) => req('GET', `/network/section/${encodeURIComponent(mrid)}`),
  networkUpstream: (mrid) => req('GET', `/network/upstream/${encodeURIComponent(mrid)}`), // OMS-05: path to the nearest substation
  networkWhatIf: (body) => req('POST', '/network/whatif', body),                               // OMS-05: { assumedOpen, sourceMrid? }
  // NCA (derived series topology): traces, energisation on the same topology, and switches needing a decision.
  // open: switch mRIDs assumed open (what-if); geometry: the traced elements come back as GeoJSON to draw.
  ncaTrace: ({ region, type, from, to, open = [] }) => req('GET', `/network/nca/trace?${new URLSearchParams({ region, type, from, ...(to ? { to } : {}), ...(open.length ? { open: open.join(',') } : {}), geometry: '1' })}`),
  ncaEnergised: (region, sources = [], open = []) => req('GET', `/network/nca/energised?${new URLSearchParams({ region, ...(sources.length ? { sources: sources.join(',') } : {}), ...(open.length ? { open: open.join(',') } : {}) })}`),
  ncaSwitches: (region) => req('GET', `/network/nca/switches?region=${encodeURIComponent(region)}`),
  ncaDecide: (body) => req('PUT', '/network/nca/switches/decision', body),           // { region, switch, downstream: [line mRID], reason }
  ncaClearDecision: (body) => req('DELETE', '/network/nca/switches/decision', body), // { region, switch, reason }
  
  network: () => req('GET', '/network'),
  // The last 24 h plus every complaint on an open incident (the server's default view).
  complaints: () => req('GET', '/complaints'),
  complaintsBefore: (before) => req('GET', `/complaints?${new URLSearchParams({ before, hours: 24 * 31 })}`),
  complaintTrace: (qid) => req('GET', `/complaints/${qid}/trace`),
  simulateComplaint: () => req('POST', '/complaints/simulate'),
  scadaLinks: () => req('GET', '/scada/links'),   // live DNP3 feed status (header badge)
  
};

// singleton socket. The server refuses a connection without a valid Keycloak token ("unauthorized"); auth is
// a function so every (re)connect sends the current token. A refused connection is not retried by Socket.IO
// itself, so renew the token and try again (also covers this module loading before the sign-in finished).
const bearer = (h) => (h.Authorization || '').replace(/^Bearer /, '');
export const socket = io('/', {
  transports: ['websocket', 'polling'],
  autoConnect: true,
  auth: (cb) => cb({ token: bearer(authHeader()) }),
});
socket.on('connect_error', (err) => {
  if (err.message !== 'unauthorized') return; // network errors: Socket.IO reconnects by itself
  setTimeout(async () => { await freshAuthHeader(); socket.connect(); }, 2000);
});