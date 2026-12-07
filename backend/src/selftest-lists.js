// Bounded screen lists self-test (2 Dec 2026; docs/LOAD_TEST_RESULTS_2026-12-02.md,
// storm-size breakpoint): GET /incidents and GET /alarms no longer send every
// row ever stored. Real DB, real routes, an operator identity injected the way
// requireAuth attaches it.
//   - /incidents: unfinished + opened/resolved in the last 24 h; old finished ones left out
//   - /incidents?q=: searches ALL incidents (old ones too), at most ?limit
//   - /incidents?scope=all: the full history
//   - /alarms: unacknowledged first (however old), then the last 24 h, capped at ?limit;
//     true unacknowledged totals in headers even when capped; ?before pages back
//   - POST /alarms/ack-all acknowledges old unacknowledged alarms too
//   - the list indexes exist
// Run: DATABASE_URL=<scratch db> node src/selftest-lists.js
// Destructive: it runs seed --force. It does not read .env.
import express from 'express';
import { migrate, db } from './infra/db.js';
import { seed } from './infra/seed.js';
import { api } from './routes/api.js';
import { initBus } from './domain/bus.js';

if (!process.env.DATABASE_URL) {
  console.error('selftest-lists: set DATABASE_URL to a scratch database (this test reseeds it)');
  process.exit(2);
}
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'selftest-only-key';
delete process.env.LIST_RECENT_HOURS;

await migrate();
await seed({ force: true });
await initBus();

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => {
  ok ? passes++ : fails++;
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`);
};

// Fixture rows, cloned from a seeded incident so every NOT NULL column is filled.
const DAY = 24 * 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
async function addIncident(id, { status, openedAgo, resolvedAgo = null, feeder }) {
  await db.none(`INSERT INTO incidents (id,type,severity,status,zone,feeder,customers,cause,lat,lon,opened_at,sla_due_at,source,substation,open_trip_tags,momentary,resolved_at)
    SELECT $1, type, severity, $2, zone, $3, 10, 'lists selftest', lat, lon, $4, sla_due_at, 'SCADA', substation, '[]'::jsonb, false, $5
    FROM incidents WHERE id NOT LIKE 'LST-%' ORDER BY id LIMIT 1`, [id, status, feeder, ago(openedAgo), resolvedAgo == null ? null : ago(resolvedAgo)]);
}
async function addAlarm(id, { tsAgo, ack, priority = 1 }) {
  await db.none(`INSERT INTO alarms (id,tag,condition,limit_val,priority,message,ts,ack)
    VALUES ($1, 'LST.' || $1, 'CRITICAL', 'TRIP', $2, 'lists selftest', $3, $4)`, [id, priority, ago(tsAgo), ack]);
}

const USER = { username: 'op.lists', roles: ['oms_operator', 'system_admin'], crewId: null };
const app = express();
app.use(express.json());
app.use((req, res, next) => { req.user = USER; next(); });
app.use('/api', api);

const server = app.listen(0, async () => {
  const { port } = server.address();
  const call = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, headers: r.headers, body: await r.json().catch(() => ({})) };
  };
  const ids = (rows) => new Set(rows.map((r) => r.id));

  try {
    console.log('-- incidents');
    await addIncident('LST-OPEN-OLD', { status: 'open', openedAgo: 10 * DAY, feeder: 'LST-F1' });
    await addIncident('LST-NEW', { status: 'dispatched', openedAgo: 3600e3, feeder: 'LST-F2' });
    await addIncident('LST-RESOLVED-RECENT', { status: 'resolved', openedAgo: 5 * DAY, resolvedAgo: 2 * 3600e3, feeder: 'LST-F3' });
    await addIncident('LST-RESOLVED-OLD', { status: 'resolved', openedAgo: 9 * DAY, resolvedAgo: 8 * DAY, feeder: 'LST-F4' });
    await addIncident('LST-CLOSED-OLD', { status: 'closed', openedAgo: 30 * DAY, resolvedAgo: 29 * DAY, feeder: 'LST-F5' });

    let r = await call('GET', '/incidents');
    let got = ids(r.body);
    check('GET /incidents -> 200, an array', r.status === 200 && Array.isArray(r.body), String(r.status));
    check('live view keeps an unfinished incident opened 10 days ago', got.has('LST-OPEN-OLD'));
    check('live view keeps one opened in the last hour', got.has('LST-NEW'));
    check('live view keeps one resolved 2 h ago (opened 5 days ago)', got.has('LST-RESOLVED-RECENT'));
    check('live view leaves out one resolved 8 days ago', !got.has('LST-RESOLVED-OLD'));
    check('live view leaves out one closed 29 days ago', !got.has('LST-CLOSED-OLD'));
    check('live view is newest first', r.body.every((x, i, a) => i === 0 || a[i - 1].opened_at >= x.opened_at));

    r = await call('GET', '/incidents?hours=240');
    check('?hours=240 widens the window (resolved 8 days ago is back)', ids(r.body).has('LST-RESOLVED-OLD'));

    r = await call('GET', '/incidents?scope=all');
    got = ids(r.body);
    check('?scope=all is the full history', got.has('LST-CLOSED-OLD') && got.has('LST-RESOLVED-OLD') && got.has('LST-NEW'));

    r = await call('GET', '/incidents?q=LST-CLOSED');
    check('?q= finds an old closed incident by id', r.body.length === 1 && r.body[0].id === 'LST-CLOSED-OLD', JSON.stringify(r.body.map((x) => x.id)));
    r = await call('GET', '/incidents?q=lst-f4');
    check('?q= matches the feeder, case-insensitive', r.body.some((x) => x.id === 'LST-RESOLVED-OLD'));
    r = await call('GET', '/incidents?q=LST-&limit=2');
    check('?q= honours ?limit', r.body.length === 2, String(r.body.length));
    r = await call('GET', '/incidents?q=' + encodeURIComponent('%'));
    check('?q=% is a literal percent, not "match everything"', r.status === 200 && r.body.length === 0, String(r.body.length));

    console.log('-- alarms');
    await db.none("DELETE FROM alarms");
    await addAlarm('LST-A-UNACK-OLD', { tsAgo: 20 * DAY, ack: 0, priority: 1 });
    await addAlarm('LST-A-ACK-OLD', { tsAgo: 3 * DAY, ack: 1 });
    for (let i = 0; i < 30; i++) await addAlarm(`LST-A-RECENT-${String(i).padStart(2, '0')}`, { tsAgo: (i + 1) * 60e3, ack: i % 2, priority: 1 + (i % 3) });

    r = await call('GET', '/alarms');
    got = ids(r.body);
    check('GET /alarms -> 200, an array', r.status === 200 && Array.isArray(r.body));
    check('keeps an unacknowledged alarm from 20 days ago', got.has('LST-A-UNACK-OLD'));
    check('leaves out an acknowledged alarm from 3 days ago', !got.has('LST-A-ACK-OLD'));
    check('keeps the last 24 h, acknowledged or not', [...Array(30).keys()].every((i) => got.has(`LST-A-RECENT-${String(i).padStart(2, '0')}`)));
    const unackedExpected = 1 + 15;
    check('X-Alarms-Unacked is the true total', r.headers.get('x-alarms-unacked') === String(unackedExpected), r.headers.get('x-alarms-unacked'));
    check('X-List-Truncated false under the cap', r.headers.get('x-list-truncated') === 'false');

    r = await call('GET', '/alarms?limit=5');
    check('?limit=5 caps the list', r.body.length === 5, String(r.body.length));
    check('capped list is unacknowledged first', r.body.every((a) => a.ack === 0), JSON.stringify(r.body.map((a) => a.ack)));
    check('capped list still reports the true unacknowledged total', r.headers.get('x-alarms-unacked') === String(unackedExpected));
    const p = ['p1', 'p2', 'p3'].map((k) => Number(r.headers.get(`x-alarms-unacked-${k}`)));
    check('per-priority unacknowledged totals add up', p[0] + p[1] + p[2] === unackedExpected, JSON.stringify(p));
    check('X-List-Truncated true when the cap is hit', r.headers.get('x-list-truncated') === 'true');

    r = await call('GET', '/alarms?limit=0');
    check('?limit=0 falls back to the default cap (500), never unlimited', r.body.length >= 1 && r.body.length <= 500, String(r.body.length));

    const cut = (await call('GET', '/alarms')).body.find((a) => a.id === 'LST-A-RECENT-10').ts;
    r = await call('GET', `/alarms?before=${encodeURIComponent(cut)}`);
    check('?before pages back: only alarms older than the cursor', r.body.length > 0 && r.body.every((a) => a.ts < cut), String(r.body.length));
    r = await call('GET', `/alarms?before=${encodeURIComponent(cut)}&hours=744`);
    check('?before with a wider window reaches the acknowledged 3-day-old alarm', ids(r.body).has('LST-A-ACK-OLD'));

    r = await call('POST', '/alarms/ack-all');
    check('ack-all -> 200', r.status === 200, String(r.status));
    const left = (await db.one('SELECT count(*)::int n FROM alarms WHERE ack = 0')).n;
    check('ack-all acknowledged every alarm, including the 20-day-old one', left === 0, `left=${left}`);

    console.log('-- shared list cache and compression (1b/1c)');
    const { listCacheStats } = await import('./infra/listCache.js');
    const { bus, TOPICS } = await import('./domain/bus.js');
    const raw = (path, headers = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, { headers });
    let rr = await raw('/incidents', { 'Accept-Encoding': 'gzip' });
    check('live incidents are sent gzipped to a client that accepts gzip', rr.headers.get('content-encoding') === 'gzip', String(rr.headers.get('content-encoding')));
    const etag = rr.headers.get('etag');
    check('live incidents carry an ETag and Cache-Control: no-cache', !!etag && /no-cache/.test(rr.headers.get('cache-control') || ''), String(etag));
    await rr.arrayBuffer();
    rr = await raw('/incidents', { 'If-None-Match': etag });
    check('same ETag -> 304 Not Modified, no body', rr.status === 304, String(rr.status));
    rr = await raw('/incidents', { 'Accept-Encoding': 'identity' });
    const plain = await rr.json();
    check('a client without gzip gets plain JSON, same list', rr.headers.get('content-encoding') == null && Array.isArray(plain) && plain.some((x) => x.id === 'LST-NEW'));

    const b0 = listCacheStats.builds;
    const many = await Promise.all(Array.from({ length: 50 }, () => call('GET', '/incidents')));
    check('50 screens at once: every one gets the list', many.every((m) => m.status === 200 && m.body.length === plain.length));
    check('50 screens at once: the list is built at most once', listCacheStats.builds - b0 <= 1, `builds=${listCacheStats.builds - b0}`);

    // A person's change clears the lists at once: the screen that made it sees it on its next load.
    await addAlarm('LST-A-CACHE', { tsAgo: 1000, ack: 0 });
    await new Promise((r) => setTimeout(r, 1100)); // past LIST_CACHE_MS, so the next GET rebuilds
    check('a new alarm shows up after the cache period', (await call('GET', '/alarms')).body.some((a) => a.id === 'LST-A-CACHE' && a.ack === 0));
    r = await call('POST', '/alarms/LST-A-CACHE/ack');
    r = await call('GET', '/alarms');
    check('ack by an operator is visible on the very next load (cache cleared)', r.body.some((a) => a.id === 'LST-A-CACHE' && a.ack === 1));

    // Machine traffic marks the lists changed: the screens reload on that very event and must see it.
    await call('GET', '/incidents');
    await addIncident('LST-BUS', { status: 'open', openedAgo: 1000, feeder: 'LST-F9' });
    bus.publish(TOPICS.INCIDENT_CREATED, { id: 'LST-BUS' });
    check('the reload right after an incident event already shows it', (await call('GET', '/incidents')).body.some((x) => x.id === 'LST-BUS'));
    // A change that lands while a build is running is not lost to the requests that come after it.
    const slow = call('GET', '/incidents?hours=25');            // starts a build (its own key, cold)
    await addIncident('LST-RACE', { status: 'open', openedAgo: 1000, feeder: 'LST-F10' });
    bus.publish(TOPICS.INCIDENT_CREATED, { id: 'LST-RACE' });    // a change during that build
    const after = await call('GET', '/incidents?hours=25');
    await slow;
    check('a change during a running build: the next request still sees it', after.body.some((x) => x.id === 'LST-RACE'));
    // Screens reloading together after one event: one build serves them all.
    bus.publish(TOPICS.INCIDENT_UPDATED, { id: 'LST-BUS' });
    const b1 = listCacheStats.builds;
    await Promise.all(Array.from({ length: 50 }, () => call('GET', '/incidents')));
    check('50 screens reloading after one event: one build', listCacheStats.builds - b1 <= 1, `builds=${listCacheStats.builds - b1}`);

    console.log('-- indexes');
    const idx = (await db.any(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
      AND indexname IN ('idx_incidents_opened_at','idx_incidents_resolved_at','idx_alarms_ts','idx_alarms_unacked_ts')`)).map((x) => x.indexname);
    check('the four list indexes exist', idx.length === 4, JSON.stringify(idx));
  } catch (err) {
    fails++;
    console.log('  [FAIL] threw:', err.stack || err.message);
  } finally {
    console.log(`\n${passes} passed, ${fails} failed`);
    server.close();
    await db.$pool.end();
    process.exit(fails ? 1 : 0);
  }
});
