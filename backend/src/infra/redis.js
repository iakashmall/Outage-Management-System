import { createClient } from 'redis';

// Real-time tag cache (SDP §3; ADMS §5.2.3). In production this is the RTDB
// that sits in front of Postgres: current UNS tag values, alarm states, and
// short-TTL read-through caches for hot REST endpoints. Phase 2's SCADA
// ingest service is the main producer once it exists; for now this module
// gives the rest of the app (and Phase 2, when it lands) a real client to
// plug into instead of the in-memory placeholder that was here before.
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:16379';
// For logs: the URL without its password (redis://:secret@host -> redis://:***@host), as index.js does for DATABASE_URL.
const REDIS_URL_SAFE = (() => { try { const u = new URL(REDIS_URL); if (u.password) u.password = '***'; return u.toString(); } catch { return '(unparseable REDIS_URL)'; } })();

// F4 (load-test findings, 3 Nov 2026): a Redis outage must cost
// milliseconds, not seconds. Every cache call is bounded by
// REDIS_COMMAND_TIMEOUT_MS (250 ms) in bounded() below -- node-redis 6.2.1's
// own commandOptions.timeout did not fire on a hung connection when tested,
// so the bound is applied here. Commands issued while disconnected fail at
// once instead of waiting in an offline queue, and connecting gives up after
// REDIS_CONNECT_TIMEOUT_MS (1 s). Once connected, the client keeps
// reconnecting in the background (back-off up to 2 s) instead of giving up
// for good after a restart of Redis.
const envMsInt = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : dflt; };
export const redisTimeouts = () => ({ commandMs: envMsInt('REDIS_COMMAND_TIMEOUT_MS', 250), connectMs: envMsInt('REDIS_CONNECT_TIMEOUT_MS', 1000) });
let everConnected = false;
export const redis = createClient({
  url: REDIS_URL,
  disableOfflineQueue: true,
  socket: {
    connectTimeout: redisTimeouts().connectMs,
    // Before the first connection: give up after a handful of attempts, so
    // connectRedis() always settles and boot never hangs on a missing Redis.
    // After it: keep trying, so the cache comes back when Redis does.
    reconnectStrategy: (retries) => (!everConnected && retries > 3 ? false : Math.min((retries + 1) * 100, 2000)),
  },
});
let loggedError = false;
redis.on('error', (err) => {
  if (!loggedError) { console.error('[redis] client error:', err.message); loggedError = true; }
});

let connected = false;
let connecting = null;

// Non-fatal by design: Redis is a cache/RTDB, not the system of record.
// If it's unreachable (e.g. a laptop that hasn't run `docker compose up redis`
// yet) the app should still boot and serve everything straight from Postgres —
// just without the cache speedup. Every helper below checks `connected` first.
export async function connectRedis() {
  if (connected) return redis;
  if (connecting) return connecting;
  connecting = redis.connect()
    .then(() => { connected = true; everConnected = true; console.log(`[redis] connected → ${REDIS_URL_SAFE}`); })
    .catch((err) => { console.warn(`[redis] unavailable (${err.message}) — continuing without cache`); })
    .finally(() => { connecting = null; });
  return connecting;
}

export function isRedisConnected() { return connected; }

// ---------- UNS tag cache ----------
// Key shape mirrors the CIM/UNS path convention used elsewhere in the docs,
// e.g. "DEHRA.SE01.T2.MW". Phase 2's SCADA ingest service will call setTag()
// on every Kafka scada.tags message; the HMI/WebSocket hub can read straight
// from here instead of round-tripping to TimescaleDB for the live value.
const tagKey = (path) => `tag:${path}`;

// Writes never throw: a rejected write (Redis full under maxmemory, connection
// lost) must not stop handleScadaEvent or a route from finishing its work.
// Each kind of write warns once per run of failures, so a full Redis doesn't
// flood the log, and resolves null.
const failing = new Set();
// No cache operation waits longer than REDIS_COMMAND_TIMEOUT_MS, whatever the
// client does; a late reply is simply dropped.
function bounded(op) {
  const ms = redisTimeouts().commandMs;
  let to;
  return Promise.race([op(), new Promise((_, reject) => { to = setTimeout(() => reject(new Error(`redis command timed out after ${ms} ms`)), ms); to.unref?.(); })])
    .finally(() => clearTimeout(to));
}
async function nonFatal(kind, write) {
  try {
    const result = await bounded(write);
    failing.delete(kind);
    return result;
  } catch (err) {
    if (!failing.has(kind)) console.warn(`[redis] ${kind} failed (${err.message}) — continuing without it`);
    failing.add(kind);
    return null;
  }
}

export async function setTag(path, value, quality = 'GOOD') {
  if (!connected) return null;
  const record = { value, quality, ts: new Date().toISOString() };
  return nonFatal('tag write', async () => {
    await redis.set(tagKey(path), JSON.stringify(record));
    await redis.publish('tags.updates', JSON.stringify({ path, ...record }));
    return record;
  });
}

export async function getTag(path) {
  if (!connected) return null;
  const raw = await nonFatal('tag read', () => redis.get(tagKey(path)));
  return raw ? JSON.parse(raw) : null;
}

export async function getTagsByPrefix(prefix = '') {
  if (!connected) return {};
  const keys = await nonFatal('tag read', () => redis.keys(`tag:${prefix}*`));
  if (!keys?.length) return {};
  const values = await nonFatal('tag read', () => redis.mGet(keys));
  if (!values) return {};
  const out = {};
  keys.forEach((k, i) => { if (values[i]) out[k.slice(4)] = JSON.parse(values[i]); });
  return out;
}

// ---------- generic read-through cache ----------
// Used for endpoints that are cheap to compute but hit on every dashboard
// refresh (e.g. /indicators). Short TTL — this is a speed layer, not a
// source of truth, so a stale value for a few seconds is an acceptable
// trade against hammering Postgres on every poll.
// A failed or slow read is a cache miss: the caller computes the value itself.
export async function cacheGet(key) {
  if (!connected) return null;
  const raw = await nonFatal('cache read', () => redis.get(`cache:${key}`));
  return raw ? JSON.parse(raw) : null;
}

export async function cacheSet(key, value, ttlSeconds = 15) {
  if (!connected) return;
  return nonFatal('cache write', async () => { await redis.set(`cache:${key}`, JSON.stringify(value), { EX: ttlSeconds }); });
}

export async function cacheDel(key) {
  if (!connected) return;
  return nonFatal('cache delete', async () => { await redis.del(`cache:${key}`); });
}

export async function disconnectRedis() {
  if (connected) { await redis.quit(); connected = false; }
}