// Storm + many open dashboards (docs/LOAD_TEST_STORM_SCREENS_2026-12-03.md): how much
// load do the screens' live refreshes put on the API while SCADA trips pour in?
//
//   node scripts/loadtest/storm-screens.mjs <old|new> <token> [screens=50] [scadaRate=100] [seconds=60]
//
//   old: every oms.incident.created/updated -> GET incidents + crews + indicators
//        (how the screens behaved before 3 Dec 2026)
//   new: incidents applied in place from the event (no GET); crews + indicators at
//        most every 2 s (frontend/src/lib/liveIncidents.js, useLiveRefresh)
//
// Each screen is a Socket.IO client plus the REST reads it makes. The storm sends
// SCADA trips at scadaRate/s; every 4th trip names a new feeder and substation, so
// it opens a new incident (= one event to every screen). Point it at a TEST stack
// only (see bp-stack.mjs): BASE_URL, default http://127.0.0.1:4100. The token needs
// a role allowed on POST /api/scada/fault (scada_operator or system_admin).
import http from 'node:http';
import https from 'node:https';
import { io } from 'socket.io-client';

const [mode, token, nScreens = '50', rate = '100', secs = '60'] = process.argv.slice(2);
if (!['old', 'new'].includes(mode) || !token) {
  console.error('usage: node scripts/loadtest/storm-screens.mjs <old|new> <token> [screens] [scadaRate] [seconds]');
  process.exit(2);
}
const BASE = process.env.BASE_URL || 'http://127.0.0.1:4100';
// https (through Caddy) or http (straight to a test backend). A self-signed or internal-CA certificate:
// NODE_EXTRA_CA_CERTS=<ca.pem>, never NODE_TLS_REJECT_UNAUTHORIZED=0 against a real host.
const H = BASE.startsWith('https:') ? https : http;
const agent = new H.Agent({ keepAlive: true, maxSockets: 256 });
const RUN = Date.now().toString(36).toUpperCase();

function get(p) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const req = H.request(BASE + p, { agent, headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' } }, (res) => {
      let n = 0; res.on('data', (c) => { n += c.length; }); res.on('end', () => resolve({ status: res.statusCode, ms: performance.now() - t0, bytes: n }));
    });
    req.on('error', () => resolve({ status: 0, ms: performance.now() - t0, bytes: 0 }));
    req.end();
  });
}
function post(p, body) {
  const t0 = performance.now();
  const data = JSON.stringify(body);
  return new Promise((resolve) => {
    const req = H.request(BASE + p, { method: 'POST', agent, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode, ms: performance.now() - t0 }));
    });
    req.on('error', () => resolve({ status: 0, ms: performance.now() - t0 }));
    req.end(data);
  });
}
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]); };

const reads = []; let readBytes = 0, readFails = 0, events = 0; const failCodes = {};
async function load(paths) {
  const rs = await Promise.all(paths.map(get));
  for (const r of rs) { reads.push(r.ms); readBytes += r.bytes; if (r.status !== 200 && r.status !== 304) { readFails++; failCodes[r.status] = (failCodes[r.status] || 0) + 1; } }
}
function throttle(fn, ms) {
  let last = -Infinity, timer = null;
  return () => { if (timer) return; const w = last + ms - Date.now(); const run = () => { timer = null; last = Date.now(); fn(); }; if (w <= 0) run(); else timer = setTimeout(run, w); };
}

// Screens
const sockets = [];
for (let i = 0; i < Number(nScreens); i++) {
  const s = io(BASE, { transports: ['websocket'], forceNew: true, auth: { token } });
  sockets.push(s);
  await load(['/api/incidents', '/api/crews', '/api/indicators']); // first load
  const onInc = mode === 'old'
    ? () => { events++; load(['/api/incidents', '/api/crews', '/api/indicators']); }
    : (() => { const th = throttle(() => load(['/api/crews', '/api/indicators']), 2000); return () => { events++; th(); }; })();
  s.on('oms.incident.created', onInc);
  s.on('oms.incident.updated', onInc);
}
await new Promise((r) => setTimeout(r, 1500));
const connected = sockets.filter((s) => s.connected).length;
reads.length = 0; readBytes = 0; readFails = 0; events = 0;

// Storm: SCADA trips; every 4th trip on a new feeder (new incident), the rest on existing ones (updates).
const writes = []; let wFails = 0, sent = 0;
const t0 = Date.now(), per = 1000 / Number(rate);
const inflight = new Set();
await new Promise((done) => {
  const tick = setInterval(() => {
    const due = Math.floor((Date.now() - t0) / per);
    while (sent < due && Date.now() - t0 < Number(secs) * 1000) {
      const n = sent++;
      const feeder = `SS-${RUN}-F${Math.floor(n / 4)}`;
      const p = post('/api/scada/fault', { tag: `SS.${RUN}.${n}.CB1.STATUS`, event: 'trip', feeder, substation: `SS SUB ${RUN} ${Math.floor(n / 4)}`, customers: 50, eventId: `ss-${RUN}-${n}` })
        .then((r) => { writes.push(r.ms); if (r.status !== 202) wFails++; inflight.delete(p); });
      inflight.add(p);
    }
    if (Date.now() - t0 >= Number(secs) * 1000) { clearInterval(tick); Promise.all([...inflight]).then(done); }
  }, 5);
});
await new Promise((r) => setTimeout(r, 5000)); // let the last refreshes land
for (const s of sockets) s.close();
const dur = (Date.now() - t0) / 1000;
console.log(JSON.stringify({
  mode, screens: Number(nScreens), connected, scadaRate: Number(rate), seconds: Number(secs),
  scada: { sent, fails: wFails, p50: pct(writes, 50), p95: pct(writes, 95), max: pct(writes, 100) },
  screenEventsReceived: events,
  screenFailCodes: failCodes, screenReads: { count: reads.length, perSecond: Math.round(reads.length / dur), fails: readFails, p50: pct(reads, 50), p95: pct(reads, 95), max: pct(reads, 100), MB: Math.round(readBytes / 1e6) },
}, null, 2));
process.exit(0);
