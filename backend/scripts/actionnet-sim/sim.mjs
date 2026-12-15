// Action.NET OPC UA simulator: a stand-in for UPCL's Action.NET SCADA server,
// so the OMS OPC UA client can be tested end to end before the real one is
// reachable. TEST ONLY: never point a production OMS at it.
//
// It copies what the client's Action.NET backup (10 Dec 2026) shows for
// 33/11 kV Laltaro Pul (HRD_03): the same bays (33 kV LN1, LN2, T1/T2 HIGH/LOW;
// 11 kV BC1 and feeders AL, GA, GU, MA, NA, SP), the same tag paths
// (Tag.UT/HRD/HRD_03/L11KV/MA/FD.ANA.IR, ...CB.DISC.STATUS), and the same unit
// quirks (most bays in volts, SP in kV, GA a tenth of volts). Breakers are
// double points: 1 = open, 2 = closed, 0 = intermediate (shown briefly on
// every operation). Which values the real server uses is still to be
// confirmed by the client.
//
//   node sim.mjs                 start the server (opc.tcp://0.0.0.0:4840/ActionNET)
//   node sim.mjs --print-tags    print the matching OMS tag list (opcua-tags.csv)
//
// Control page and API on SIM_HTTP_PORT (default 4841, 127.0.0.1 only unless
// SIM_HTTP_HOST is set): GET / (buttons), GET /state, POST /trip?bay=MA,
// /reclose?bay=MA, /sag?bay=MA&pct=70&sec=5, /swell?bay=MA&pct=115&sec=60,
// /overload?bay=MA&pct=130&sec=300 (or &x=1.5), /commfail?bay=MA&sec=60, /storm?n=10&sec=30.
//
// Environment: SIM_PORT (4840), SIM_USER + SIM_PASSWORD (then a username is
// required; otherwise anonymous), SIM_UPDATE_MS (analog update, 2000),
// SIM_EXTRA_SUBSTATIONS (copies of the Laltaro Pul layout for load tests, 0),
// SIM_AUTO_MIN (a random event every N minutes, 0 = off), SIM_PKI_DIR.
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const env = process.env;
const PORT = Number(env.SIM_PORT) || 4840;
const UPDATE_MS = Math.max(200, Number(env.SIM_UPDATE_MS) || 2000);
const EXTRA = Math.max(0, Number(env.SIM_EXTRA_SUBSTATIONS) || 0);
const V_NOM = 6350.85;                       // 11 kV phase-to-neutral, V
const V33_NOM = 19052.56;                    // 33 kV phase-to-neutral, V
const OPEN = 1, CLOSED = 2, MOVING = 0;

// ---- the network: Laltaro Pul as in the backup, plus optional copies ----
// unit: what the bay reports per volt (1 = V, 0.001 = kV, 0.1 = tenths of V).
// feeder: the OMS feeder code assumed for the simulator ONLY (network.json
// lists Laltaro Pul's feeders in this order; the client must confirm).
const LP = { name: '33/11 kV LALTARO PUL S/s', lat: 29.944346, lon: 78.160506 };
const BAYS = [
  { bay: 'L33KV/LN1', label: '33 kV Jwalapur incomer', kv: 33, load: 120 },
  { bay: 'L33KV/LN2', label: '33 kV Bhupatwala incomer', kv: 33, load: 40 },
  { bay: 'L33KV/T1.HIGH', label: 'Transformer 1 33 kV side', kv: 33, load: 60 },
  { bay: 'L33KV/T1.LOW', label: 'Transformer 1 11 kV side', kv: 11, load: 180 },
  { bay: 'L33KV/T2.HIGH', label: 'Transformer 2 33 kV side', kv: 33, load: 60 },
  { bay: 'L33KV/T2.LOW', label: 'Transformer 2 11 kV side', kv: 11, load: 180 },
  { bay: 'L11KV/BC1', label: '11 kV bus coupler', kv: 11, load: 0 },
  { bay: 'L11KV/AL/FD', code: 'AL', label: '11 kV Alaknanda', kv: 11, load: 9 },
  { bay: 'L11KV/GA/FD', code: 'GA', label: '11 kV Ganesh Ghat', kv: 11, load: 68, unit: 0.1, feeder: 'UPCL-LP-B' },
  { bay: 'L11KV/GU/FD', code: 'GU', label: '11 kV Gujrawala', kv: 11, load: 26, feeder: 'UPCL-LP-A' },
  { bay: 'L11KV/MA/FD', code: 'MA', label: '11 kV Maya Devi', kv: 11, load: 29, feeder: 'UPCL-LP-C' },
  { bay: 'L11KV/NA/FD', code: 'NA', label: '11 kV Narayani', kv: 11, load: 179, feeder: 'UPCL-LP-E' },
  { bay: 'L11KV/SP/FD', code: 'SP', label: '11 kV Spare', kv: 11, load: 150, unit: 0.001 },
];
const QTY = { V_R: 'v_r', V_Y: 'v_y', V_B: 'v_b', IR: 'i_r', IY: 'i_y', IB: 'i_b' };

function buildBays() {
  const subs = [{ ss: 'HRD_03', ...LP }];
  for (let k = 1; k <= EXTRA; k++) subs.push({ ss: `SIM_${String(k).padStart(2, '0')}`, name: `SIM SUBSTATION ${k}`, lat: LP.lat + k * 0.01, lon: LP.lon });
  const out = [];
  for (const s of subs) {
    for (const b of BAYS) {
      const real = s.ss === 'HRD_03';
      out.push({
        ...b, ss: s.ss, sub: s, unit: b.unit ?? 1,
        key: `${s.ss}/${b.bay}`,
        path: `UT/HRD/${s.ss}/${b.bay}`,
        // A feeder bay with no OMS feeder (AL, SP at HRD_03) is still named, as
        // HRD_03-AL, so the OMS gives its trip its own incident; it has no analogs.
        feeder: (real && b.feeder) || (b.code ? `${s.ss}-${b.code}` : undefined),
        modelled: real ? !!b.feeder : !!b.code,
        label: real ? b.label : `${s.name} ${b.label}`,
        state: b.open ? OPEN : CLOSED,
        vFactor: 1, iFactor: 1, bad: false, effects: [],
      });
    }
  }
  return out;
}
const bays = buildBays();
const byCode = (code) => bays.find((b) => b.key === code || b.code === code && b.ss === 'HRD_03' || b.bay === code && b.ss === 'HRD_03');

// ---- tag list for the OMS ----
function tagListCsv() {
  const q = (s) => (/[",]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s ?? ''));
  const rows = ['nodeId,tag,description,substation,feeder,openValues,closedValues,customers,cim_mrid,lat,lon,kind,quantity,scale'];
  for (const b of bays) {
    rows.push([`ns=2;s=Tag.${b.path}.CB.DISC.STATUS`, `${b.ss}.${b.bay.replace(/\//g, '.')}.CB`, `${b.label} breaker`, b.sub.name, b.feeder || '',
      '1', '2', '', '', b.sub.lat, b.sub.lon, 'status', '', ''].map(q).join(','));
  }
  for (const b of bays) {
    if (!b.modelled) continue;
    for (const [a, k] of Object.entries(QTY)) {
      rows.push([`ns=2;s=Tag.${b.path}.ANA.${a}`, `${b.ss}.${b.code}.${a}`, `${b.label} ${a}`, b.sub.name, b.feeder,
        '', '', '', '', '', '', 'analog', k, a.startsWith('V') ? String(1 / b.unit) : '1'].map(q).join(',')); // the unit quirk is on voltage only (tick())
    }
  }
  return rows.join('\n') + '\n';
}
if (process.argv.includes('--print-tags')) { process.stdout.write(tagListCsv()); process.exit(0); }

// ---- OPC UA server ----
const { OPCUAServer } = await import('node-opcua-server');
const { DataType, StatusCodes, Variant, MessageSecurityMode, SecurityPolicy } = await import('node-opcua-client');
const { OPCUACertificateManager } = await import('node-opcua-certificate-manager');
const pki = env.SIM_PKI_DIR || join(tmpdir(), 'actionnet-sim-pki');
const serverCertificateManager = new OPCUACertificateManager({ rootFolder: pki, automaticallyAcceptUnknownCertificate: true });
const users = env.SIM_USER && env.SIM_PASSWORD;
const server = new OPCUAServer({
  port: PORT, resourcePath: '/ActionNET', serverCertificateManager,
  buildInfo: { productName: 'Action.NET OPC UA simulator (OMS test)', manufacturerName: 'OMS test' },
  securityModes: [MessageSecurityMode.None, MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt],
  securityPolicies: [SecurityPolicy.None, SecurityPolicy.Basic256Sha256],
  allowAnonymous: !users,
  userManager: users ? { isValidUser: (u, p) => u === env.SIM_USER && p === env.SIM_PASSWORD } : undefined,
});
await server.initialize();
const as = server.engine.addressSpace;
const ns = as.registerNamespace('urn:actionnet:sim');   // ns=2, as in the draft tag list
const folders = new Map();
function folderFor(path) {
  let parent = as.rootFolder.objects, acc = '';
  for (const part of path.split('/')) {
    acc = acc ? `${acc}/${part}` : part;
    if (!folders.has(acc)) folders.set(acc, ns.addFolder(parent, { browseName: part }));
    parent = folders.get(acc);
  }
  return parent;
}
const vars = new Map();
function addVar(id, dataType, value) {
  const cut = id.lastIndexOf('/');
  const v = ns.addVariable({ componentOf: folderFor(id.slice(0, cut)), browseName: id.slice(cut + 1), nodeId: `s=Tag.${id}`, dataType, minimumSamplingInterval: 100 });
  v.setValueFromSource(new Variant({ dataType: DataType[dataType], value }), StatusCodes.Good);
  vars.set(id, { v, dataType });
}
const write = (id, value, status = StatusCodes.Good) => {
  const x = vars.get(id);
  x.v.setValueFromSource(new Variant({ dataType: DataType[x.dataType], value }), status, new Date());
};
for (const b of bays) {
  addVar(`${b.path}.CB.DISC.STATUS`, 'Int32', b.state);
  for (const a of Object.keys(QTY)) addVar(`${b.path}.ANA.${a}`, 'Double', 0);
}
await server.start();
const endpoint = server.getEndpointUrl().replace(/\/\/[^:/]+/, `//0.0.0.0`);
console.log(`[sim] Action.NET simulator on ${endpoint} (${bays.length} bays, ${vars.size} tags, ${users ? `user ${env.SIM_USER}` : 'anonymous'})`);

// ---- live values ----
const events = [];
const note = (msg) => { const e = { at: new Date().toISOString(), msg }; events.unshift(e); events.length = Math.min(events.length, 100); console.log(`[sim] ${msg}`); };
const I_RATING_A = Number(env.SIM_I_RATING_A) || 200; // the OMS default feeder current rating (feeder_ratings)
const noise = (x, pct) => x * (1 + (Math.random() * 2 - 1) * pct);
function tick() {
  const now = Date.now();
  const daily = 0.75 + 0.25 * Math.sin((now / 3_600_000) * Math.PI / 12);   // slow load swing
  for (const b of bays) {
    b.effects = b.effects.filter((e) => e.until > now);
    const vf = b.effects.filter((e) => e.v).reduce((f, e) => f * e.v, 1);
    const xf = b.effects.filter((e) => e.i).reduce((f, e) => f * e.i, 1);
    const amps = b.effects.filter((e) => e.amps).reduce((m, e) => Math.max(m, e.amps), 0); // overload by % of rating
    const bad = b.effects.some((e) => e.bad);
    const live = b.state === CLOSED;
    const vnom = b.kv === 33 ? V33_NOM : V_NOM;
    for (const [a] of Object.entries(QTY)) {
      const isV = a.startsWith('V');
      let val = isV ? (live || b.bay.startsWith('L33KV') ? noise(vnom * vf, 0.004) : 0) : (live ? noise(amps || b.load * daily * xf, 0.03) : 0);
      val *= isV ? b.unit : 1;
      write(`${b.path}.ANA.${a}`, val, bad ? StatusCodes.BadCommunicationError : StatusCodes.Good);
    }
  }
}
setInterval(tick, UPDATE_MS);
tick();

function operate(b, to) {
  if (b.state === to) return false;
  write(`${b.path}.CB.DISC.STATUS`, MOVING);
  setTimeout(() => { b.state = to; write(`${b.path}.CB.DISC.STATUS`, to); tick(); }, 300);
  note(`${b.label} ${to === OPEN ? 'TRIPPED (open)' : 'closed'}`);
  return true;
}
const actions = {
  trip: (b) => operate(b, OPEN),
  reclose: (b) => operate(b, CLOSED),
  sag: (b, p) => { b.effects.push({ v: (Number(p.pct) || 70) / 100, until: Date.now() + (Number(p.sec) || 5) * 1000 }); note(`${b.label} voltage sag to ${p.pct || 70}% for ${p.sec || 5} s`); tick(); },
  swell: (b, p) => { b.effects.push({ v: (Number(p.pct) || 115) / 100, until: Date.now() + (Number(p.sec) || 60) * 1000 }); note(`${b.label} high voltage ${p.pct || 115}% for ${p.sec || 60} s`); tick(); },
  // pct = current as % of the OMS feeder rating (I_RATING_A), whatever the feeder's load; x = multiply the load
  overload: (b, p) => {
    const sec = Number(p.sec) || 300;
    if (p.pct) { b.effects.push({ amps: I_RATING_A * Number(p.pct) / 100, until: Date.now() + sec * 1000 }); note(`${b.label} overload ${p.pct}% of ${I_RATING_A} A for ${sec} s`); }
    else { b.effects.push({ i: Number(p.x) || 1.5, until: Date.now() + sec * 1000 }); note(`${b.label} overload x${p.x || 1.5} for ${sec} s`); }
    tick();
  },
  commfail: (b, p) => { b.effects.push({ bad: true, until: Date.now() + (Number(p.sec) || 60) * 1000 }); note(`${b.label} communication failure for ${p.sec || 60} s`); tick(); },
};
function storm(n, sec) {
  const pool = bays.filter((b) => b.feeder && b.state === CLOSED).sort(() => Math.random() - 0.5).slice(0, n);
  pool.forEach((b, i) => setTimeout(() => operate(b, OPEN), (sec * 1000 * i) / Math.max(1, pool.length)));
  note(`storm: ${pool.length} feeders will trip over ${sec} s`);
  return pool.length;
}
if (Number(env.SIM_AUTO_MIN) > 0) {
  setInterval(() => {
    const b = bays.filter((x) => x.feeder)[Math.floor(Math.random() * bays.filter((x) => x.feeder).length)];
    if (b.state === OPEN) return operate(b, CLOSED);
    const r = Math.random();
    if (r < 0.4) { operate(b, OPEN); setTimeout(() => operate(b, CLOSED), 120_000); }
    else if (r < 0.7) actions.sag(b, { pct: 80, sec: 30 });
    else actions.overload(b, { x: 1.3, sec: 600 });
  }, Number(env.SIM_AUTO_MIN) * 60_000);
}

// ---- control page ----
const page = () => `<!doctype html><meta charset=utf-8><title>Action.NET simulator</title>
<style>body{font:14px system-ui;margin:24px;max-width:960px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:4px 6px;text-align:left}button{margin:1px}.open{color:#b00;font-weight:600}</style>
<h2>Action.NET OPC UA simulator (test only)</h2><p>${endpoint} &middot; ${vars.size} tags &middot; updates every ${UPDATE_MS} ms &middot; <button onclick="go('storm?n=4&sec=20')">Storm (4 feeders)</button></p>
<table><tr><th>Bay</th><th>OMS feeder</th><th>Breaker</th><th></th></tr>${bays.filter((b) => b.ss === 'HRD_03').map((b) => `<tr><td>${b.label}</td><td>${b.feeder || ''}</td><td class="${b.state === OPEN ? 'open' : ''}">${b.state === OPEN ? 'OPEN' : 'closed'}</td><td>
<button onclick="go('trip?bay=${b.key}')">Trip</button><button onclick="go('reclose?bay=${b.key}')">Close</button>
<button onclick="go('sag?bay=${b.key}&pct=70&sec=30')">Sag 70%</button><button onclick="go('swell?bay=${b.key}&pct=115&sec=120')">High V</button>
<button onclick="go('overload?bay=${b.key}&pct=130&sec=300')">Overload 130%</button><button onclick="go('commfail?bay=${b.key}&sec=60')">Comm fail</button></td></tr>`).join('')}</table>
<h3>Events</h3><pre>${events.slice(0, 20).map((e) => `${e.at}  ${e.msg}`).join('\n')}</pre>
<script>function go(p){fetch('/'+p,{method:'POST'}).then(()=>setTimeout(()=>location.reload(),500))}</script>`;
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = Object.fromEntries(u.searchParams);
  const name = u.pathname.slice(1);
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  if (req.method === 'GET' && name === '') return send(200, page(), 'text/html');
  if (req.method === 'GET' && name === 'state') return send(200, { endpoint, bays: bays.map((b) => ({ key: b.key, label: b.label, feeder: b.feeder, state: b.state === OPEN ? 'open' : 'closed', effects: b.effects.length })), events });
  if (req.method === 'GET' && name === 'tags.csv') return send(200, tagListCsv(), 'text/csv');
  if (req.method !== 'POST') return send(404, { error: 'not found' });
  if (name === 'storm') return send(200, { tripping: storm(Math.max(1, Number(p.n) || 4), Math.max(0, Number(p.sec) || 20)) });
  const b = byCode(p.bay || '');
  if (!actions[name]) return send(404, { error: `unknown action ${name}` });
  if (!b) return send(400, { error: `unknown bay ${p.bay}; use a key from GET /state` });
  send(200, { ok: actions[name](b, p) !== false, bay: b.key });
}).listen(Number(env.SIM_HTTP_PORT) || 4841, env.SIM_HTTP_HOST || '127.0.0.1', () =>
  console.log(`[sim] control page http://${env.SIM_HTTP_HOST || '127.0.0.1'}:${Number(env.SIM_HTTP_PORT) || 4841}/`));

const bye = async () => { await server.shutdown(500); process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye);
