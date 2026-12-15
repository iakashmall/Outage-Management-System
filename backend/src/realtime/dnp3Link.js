// Live DNP3 feed (INT-003): connects the OMS to each configured RTU / SCADA
// gateway as a DNP3 master over TCP, polls it for binary-input events, and
// turns each breaker/switch change into a SCADA trip or reclose through the
// same path as /scada/fault (realtime/scadaIngest.js), so detection, dedup,
// equipment link, prediction and restoration are identical for every source.
//
// Config: a JSON file, DNP3_CONFIG (default backend/config/dnp3.json). No file,
// or no outstations in it, means no live feed (the OMS works as before).
//   {
//     "outstations": [{
//       "name": "Arya Nagar RTU", "host": "10.20.30.40", "port": 20000,
//       "masterAddr": 1, "outstationAddr": 1024, "pollMs": 2000,
//       "substation": "33/11 kV ARYA NAGAR S/s", "feeder": "UPCL-AN-A",
//       "points": {
//         "0": { "tag": "ARYANAGAR.ANA.CB1.STATUS", "description": "Feeder A breaker",
//                "trippedWhen": "on", "cim_mrid": "SW:07H1511RMUT001", "customers": 500,
//                "feeder": "UPCL-AN-A", "lat": 29.94, "lon": 78.14 }
//       }
//     }]
//   }
// Each point is one binary input of the RTU (its index in the RTU point list).
// trippedWhen: which input state means "open / tripped" ("on" = 1, the default;
// "off" = 0 for RTUs wired the other way). Only listed points raise events.
//
// Test RTU: DNP3_TEST_OUTSTATION_PORT=<port> also starts the built-in test
// outstation (dnp3.js) on that port, driven by POST /api/scada/dnp3-test/:index/:action,
// so the whole chain can be tested over real DNP3/TCP without hardware. Never
// set it in production.
//
// Limits (see the note at the top of dnp3.js): the master decodes Binary Input
// Events (Group 2 Var 1) from polled reads. Unsolicited responses, Class 0
// integrity polls, time-tagged variations and secure authentication are not
// implemented; check the RTU's point list and settings against this before
// connecting live hardware.
import { readFileSync, existsSync } from 'node:fs';
import { RetryQueue } from './retryQueue.js';
import { fileURLToPath } from 'node:url';
import { Dnp3Master, Dnp3TestOutstation } from './dnp3.js';

const DEFAULT_CONFIG = fileURLToPath(new URL('../../config/dnp3.json', import.meta.url));
const RECONNECT_MIN_MS = 2000;
const RECONNECT_MAX_MS = 60000;

let links = [];
let testOutstation = null;

// Parses and checks a config object; returns { outstations, errors }.
export function parseDnp3Config(cfg) {
  const errors = [];
  const list = Array.isArray(cfg?.outstations) ? cfg.outstations : [];
  const outstations = [];
  list.forEach((o, i) => {
    const name = o?.name || `outstation ${i + 1}`;
    const bad = (msg) => errors.push(`${name}: ${msg}`);
    if (!o?.host || typeof o.host !== 'string') return bad('host is required');
    const port = Number(o.port ?? 20000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return bad('port must be 1-65535');
    const masterAddr = Number(o.masterAddr ?? 1), outstationAddr = Number(o.outstationAddr ?? 1024);
    if (![masterAddr, outstationAddr].every((a) => Number.isInteger(a) && a >= 0 && a <= 65519)) return bad('masterAddr/outstationAddr must be 0-65519');
    const pollMs = Math.max(500, Number(o.pollMs ?? 2000) || 2000);
    const points = {};
    for (const [k, p] of Object.entries(o.points || {})) {
      const index = Number(k);
      if (!Number.isInteger(index) || index < 0 || index > 255) { bad(`point "${k}": index must be 0-255`); continue; }
      if (!p?.tag) { bad(`point ${index}: tag is required`); continue; }
      if (p.trippedWhen && !['on', 'off'].includes(p.trippedWhen)) { bad(`point ${index}: trippedWhen must be "on" or "off"`); continue; }
      points[index] = { description: p.description || p.tag, trippedWhen: 'on', ...p };
    }
    if (!Object.keys(points).length) return bad('no valid points');
    outstations.push({ name, host: o.host, port, masterAddr, outstationAddr, pollMs, substation: o.substation, feeder: o.feeder, points });
  });
  return { outstations, errors };
}

// A point state change -> the SCADA event body for raiseScadaEvent, or null
// when the point is not mapped or the state is unchanged.
export function pointToEvent(link, point, lastState) {
  const p = link.points[point.index];
  if (!p || !point.online) return null;
  const tripped = p.trippedWhen === 'off' ? !point.state : point.state;
  if (lastState.get(point.index) === tripped) return null;
  lastState.set(point.index, tripped);
  const body = {
    tag: p.tag,
    event: tripped ? 'trip' : 'reclose',
    feeder: p.feeder || link.feeder,
    substation: p.substation || link.substation,
    message: `DNP3 ${link.name} point ${point.index} ${tripped ? 'tripped' : 'closed'}: ${p.description}`,
  };
  for (const k of ['cim_mrid', 'customers', 'condition']) if (p[k] !== undefined) body[k] = p[k];
  if (typeof p.lat === 'number' && typeof p.lon === 'number') Object.assign(body, { lat: p.lat, lon: p.lon });
  return body;
}

class Link {
  constructor(cfg, ingest, log) {
    this.cfg = cfg; this.log = log;
    this.lastState = new Map();
    // A trip the database cannot store now is retried until it is (retryQueue.js).
    this.events = new RetryQueue({
      name: `dnp3 ${cfg.name} events`, log, key: (b) => b.tag,
      store: ingest, isPermanent: (e) => e?.constructor?.name === 'ScadaEventError',
      onStored: (b) => log(`[dnp3] ${cfg.name}: ${b.tag} ${b.event}`),
    });
    this.status = { name: cfg.name, host: cfg.host, port: cfg.port, points: Object.keys(cfg.points).length, connected: false, since: null, lastPollAt: null, lastRxAt: null, lastEvent: null, error: null, reconnects: 0 };
    this.delay = RECONNECT_MIN_MS;
    this.stopped = false;
  }

  async start() {
    if (this.stopped) return;
    const c = this.cfg;
    const pointMap = Object.fromEntries(Object.entries(c.points).map(([i, p]) => [i, { tag: p.tag, description: p.description }]));
    const m = new Dnp3Master({ host: c.host, port: c.port, masterAddr: c.masterAddr, outstationAddr: c.outstationAddr, substation: c.substation, feeder: c.feeder, pointMap, autoPublish: false });
    this.master = m;
    m.on('point', (pt) => this.onPoint(pt));
    m.on('close', () => this.onDown('connection closed'));
    try {
      await m.connect();
    } catch (e) {
      return this.onDown(e.message || String(e));
    }
    m.socket.on('data', () => { this.status.lastRxAt = new Date().toISOString(); });
    Object.assign(this.status, { connected: true, since: new Date().toISOString(), error: null });
    this.delay = RECONNECT_MIN_MS;
    this.log(`[dnp3] ${c.name} connected (${c.host}:${c.port})`);
    this.poll = setInterval(() => {
      try { m.requestBinaryInputEvents(); this.status.lastPollAt = new Date().toISOString(); } catch (e) { this.onDown(e.message); }
    }, c.pollMs);
  }

  onDown(reason) {
    clearInterval(this.poll); this.poll = null;
    if (this.master) { this.master.removeAllListeners(); this.master.close(); this.master = null; }
    const wasUp = this.status.connected;
    Object.assign(this.status, { connected: false, error: reason });
    if (this.stopped || this.timer) return;
    if (wasUp) this.log(`[dnp3] ${this.cfg.name} disconnected: ${reason}`);
    this.status.reconnects++;
    this.timer = setTimeout(() => { this.timer = null; this.start(); }, this.delay);
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
  }

  async onPoint(point) {
    const body = pointToEvent(this.cfg, point, this.lastState);
    if (!body) return;
    this.status.lastEvent = { tag: body.tag, event: body.event, at: new Date().toISOString() };
    this.events.push(body);
  }

  stop() {
    this.stopped = true;
    this.events.stop();
    clearTimeout(this.timer); clearInterval(this.poll);
    if (this.master) { this.master.removeAllListeners(); this.master.close(); }
  }
}

// Starts the test RTU (if asked) and one link per configured outstation.
// ingest(body) stores and publishes one event; defaults to raiseScadaEvent.
export async function startDnp3Links({ configPath = process.env.DNP3_CONFIG || DEFAULT_CONFIG, config, ingest, log = console.log, testPort = process.env.DNP3_TEST_OUTSTATION_PORT } = {}) {
  if (testPort) {
    testOutstation = new Dnp3TestOutstation({ port: Number(testPort) });
    await testOutstation.listen();
    log(`[dnp3] test RTU listening on port ${testPort} (DNP3_TEST_OUTSTATION_PORT; test environments only)`);
  }
  let raw = config;
  if (!raw) {
    if (!existsSync(configPath)) { log(`[dnp3] no live feed (no config at ${configPath})`); return links; }
    try { raw = JSON.parse(readFileSync(configPath, 'utf8')); } catch (e) { log(`[dnp3] config ${configPath} not read: ${e.message}`); return links; }
  }
  const { outstations, errors } = parseDnp3Config(raw);
  for (const e of errors) log(`[dnp3] config: ${e}`);
  if (!ingest) {
    const { raiseScadaEvent } = await import('./scadaIngest.js');
    ingest = (body) => raiseScadaEvent(body, 'DNP3', 'scada.dnp3.event');
  }
  links = outstations.map((o) => new Link(o, ingest, log));
  links.forEach((l) => l.start());
  if (!links.length) log('[dnp3] no live feed (no valid outstations in the config)');
  return links;
}

export function stopDnp3Links() {
  links.forEach((l) => l.stop());
  links = [];
  if (testOutstation) { testOutstation.close(); testOutstation = null; }
}

export function dnp3Status() {
  return { configured: links.length, connected: links.filter((l) => l.status.connected).length, testRtu: !!testOutstation, links: links.map((l) => ({ ...l.status, events: l.events.status() })) };
}

// Arms the test RTU's binary input; false when the test RTU is off.
export function dnp3TestTrigger(index, action) {
  if (!testOutstation) return false;
  if (action === 'trip') testOutstation.triggerTrip(index); else testOutstation.triggerReclose(index);
  return true;
}
