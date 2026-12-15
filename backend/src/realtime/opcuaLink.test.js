// Live OPC UA link against a real in-process OPC UA server (node-opcua-server):
// config checks, value mapping, trip/reclose over a subscription, quality and
// unknown-value handling, and retry of an unreachable server.
// No database: ingest is replaced by a collector.
import { test, before, after } from 'node:test';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { OPCUAServer } from 'node-opcua-server';
import { DataType, StatusCodes } from 'node-opcua-client';
import { OPCUACertificateManager } from 'node-opcua-certificate-manager';
import { startOpcuaLinks, stopOpcuaLinks, opcuaStatus, parseOpcuaConfig, valueToEvent, parseCsv, normalizeValue, buildSamples, analogValue } from './opcuaLink.js';

const PORT = 48401;
// The client's certificate store: a throwaway folder, never backend/opcua-pki.
const PKI = mkdtempSync(join(tmpdir(), 'oms-opcua-pki-'));
process.env.OPCUA_PKI_DIR = PKI;
// The test server's own store: unknown client certificates are rejected until trusted, like Action.NET.
const SERVER_PKI = mkdtempSync(join(tmpdir(), 'oms-opcua-srv-pki-'));
let serverCerts;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(50); }
  return false;
}

let server;
const vars = {};
before(async () => {
  serverCerts = new OPCUACertificateManager({ rootFolder: SERVER_PKI, automaticallyAcceptUnknownCertificate: false });
  server = new OPCUAServer({
    serverCertificateManager: serverCerts,
    port: PORT, resourcePath: '/ActionNET', allowAnonymous: true,
    // like a real SCADA server: secure endpoints too, and a username check
    securityModes: [1, 2, 3], securityPolicies: ['http://opcfoundation.org/UA/SecurityPolicy#None', 'http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256'],
    userManager: { isValidUser: (u, p) => u === 'oms_reader' && p === 'reader-pw' },
  });
  await server.initialize();
  const ns = server.engine.addressSpace.getOwnNamespace();
  const folder = ns.addFolder(server.engine.addressSpace.rootFolder.objects, { browseName: 'UPCL' });
  const add = (id, dataType, value) => {
    vars[id] = ns.addVariable({ componentOf: folder, browseName: id, nodeId: `ns=1;s=${id}`, dataType, minimumSamplingInterval: 100 });
    vars[id].setValueFromSource({ dataType: DataType[dataType], value });
  };
  add('BINDAL.FDR1.CB', 'Boolean', false);   // closed
  add('BINDAL.FDR2.CB', 'Boolean', true);    // already open when the OMS connects
  add('GOVINDGARH.FDR4.DP', 'Int32', 2);     // double point: 1 open, 2 closed, 0 intermediate
  add('BINDAL.FDR1.VR', 'Double', 6.35);     // kV phase-to-neutral
  add('BINDAL.FDR1.VY', 'Double', 6.30);
  add('BINDAL.FDR1.IR', 'Float', 180);       // A
  add('BINDAL.FDR3.CB', 'Boolean', false);
  await server.start();
});
after(async () => {
  await stopOpcuaLinks();
  if (server) await server.shutdown(0);
  if (serverCerts) await serverCerts.dispose();
  rmSync(PKI, { recursive: true, force: true });
  rmSync(SERVER_PKI, { recursive: true, force: true });
});
const set = (id, dataType, value, statusCode = StatusCodes.Good) =>
  vars[id].setValueFromSource({ dataType: DataType[dataType], value }, statusCode);

test('normalizeValue and parseCsv', () => {
  assert.deepEqual([true, false, 1, 0, ' On ', null].map(normalizeValue), ['true', 'false', '1', '0', 'on', '']);
  const rows = parseCsv('﻿nodeId,feeder,openValues\r\n"ns=2;s=A,1",F1,1|true\n\nns=2;s=B,"Bindal ""F2""",\n');
  assert.deepEqual(rows, [
    { nodeId: 'ns=2;s=A,1', feeder: 'F1', openValues: '1|true' },
    { nodeId: 'ns=2;s=B', feeder: 'Bindal "F2"', openValues: '' },
  ]);
});

test('config: bad entries are reported, good ones kept, CSV tags merged', () => {
  const csv = 'nodeId,tag,feeder,substation,openValues,closedValues,customers\nns=2;s=C,C.CB,F3,S1,1,2,120\nns=2;s=D,,F4,,,,\nns=2;s=E,,,,1,1,\n';
  const { servers, errors } = parseOpcuaConfig({ servers: [
    { name: 'ok', endpoint: 'opc.tcp://10.0.0.5:4840', feeder: 'DEF', tagsCsv: 'tags.csv',
      tags: [{ nodeId: 'ns=2;s=A' }, { nodeId: 'ns=2;s=A' }] },
    { name: 'badurl', endpoint: 'http://x', tags: [{ nodeId: 'ns=2;s=A' }] },
    { name: 'badmode', endpoint: 'opc.tcp://x:1', securityMode: 'Sign', securityPolicy: 'None', tags: [{ nodeId: 'ns=2;s=A' }] },
    { name: 'nopass', endpoint: 'opc.tcp://x:1', username: 'u', passwordEnv: 'NOPE', tags: [{ nodeId: 'ns=2;s=A' }] },
    { name: 'withpass', endpoint: 'opc.tcp://x:1', securityMode: 'SignAndEncrypt', username: 'u', passwordEnv: 'PW', tags: [{ nodeId: 'ns=2;s=A' }] },
  ] }, { readFile: () => csv, env: { PW: 'secret' } });

  assert.deepEqual(servers.map((s) => s.name), ['ok', 'withpass']);
  const ok = servers[0];
  assert.equal(ok.securityMode, 'None');
  assert.deepEqual(ok.tags.map((t) => t.nodeId), ['ns=2;s=A', 'ns=2;s=C', 'ns=2;s=D']);
  assert.deepEqual(ok.tags[0].openValues, ['true', '1'], 'default open values');
  assert.equal(ok.tags[0].feeder, 'DEF', 'server default feeder');
  assert.deepEqual([ok.tags[1].tag, ok.tags[1].feeder, ok.tags[1].openValues, ok.tags[1].closedValues, ok.tags[1].customers], ['C.CB', 'F3', ['1'], ['2'], 120]);
  assert.equal(servers[1].securityPolicy, 'Basic256Sha256', 'secure mode defaults to Basic256Sha256');
  assert.equal(servers[1].password, 'secret', 'password from the environment');
  for (const e of ['ok: tag ns=2;s=A: listed twice', 'ok: tag ns=2;s=E: a value is both open and closed', 'badurl:', 'badmode:', 'nopass: username set but no password'])
    assert.ok(errors.some((x) => x.startsWith(e)), `expected error: ${e}\n${errors.join('\n')}`);
});

test('value mapping: first sight, trip, same, reclose, quality, unknown, double point', () => {
  const srv = { name: 'S' };
  const t = { nodeId: 'n1', tag: 'T1', description: 'd', feeder: 'F', substation: 'SS', openValues: ['true', '1'], closedValues: ['false', '0'], cim_mrid: 'SW:1' };
  const dp = { nodeId: 'n2', tag: 'T2', description: 'd', openValues: ['1'], closedValues: ['2'] };
  const last = new Map();
  const dv = (value, extra = {}) => ({ value: { value }, statusCode: StatusCodes.Good, sourceTimestamp: new Date('2026-12-14T10:00:00Z'), ...extra });

  assert.equal(valueToEvent(srv, t, dv(false), last), null, 'first sight closed: nothing');
  const a = valueToEvent(srv, t, dv(true), last).body;
  assert.deepEqual([a.tag, a.event, a.feeder, a.substation, a.cim_mrid], ['T1', 'trip', 'F', 'SS', 'SW:1']);
  assert.equal(a.eventId, 'opcua:S:n1:2026-12-14T10:00:00.000Z:trip');
  assert.equal(valueToEvent(srv, t, dv(1), last), null, 'same state (1 = true): nothing');
  assert.equal(valueToEvent(srv, t, dv(false), last).body.event, 'reclose');
  assert.deepEqual(valueToEvent(srv, t, dv(true, { statusCode: StatusCodes.BadCommunicationError }), last), { bad: true });
  assert.equal(last.get('n1'), false, 'a Bad value does not change the state');

  assert.equal(valueToEvent(srv, dp, dv(1), last).body.event, 'trip', 'double point, first sight open: trip');
  assert.deepEqual(valueToEvent(srv, dp, dv(0), last), { unknown: true, value: '0' }, 'intermediate ignored');
  assert.equal(valueToEvent(srv, dp, dv(2), last).body.event, 'reclose');
});

test('trip and reclose arrive over a live OPC UA subscription', async () => {
  const got = [];
  await startOpcuaLinks({
    log: () => {},
    config: { servers: [{ name: 'Test Action.NET', endpoint: `opc.tcp://127.0.0.1:${PORT}/ActionNET`, samplingMs: 100, tags: [
      { nodeId: 'ns=1;s=BINDAL.FDR1.CB', tag: 'BINDAL.FDR1.CB', feeder: 'Bindal F1', substation: 'BINDAL', cim_mrid: 'SW:F1' },
      { nodeId: 'ns=1;s=BINDAL.FDR2.CB', tag: 'BINDAL.FDR2.CB', feeder: 'Bindal F2' },
      { nodeId: 'ns=1;s=GOVINDGARH.FDR4.DP', tag: 'GOVINDGARH.FDR4.DP', openValues: ['1'], closedValues: ['2'] },
      { nodeId: 'ns=1;s=NOT.THERE', tag: 'NOT.THERE' },
    ] }] },
    ingest: async (body) => { got.push(body); },
  });
  assert.ok(await until(() => opcuaStatus().connected === 1, 20000), `link connects: ${JSON.stringify(opcuaStatus())}`);

  assert.ok(await until(() => got.length === 1), 'already-open breaker raises one trip');
  assert.deepEqual([got[0].tag, got[0].event], ['BINDAL.FDR2.CB', 'trip']);

  set('BINDAL.FDR1.CB', 'Boolean', true);
  assert.ok(await until(() => got.length === 2), 'trip received');
  assert.deepEqual([got[1].tag, got[1].event, got[1].feeder, got[1].substation, got[1].cim_mrid], ['BINDAL.FDR1.CB', 'trip', 'Bindal F1', 'BINDAL', 'SW:F1']);
  assert.match(got[1].eventId, /^opcua:Test Action\.NET:ns=1;s=BINDAL\.FDR1\.CB:.+:trip$/);

  set('BINDAL.FDR1.CB', 'Boolean', false);
  assert.ok(await until(() => got.length === 3), 'reclose received');
  assert.equal(got[2].event, 'reclose');

  set('BINDAL.FDR1.CB', 'Boolean', true, StatusCodes.BadCommunicationError);
  assert.ok(await until(() => opcuaStatus().links[0].badQualityTags === 1), 'bad quality counted');
  await wait(600);
  assert.equal(got.length, 3, 'a Bad value raises nothing');
  set('BINDAL.FDR1.CB', 'Boolean', false);
  assert.ok(await until(() => opcuaStatus().links[0].badQualityTags === 0), 'quality back to Good');
  await wait(400);
  assert.equal(got.length, 3, 'Good again with the same (closed) state raises nothing');

  set('GOVINDGARH.FDR4.DP', 'Int32', 0);
  assert.ok(await until(() => opcuaStatus().links[0].unknownValues === 1), 'intermediate value counted as unknown');
  set('GOVINDGARH.FDR4.DP', 'Int32', 1);
  assert.ok(await until(() => got.length === 4), 'double point trip');
  assert.deepEqual([got[3].tag, got[3].event], ['GOVINDGARH.FDR4.DP', 'trip']);

  const s = opcuaStatus().links[0];
  assert.ok(s.lastValueAt && s.lastEvent.event === 'trip' && s.tags === 4);
});

test('SignAndEncrypt with a username: refused until the server trusts the OMS certificate, then connects', async () => {
  await stopOpcuaLinks();
  const got = [];
  const cfg = (pwEnv) => ({ servers: [{ name: 'Secure', endpoint: `opc.tcp://127.0.0.1:${PORT}/ActionNET`, samplingMs: 100,
    securityMode: 'SignAndEncrypt', securityPolicy: 'Basic256Sha256', username: 'oms_reader', passwordEnv: pwEnv,
    tags: [{ nodeId: 'ns=1;s=BINDAL.FDR1.CB', tag: 'BINDAL.FDR1.CB' }] }] });
  const env = { GOOD_PW: 'reader-pw', BAD_PW: 'wrong' };

  // 1. First attempt: the server does not know the OMS certificate yet.
  await startOpcuaLinks({ log: () => {}, env, config: cfg('GOOD_PW'), ingest: async (b) => { got.push(b); } });
  assert.ok(await until(() => opcuaStatus().links[0].reconnects >= 1, 20000), 'untrusted certificate: refused, retried');
  assert.equal(opcuaStatus().connected, 0);

  // 2. The server admin trusts it (the one-time step on Action.NET); the next retry connects.
  const pemFile = readdirSync(join(PKI, 'own', 'certs')).find((f) => f.endsWith('.pem'));
  assert.ok(pemFile, 'client certificate kept in OPCUA_PKI_DIR');
  const pem = readFileSync(join(PKI, 'own', 'certs', pemFile), 'utf8');
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  await serverCerts.trustCertificate(der);
  assert.ok(await until(() => opcuaStatus().connected === 1, 25000), `secure link connects after trust: ${JSON.stringify(opcuaStatus())}`);
  assert.equal(opcuaStatus().links[0].securityMode, 'SignAndEncrypt');
  set('BINDAL.FDR1.CB', 'Boolean', true);
  assert.ok(await until(() => got.some((b) => b.event === 'trip')), 'trip over the encrypted session');
  set('BINDAL.FDR1.CB', 'Boolean', false);
  await stopOpcuaLinks();

  // 3. Trusted certificate but a wrong password: refused.
  await startOpcuaLinks({ log: () => {}, env, config: cfg('BAD_PW'), ingest: async () => {} });
  assert.ok(await until(() => opcuaStatus().links[0].reconnects >= 1, 20000), 'wrong password: refused, retried');
  assert.equal(opcuaStatus().connected, 0);
});

test('an unreachable server is shown as down and retried', async () => {
  await stopOpcuaLinks();
  await startOpcuaLinks({ log: () => {}, ingest: async () => {},
    config: { servers: [{ name: 'Down', endpoint: `opc.tcp://127.0.0.1:${PORT + 1}`, tags: [{ nodeId: 'ns=1;s=X' }] }] } });
  assert.ok(await until(() => opcuaStatus().links[0].reconnects >= 1 && opcuaStatus().links[0].error, 15000), JSON.stringify(opcuaStatus()));
  assert.equal(opcuaStatus().connected, 0);
  await stopOpcuaLinks();
});

test('no config file means no feed', async () => {
  const logs = [];
  const l = await startOpcuaLinks({ configPath: '/nonexistent/opcua.json', log: (m) => logs.push(m) });
  assert.equal(l.length, 0);
  assert.ok(logs.some((m) => m.includes('no OPC UA feed')));
});

test('analog config, values and samples', () => {
  const { servers, errors } = parseOpcuaConfig({ servers: [{ name: 'A', endpoint: 'opc.tcp://h:4840', telemetryMs: 5000, tags: [
    { nodeId: 'v1', kind: 'analog', feeder: 'Bindal F1', quantity: 'V_R', scale: 1000 },
    { nodeId: 'i1', kind: 'analog', feeder: 'Bindal F1', quantity: 'i_r' },
    { nodeId: 'x1', kind: 'analog', quantity: 'v_y' },
    { nodeId: 'x2', kind: 'analog', feeder: 'F', quantity: 'mw' },
    { nodeId: 'x3', kind: 'analog', feeder: 'Bindal F1', quantity: 'v_r' },
    { nodeId: 'x4', kind: 'analog', feeder: 'G', quantity: 'v_b', scale: -1 },
    { nodeId: 'x5', kind: 'meter' },
  ] }] });
  assert.equal(servers[0].telemetryMs, 5000);
  assert.deepEqual(servers[0].analogs.map((a) => [a.nodeId, a.quantity, a.scale]), [['v1', 'v_r', 1000], ['i1', 'i_r', 1]]);
  assert.equal(servers[0].tags.length, 0, 'analog-only server is valid');
  assert.equal(errors.length, 5, errors.join('; '));
  for (const m of [/x1: an analog needs a feeder/, /x2: quantity must be/, /x3: Bindal F1 v_r is listed twice/, /x4: scale/, /x5: kind/]) assert.ok(errors.some((e) => m.test(e)), String(m));

  const good = { statusCode: StatusCodes.Good, value: { value: 6.35 } };
  assert.equal(analogValue({ scale: 1000 }, good), 6350);
  assert.equal(analogValue({ scale: 1 }, { statusCode: StatusCodes.Good, value: { value: -12 } }), 12, 'direction ignored');
  assert.equal(analogValue({ scale: 1 }, { statusCode: StatusCodes.BadSensorFailure, value: { value: 1 } }), null);
  assert.equal(analogValue({ scale: 1 }, { statusCode: StatusCodes.Good, value: { value: 'x' } }), null);

  const analogs = [{ nodeId: 'v1', feeder: 'F1', quantity: 'v_r' }, { nodeId: 'i1', feeder: 'F1', quantity: 'i_r' }, { nodeId: 'v2', feeder: 'F2', quantity: 'v_r' }];
  const now = Date.parse('2026-12-15T10:00:00Z');
  const samples = buildSamples(analogs, new Map([['v1', { value: 6350, at: now }], ['i1', { value: 180, at: now - 99_000 }]]), now, 60_000);
  assert.deepEqual(samples, [{ feeder: 'F1', ts: '2026-12-15T10:00:00.000Z', v_r: 6350, v_y: null, v_b: null, i_r: null, i_y: null, i_b: null, quality: 'GOOD', source: 'OPCUA' }],
    'stale current left out, feeder with no value gives no sample');
});

test('analog values become feeder telemetry samples, a Bad value becomes missing', async () => {
  await stopOpcuaLinks();
  const batches = [];
  await startOpcuaLinks({
    log: () => {},
    config: { servers: [{ name: 'Analogs', endpoint: `opc.tcp://127.0.0.1:${PORT}/ActionNET`, samplingMs: 100, telemetryMs: 1000, tags: [
      { nodeId: 'ns=1;s=BINDAL.FDR1.VR', kind: 'analog', feeder: 'Bindal F1', quantity: 'v_r', scale: 1000 },
      { nodeId: 'ns=1;s=BINDAL.FDR1.VY', kind: 'analog', feeder: 'Bindal F1', quantity: 'v_y', scale: 1000 },
      { nodeId: 'ns=1;s=BINDAL.FDR1.IR', kind: 'analog', feeder: 'Bindal F1', quantity: 'i_r' },
    ] }] },
    ingest: async () => {},
    storeSamples: async (b) => { batches.push(b); },
  });
  assert.ok(await until(() => batches.length >= 2, 20000), 'samples written every interval');
  const s = batches.at(-1)[0];
  assert.deepEqual([s.feeder, Math.round(s.v_r), Math.round(s.v_y), s.v_b, s.i_r, s.source], ['Bindal F1', 6350, 6300, null, 180, 'OPCUA'],
    'unchanged values keep being written (OPC UA sends only changes)');
  set('BINDAL.FDR1.IR', 'Float', 180, StatusCodes.BadSensorFailure);
  assert.ok(await until(() => batches.at(-1)[0].i_r === null), 'a Bad current is written as missing');
  const st = opcuaStatus().links[0];
  assert.equal(st.analogs, 3);
  assert.ok(st.samplesWritten >= 2 && st.badQualityTags === 1);
  set('BINDAL.FDR1.IR', 'Float', 175);
  await stopOpcuaLinks();
});

test('a trip is not lost while the database cannot store it', async () => {
  await stopOpcuaLinks();
  let down = true;
  const stored = [];
  await startOpcuaLinks({
    log: () => {},
    config: { servers: [{ name: 'Retry', endpoint: `opc.tcp://127.0.0.1:${PORT}/ActionNET`, samplingMs: 100, tags: [
      { nodeId: 'ns=1;s=BINDAL.FDR3.CB', tag: 'BINDAL.FDR3.CB' }] }] },
    ingest: async (b) => { if (down) throw new Error('database unavailable'); stored.push(b); },
  });
  assert.ok(await until(() => opcuaStatus().connected === 1, 20000));
  await wait(500);
  set('BINDAL.FDR3.CB', 'Boolean', true);
  assert.ok(await until(() => opcuaStatus().links[0].events.retries >= 1), 'failed store is retried');
  assert.equal(stored.length, 0);
  set('BINDAL.FDR3.CB', 'Boolean', false);
  await wait(300);
  down = false;
  assert.ok(await until(() => stored.length === 2, 10000), `trip and reclose stored once the database is back: ${stored.length}`);
  assert.deepEqual(stored.map((b) => b.event), ['trip', 'reclose'], 'in order');
  assert.equal(opcuaStatus().links[0].events.pending, 0);
  await stopOpcuaLinks();
});
