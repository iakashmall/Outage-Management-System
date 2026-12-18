// Request ID + access log unit tests (node:test; part of `npm test`).
import 'express-async-errors';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { requestLog } from './requestLog.js';
import { errorHandler } from './errors.js';

function makeApp(mode) {
  const lines = [];
  const app = express();
  app.use(requestLog({ mode, log: (l) => lines.push(l) }));
  app.use((req, res, next) => { if (req.get('x-user')) req.user = { username: req.get('x-user') }; next(); });
  app.get('/api/ok', (req, res) => res.json({ ok: true }));
  app.get('/api/list', (req, res) => res.json([1, 2]));
  app.get('/api/denied', (req, res) => res.status(403).json({ error: 'Insufficient role' }));
  app.get('/api/boom', async () => { throw new Error('secret detail'); });
  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.get('/api/map/tiles/1/2/3.pbf', (req, res) => res.send('tile'));
  app.get('/api/map/missing.pbf', (req, res) => res.status(404).json({ error: 'no tile' }));
  app.use(errorHandler);
  return { app, lines };
}
async function serve(app) {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const settle = () => new Promise((r) => setTimeout(r, 50)); // 'finish' fires after the client has the answer

test('every answer has an X-Request-Id; error bodies carry the same id; success bodies are unchanged', async () => {
  const { app } = makeApp('all');
  const s = await serve(app);
  try {
    const ok = await fetch(s.base + '/api/ok');
    assert.match(ok.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.deepEqual(await (await fetch(s.base + '/api/list')).json(), [1, 2]);
    const denied = await fetch(s.base + '/api/denied');
    const body = await denied.json();
    assert.equal(body.error, 'Insufficient role');
    assert.equal(body.requestId, denied.headers.get('x-request-id'));
    const boom = await fetch(s.base + '/api/boom');
    const b2 = await boom.json();
    assert.equal(boom.status, 500);
    assert.deepEqual(b2, { error: 'internal server error', reason: 'internal', requestId: boom.headers.get('x-request-id') });
  } finally { s.close(); }
});

test('a sane incoming X-Request-Id is reused; a strange one is replaced', async () => {
  const { app } = makeApp('all');
  const s = await serve(app);
  try {
    assert.equal((await fetch(s.base + '/api/ok', { headers: { 'x-request-id': 'caddy-abc.123' } })).headers.get('x-request-id'), 'caddy-abc.123');
    const odd = (await fetch(s.base + '/api/ok', { headers: { 'x-request-id': 'bad id <script>' } })).headers.get('x-request-id');
    assert.match(odd, /^[0-9a-f-]{36}$/);
  } finally { s.close(); }
});

test('one log line per call with id, method, path without query, status, ms and user; health and map tiles skipped', async () => {
  const { app, lines } = makeApp('all');
  const s = await serve(app);
  try {
    const r = await fetch(s.base + '/api/denied?phone=9999999999', { headers: { 'x-user': 'op.one' } });
    await fetch(s.base + '/api/health');
    await fetch(s.base + '/api/map/tiles/1/2/3.pbf');
    await fetch(s.base + '/api/map/missing.pbf');
    await settle();
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], new RegExp(`^\\[req\\] ${r.headers.get('x-request-id')} GET /api/denied 403 \\d+ms user=op\\.one ip=`));
    assert.ok(!lines[0].includes('9999999999'), 'query string must not be logged');
    assert.match(lines[1], /GET \/api\/map\/missing\.pbf 404 /);
  } finally { s.close(); }
});

test('ACCESS_LOG=errors logs only failures; off logs nothing but still sets ids', async () => {
  const e = makeApp('errors');
  const s1 = await serve(e.app);
  try {
    await fetch(s1.base + '/api/ok');
    await fetch(s1.base + '/api/denied');
    await settle();
    assert.equal(e.lines.length, 1);
    assert.match(e.lines[0], / 403 /);
  } finally { s1.close(); }
  const o = makeApp('off');
  const s2 = await serve(o.app);
  try {
    const r = await fetch(s2.base + '/api/denied');
    assert.ok((await r.json()).requestId);
    await settle();
    assert.equal(o.lines.length, 0);
  } finally { s2.close(); }
});
