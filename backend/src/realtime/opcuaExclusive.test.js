// One SCADA connection across app servers: the OPC UA link runs only in the process holding the "opcua-link"
// lock; the other process is standby and shows the active one's status from the shared cache.
// No database or OPC UA server: the lock, the link start and the cache are fakes. The real two-process
// failover is in src/selftest-opcua-failover.js.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startOpcuaExclusive, opcuaStatusShared, resetOpcuaModeForTests } from './opcuaLink.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeCache = () => {
  const m = new Map();
  return { m, cacheGet: async (k) => m.get(k) ?? null, cacheSet: async (k, v) => { m.set(k, v); } };
};
afterEach(() => resetOpcuaModeForTests());

test('no config path in use: single mode, own status', async () => {
  const s = await opcuaStatusShared();
  assert.equal(s.mode, 'single');
  assert.equal(s.configured, 0);
});

test('lock not granted: standby, the link is not started, status comes from the active server', async () => {
  const cache = fakeCache();
  let started = 0, registered = null;
  await startOpcuaExclusive({ runExclusive: async (name) => { registered = name; }, start: async () => { started++; }, cache, log: () => {} });
  assert.equal(registered, 'opcua-link');
  assert.equal(started, 0, 'standby does not connect to SCADA');

  let s = await opcuaStatusShared();
  assert.equal(s.mode, 'standby');
  assert.equal(s.activeServer, null, 'nobody reporting yet');

  cache.m.set('opcua-link-status', { server: 'oms-a', at: new Date().toISOString(),
    status: { configured: 1, connected: 1, links: [{ name: 'Action.NET', connected: true }] } });
  s = await opcuaStatusShared();
  assert.deepEqual([s.mode, s.activeServer, s.configured, s.connected, s.links[0].name], ['standby', 'oms-a', 1, 1, 'Action.NET']);
});

test('lock granted (now or later): active, the link starts once, status is published', async () => {
  const cache = fakeCache();
  let started = 0, grant;
  const runExclusive = async (name, fn) => { grant = fn; };
  await startOpcuaExclusive({ runExclusive, start: async () => { started++; }, cache, log: () => {}, publishMs: 20 });
  assert.equal((await opcuaStatusShared()).mode, 'standby');

  await grant(); // the other server stopped: the lock is ours
  assert.equal(started, 1);
  const s = await opcuaStatusShared();
  assert.equal(s.mode, 'active');
  const pub = cache.m.get('opcua-link-status');
  assert.ok(pub && pub.server === s.server && pub.status.configured === 0, 'status published under this server name');
  const first = pub.at;
  await wait(60);
  assert.notEqual(cache.m.get('opcua-link-status').at, first, 'republished while active');
});

test('a cache outage does not break the status endpoint', async () => {
  const broken = { cacheGet: async () => { throw new Error('redis down'); }, cacheSet: async () => { throw new Error('redis down'); } };
  await startOpcuaExclusive({ runExclusive: async () => {}, start: async () => {}, cache: broken, log: () => {} });
  const s = await opcuaStatusShared();
  assert.equal(s.mode, 'standby');
  assert.equal(s.activeServer, null);
});
