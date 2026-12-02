// Shared cache for the screen lists (GET /incidents, GET /alarms default views).
//
// Why: in a storm about 2,000 incidents are live and every open screen asks for
// the same list. Without this, each request ran the query, built a ~1.2 MB JSON
// string and (with compression) gzipped it again: per screen, per refresh. The
// storm-size breakpoint test (2 Dec 2026) slowed past 3 s at ~25 loads/s.
//
// Now each list is built once: one query, one JSON.stringify, one gzip, an
// ETag. Every request inside LIST_CACHE_MS (default 1000 ms) gets those same
// bytes; a client that already has them gets 304. Concurrent misses share one
// build (single flight). An incident, alarm, job or crew event marks the lists
// changed, and the next request rebuilds them: screens reload on exactly those
// events, so they must see the change. Requests that arrive during a rebuild
// wait for it instead of starting their own, so even in a storm (hundreds of
// events a second) there is at most one build in flight per list -- the number
// of builds is bounded by build time, never by the number of screens.
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { bus, TOPICS } from '../domain/bus.js';

const ttlMs = () => Math.max(0, Number(process.env.LIST_CACHE_MS ?? 1000));
let changedAt = 0; // last incident/alarm/job/crew event
const entries = new Map(); // key -> { at, body, gz, etag, headers } | { pending: Promise, startedAt }
export const listCacheStats = { hits: 0, builds: 0, notModified: 0, changes: 0 };

export function markListsChanged() { changedAt = Date.now(); listCacheStats.changes++; }
export function clearListCache() { entries.clear(); }

let subscribed = false;
function subscribeOnce() {
  if (subscribed) return;
  subscribed = true;
  for (const t of [TOPICS.INCIDENT_CREATED, TOPICS.INCIDENT_UPDATED, TOPICS.ALARM_RAISED, TOPICS.ALARM_ACKED,
    TOPICS.JOB_UPDATED, TOPICS.CREW_UPDATED]) {
    bus.subscribe(t, () => markListsChanged());
  }
}

async function build(key, produce) {
  const { data, headers = {} } = await produce();
  const body = Buffer.from(JSON.stringify(data));
  const entry = {
    at: Date.now(), body, gz: body.length >= 1024 ? gzipSync(body, { level: 6 }) : null,
    etag: `W/"${createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`, headers,
  };
  listCacheStats.builds++;
  return entry;
}

// produce(): Promise<{ data, headers? }>. Sends the response itself.
export async function sendCachedList(req, res, key, produce) {
  subscribeOnce();
  const ttl = ttlMs();
  let e = entries.get(key);
  if (e && !e.pending) {
    const age = Date.now() - e.at;
    if (age > ttl || changedAt >= e.at) { entries.delete(key); e = null; }
  }
  // A build that started before the latest change would hand back a list without it.
  if (e?.pending && changedAt >= e.startedAt) e = null;
  if (e?.pending) e = await e.pending;
  else if (e) listCacheStats.hits++;
  else {
    const startedAt = Date.now();
    const pending = build(key, produce);
    if (ttl > 0) entries.set(key, { pending, startedAt });
    try { e = await pending; } catch (err) { entries.delete(key); throw err; }
    if (ttl > 0 && entries.get(key)?.pending === pending) entries.set(key, e);
  }

  res.set(e.headers);
  res.set({ ETag: e.etag, 'Cache-Control': 'private, no-cache', Vary: 'Accept-Encoding' });
  if (req.get('If-None-Match') === e.etag) { listCacheStats.notModified++; return res.status(304).end(); }
  res.type('application/json');
  // Already compressed here; the compression middleware skips a response that
  // carries Content-Encoding.
  if (e.gz && /\bgzip\b/.test(req.get('Accept-Encoding') || '')) {
    res.set('Content-Encoding', 'gzip');
    return res.send(e.gz);
  }
  return res.send(e.body);
}
