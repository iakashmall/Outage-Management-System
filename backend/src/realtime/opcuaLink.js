// Live OPC UA feed: connects the OMS as an OPC UA client to a SCADA system's
// OPC UA server (e.g. Action.NET), subscribes to the configured breaker/switch
// status tags, and turns each open/close change into a SCADA trip or reclose
// through the same path as /scada/fault and the DNP3 link
// (realtime/scadaIngest.js), so detection, dedup, equipment link, prediction
// and restoration are identical for every source.
//
// Read-only: the OMS only subscribes to values. It never writes to a tag and
// never calls a method, so it cannot operate equipment.
//
// Config: a JSON file, OPCUA_CONFIG (default backend/config/opcua.json). No
// file, or no servers in it, means no OPC UA feed (the OMS works as before).
// See backend/config/opcua.example.json and docs/OPCUA_CLIENT.md.
//   {
//     "servers": [{
//       "name": "Action.NET", "endpoint": "opc.tcp://10.20.1.5:4840",
//       "securityMode": "SignAndEncrypt", "securityPolicy": "Basic256Sha256",
//       "username": "oms_reader", "passwordEnv": "OPCUA_PASSWORD",
//       "samplingMs": 500, "tagsCsv": "opcua-tags.csv",
//       "tags": [{ "nodeId": "ns=2;s=BINDAL.FDR3.CB", "feeder": "Bindal F3", "substation": "BINDAL",
//                  "openValues": ["1"], "closedValues": ["0"] }]
//     }]
//   }
// Tags come from "tags", from "tagsCsv" (a file next to the config, one row per
// tag, header row with the same field names), or both.
//
// Values: openValues / closedValues list the values that mean "open/tripped"
// and "closed", compared as text ("true", "1", "2" ...). Defaults: open = true/1,
// closed = false/0. Any other value (e.g. a double point's intermediate 0 or
// faulty 3) is ignored, so set both lists for double points (e.g. ["1"] / ["2"]).
//
// Rules: only Good-quality values count (a Bad value, e.g. a lost field link, is
// counted in the status and otherwise ignored, so a communication fault never
// raises an outage); the same state again raises nothing; the last state is kept
// across reconnects, so a reconnect does not raise old trips again; a tag that is
// already open the first time it is seen raises one trip (an existing outage), a
// closed one raises nothing. Each event carries an eventId from the tag, the
// field timestamp and the state, so a resend cannot store a second alarm.
//
// Certificates (Sign / SignAndEncrypt): the OMS keeps its own client certificate
// in OPCUA_PKI_DIR (default backend/opcua-pki; a Docker volume in production so
// it survives restarts). The server's admin trusts it once. The server's
// certificate is trusted automatically unless OPCUA_STRICT_SERVER_CERT=true.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONFIG = fileURLToPath(new URL('../../config/opcua.json', import.meta.url));
const DEFAULT_PKI = fileURLToPath(new URL('../../opcua-pki', import.meta.url));
const RECONNECT_MIN_MS = 2000;
const RECONNECT_MAX_MS = 60000;
const MODES = ['None', 'Sign', 'SignAndEncrypt'];
const POLICIES = ['None', 'Basic256Sha256', 'Aes128_Sha256_RsaOaep', 'Aes256_Sha256_RsaPss'];
const DEFAULT_OPEN = ['true', '1'];
const DEFAULT_CLOSED = ['false', '0'];

let links = [];

// One value as comparable text: true/false, numbers, trimmed lower-case strings.
export function normalizeValue(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return String(v).trim().toLowerCase();
}

const asList = (v) => (Array.isArray(v) ? v : String(v ?? '').split('|')).map(normalizeValue).filter(Boolean);

// Minimal CSV: header row, comma separated, "quoted, fields" with "" escapes.
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim())) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

// Parses and checks a config object; returns { servers, errors }.
// readFile(path) reads a tags CSV (relative paths are resolved against baseDir).
export function parseOpcuaConfig(cfg, { baseDir = dirname(DEFAULT_CONFIG), readFile = (p) => readFileSync(p, 'utf8'), env = process.env } = {}) {
  const errors = [];
  const list = Array.isArray(cfg?.servers) ? cfg.servers : [];
  const servers = [];
  list.forEach((o, i) => {
    const name = o?.name || `server ${i + 1}`;
    const bad = (msg) => errors.push(`${name}: ${msg}`);
    if (typeof o?.endpoint !== 'string' || !/^opc\.tcp:\/\/[^/\s]+/.test(o.endpoint)) return bad('endpoint must look like opc.tcp://host:port');
    const securityMode = o.securityMode || 'None';
    if (!MODES.includes(securityMode)) return bad(`securityMode must be one of ${MODES.join(', ')}`);
    const securityPolicy = o.securityPolicy || (securityMode === 'None' ? 'None' : 'Basic256Sha256');
    if (!POLICIES.includes(securityPolicy)) return bad(`securityPolicy must be one of ${POLICIES.join(', ')}`);
    if ((securityMode === 'None') !== (securityPolicy === 'None')) return bad('securityMode None goes with securityPolicy None (and only with it)');
    let password;
    if (o.username) {
      password = o.passwordEnv ? env[o.passwordEnv] : undefined;
      if (!password) return bad(`username set but no password: set ${o.passwordEnv || 'passwordEnv'} in the environment (never in this file)`);
    }
    const samplingMs = Math.max(100, Number(o.samplingMs ?? 500) || 500);

    const rawTags = [...(Array.isArray(o.tags) ? o.tags : [])];
    if (o.tagsCsv) {
      const p = isAbsolute(o.tagsCsv) ? o.tagsCsv : join(baseDir, o.tagsCsv);
      try { rawTags.push(...parseCsv(readFile(p))); } catch (e) { bad(`tagsCsv ${o.tagsCsv} not read: ${e.message}`); }
    }
    const tags = [];
    const seen = new Set();
    rawTags.forEach((t, j) => {
      const nodeId = String(t?.nodeId ?? '').trim();
      const where = `tag ${nodeId || `#${j + 1}`}`;
      if (!nodeId) return bad(`${where}: nodeId is required`);
      if (seen.has(nodeId)) return bad(`${where}: listed twice`);
      const openValues = t.openValues !== undefined && t.openValues !== '' ? asList(t.openValues) : DEFAULT_OPEN;
      const closedValues = t.closedValues !== undefined && t.closedValues !== '' ? asList(t.closedValues) : DEFAULT_CLOSED;
      if (!openValues.length || !closedValues.length) return bad(`${where}: openValues and closedValues must not be empty`);
      if (openValues.some((v) => closedValues.includes(v))) return bad(`${where}: a value is both open and closed`);
      const tag = {
        nodeId, tag: t.tag || nodeId, description: t.description || t.tag || nodeId,
        feeder: t.feeder || o.feeder || undefined, substation: t.substation || o.substation || undefined,
        openValues, closedValues,
      };
      if (t.customers !== undefined && t.customers !== '') {
        const c = Number(t.customers);
        if (!Number.isFinite(c) || c < 0) return bad(`${where}: customers must be a number`);
        tag.customers = c;
      }
      if (t.cim_mrid) tag.cim_mrid = String(t.cim_mrid);
      if (t.lat !== undefined && t.lat !== '' && t.lon !== undefined && t.lon !== '') {
        const lat = Number(t.lat), lon = Number(t.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return bad(`${where}: lat/lon must be numbers`);
        Object.assign(tag, { lat, lon });
      }
      seen.add(nodeId);
      tags.push(tag);
    });
    if (!tags.length) return bad('no valid tags');
    servers.push({ name, endpoint: o.endpoint, securityMode, securityPolicy, username: o.username || undefined, password, samplingMs, tags });
  });
  return { servers, errors };
}

const isGood = (statusCode) => {
  if (!statusCode) return true;
  if (typeof statusCode.isGood === 'function') return statusCode.isGood();
  const v = typeof statusCode.value === 'number' ? statusCode.value : Number(statusCode);
  return ((v >>> 30) & 0x3) === 0;
};

// A value change -> { body } for raiseScadaEvent, { bad: true } for a Bad/Uncertain
// quality value, { unknown: true } for a value that is neither open nor closed,
// or null when nothing changed. lastState maps nodeId -> true (open) / false.
export function valueToEvent(server, tag, dataValue, lastState) {
  if (!isGood(dataValue?.statusCode)) return { bad: true };
  const v = normalizeValue(dataValue?.value?.value);
  const open = tag.openValues.includes(v) ? true : tag.closedValues.includes(v) ? false : undefined;
  if (open === undefined) return { unknown: true, value: v };
  const prev = lastState.get(tag.nodeId);
  if (prev === open) return null;
  lastState.set(tag.nodeId, open);
  if (prev === undefined && !open) return null;   // first sight, closed: normal, nothing to report
  const event = open ? 'trip' : 'reclose';
  const src = dataValue.sourceTimestamp instanceof Date && !Number.isNaN(dataValue.sourceTimestamp.getTime())
    ? dataValue.sourceTimestamp.toISOString() : null;
  const body = {
    tag: tag.tag, event, feeder: tag.feeder, substation: tag.substation,
    message: `OPC UA ${server.name} ${tag.description} ${open ? 'opened (trip)' : 'closed'}${src ? ` at ${src}` : ''}`,
    eventId: `opcua:${server.name}:${tag.nodeId}:${src || Date.now()}:${event}`,
  };
  for (const k of ['cim_mrid', 'customers']) if (tag[k] !== undefined) body[k] = tag[k];
  if (typeof tag.lat === 'number' && typeof tag.lon === 'number') Object.assign(body, { lat: tag.lat, lon: tag.lon });
  return { body };
}

let opcua;          // node-opcua-client, loaded on first use so the OMS starts without it when unused
let certManager;
async function lib() {
  if (!opcua) opcua = await import('node-opcua-client');
  return opcua;
}
async function getCertManager() {
  if (certManager) return certManager;
  const { OPCUACertificateManager } = await import('node-opcua-certificate-manager');
  certManager = new OPCUACertificateManager({
    rootFolder: process.env.OPCUA_PKI_DIR || DEFAULT_PKI,
    automaticallyAcceptUnknownCertificate: process.env.OPCUA_STRICT_SERVER_CERT !== 'true',
  });
  await certManager.initialize();
  return certManager;
}

class Link {
  constructor(cfg, ingest, log) {
    this.cfg = cfg; this.ingest = ingest; this.log = log;
    this.lastState = new Map();
    this.badTags = new Set();
    this.status = {
      name: cfg.name, endpoint: cfg.endpoint, securityMode: cfg.securityMode, tags: cfg.tags.length,
      connected: false, since: null, lastValueAt: null, lastEvent: null, badQualityTags: 0, unknownValues: 0, error: null, reconnects: 0,
    };
    this.delay = RECONNECT_MIN_MS;
    this.stopped = false;
  }

  async start() {
    if (this.stopped) return;
    const c = this.cfg;
    try {
      const o = await lib();
      const client = o.OPCUAClient.create({
        applicationName: 'OMS',
        applicationUri: 'urn:oms:opcua-client',
        securityMode: o.MessageSecurityMode[c.securityMode],
        securityPolicy: o.SecurityPolicy[c.securityPolicy],
        endpointMustExist: false,
        keepSessionAlive: true,
        // Always our own store, so the client certificate is created for applicationUri above
        // (a strict server rejects a certificate made for another name) and kept in OPCUA_PKI_DIR.
        clientCertificateManager: await getCertManager(),
        // The library reconnects an established connection by itself; the first
        // connect is retried here (onDown) with a growing delay instead.
        connectionStrategy: { maxRetry: 0, initialDelay: 1000, maxDelay: 10000 },
      });
      this.client = client;
      client.on('connection_lost', () => { Object.assign(this.status, { connected: false, error: 'connection lost (reconnecting)' }); this.log(`[opcua] ${c.name} connection lost, reconnecting`); });
      client.on('connection_reestablished', () => { Object.assign(this.status, { connected: true, error: null }); this.status.reconnects++; this.log(`[opcua] ${c.name} reconnected`); });
      await client.connect(c.endpoint);
      const identity = c.username ? { type: o.UserTokenType.UserName, userName: c.username, password: c.password } : undefined;
      this.session = await client.createSession(identity);
      this.session.on('session_closed', () => this.onDown('session closed'));
      this.sub = await this.session.createSubscription2({
        requestedPublishingInterval: Math.max(250, c.samplingMs), requestedLifetimeCount: 600,
        requestedMaxKeepAliveCount: 20, maxNotificationsPerPublish: 0, publishingEnabled: true, priority: 10,
      });
      const items = c.tags.map((t) => ({ nodeId: t.nodeId, attributeId: o.AttributeIds.Value }));
      const group = o.ClientMonitoredItemGroup.create(this.sub, items, { samplingInterval: c.samplingMs, discardOldest: false, queueSize: 10 }, o.TimestampsToReturn.Both);
      group.on('changed', (item, dataValue, index) => this.onValue(c.tags[index], dataValue));
      group.on('err', (msg) => this.log(`[opcua] ${c.name} monitoring: ${msg}`));
      this.group = group;
      Object.assign(this.status, { connected: true, since: new Date().toISOString(), error: null });
      this.delay = RECONNECT_MIN_MS;
      this.log(`[opcua] ${c.name} connected (${c.endpoint}, ${c.securityMode}), ${c.tags.length} tags`);
    } catch (e) {
      this.onDown(e.message || String(e));
    }
  }

  async teardown() {
    const { client, session } = this;
    this.client = this.session = this.sub = this.group = null;
    try { if (session) await session.close(); } catch { /* already gone */ }
    try { if (client) { client.removeAllListeners(); await client.disconnect(); } } catch { /* already gone */ }
  }

  async onDown(reason) {
    const wasUp = this.status.connected;
    Object.assign(this.status, { connected: false, error: reason });
    await this.teardown();
    if (this.stopped || this.timer) return;
    this.log(`[opcua] ${this.cfg.name} ${wasUp ? 'disconnected' : 'not connected'}: ${reason}; retry in ${Math.round(this.delay / 1000)} s`);
    this.status.reconnects++;
    this.timer = setTimeout(() => { this.timer = null; this.start(); }, this.delay);
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
  }

  async onValue(tag, dataValue) {
    if (!tag) return;
    this.status.lastValueAt = new Date().toISOString();
    const r = valueToEvent(this.cfg, tag, dataValue, this.lastState);
    if (r?.bad) this.badTags.add(tag.nodeId); else this.badTags.delete(tag.nodeId);
    this.status.badQualityTags = this.badTags.size;
    if (r?.unknown) { this.status.unknownValues++; return; }
    if (!r?.body) return;
    const body = r.body;
    this.status.lastEvent = { tag: body.tag, event: body.event, at: new Date().toISOString() };
    try {
      await this.ingest(body);
      this.log(`[opcua] ${this.cfg.name}: ${body.tag} ${body.event}`);
    } catch (e) {
      this.log(`[opcua] ${this.cfg.name}: ${body.tag} ${body.event} not stored: ${e.message}`);
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.teardown();
  }
}

// Starts one link per configured server. ingest(body) stores and publishes one
// event; defaults to raiseScadaEvent.
export async function startOpcuaLinks({ configPath = process.env.OPCUA_CONFIG || DEFAULT_CONFIG, config, ingest, log = console.log, env = process.env } = {}) {
  let raw = config;
  if (!raw) {
    if (!existsSync(configPath)) { log(`[opcua] no OPC UA feed (no config at ${configPath})`); return links; }
    try { raw = JSON.parse(readFileSync(configPath, 'utf8')); } catch (e) { log(`[opcua] config ${configPath} not read: ${e.message}`); return links; }
  }
  const { servers, errors } = parseOpcuaConfig(raw, { baseDir: dirname(configPath), env });
  for (const e of errors) log(`[opcua] config: ${e}`);
  if (!ingest) {
    const { raiseScadaEvent } = await import('./scadaIngest.js');
    ingest = (body) => raiseScadaEvent(body, 'OPC UA', 'scada.opcua.event');
  }
  links = servers.map((s) => new Link(s, ingest, log));
  links.forEach((l) => l.start());
  if (!links.length) log('[opcua] no OPC UA feed (no valid servers in the config)');
  return links;
}

export async function stopOpcuaLinks() {
  const l = links;
  links = [];
  await Promise.all(l.map((x) => x.stop()));
  // Release the certificate store (it watches its folders); the next start opens it again.
  if (certManager) { const cm = certManager; certManager = null; await cm.dispose(); }
}

export function opcuaStatus() {
  return { configured: links.length, connected: links.filter((l) => l.status.connected).length, links: links.map((l) => ({ ...l.status })) };
}
