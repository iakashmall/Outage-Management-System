// Test stack for the k6 breakpoint test (loadtest-breakpoint.js) and storm-screens.mjs:
// a fresh scratch database (oms_scratch_bp), a fake IdP (as run.mjs), and the backend
// as ROLE=api (port 4100) + ROLE=worker (port 4101). Writes an 8-hour token to
// <outDir>/token.txt and keeps running until stopped (Ctrl+C).
//
//   LOADTEST_PG_URL_BASE=postgres://oms:<scratch pw>@127.0.0.1:25434 LOADTEST_PG_CONTAINER=<scratch pg container> //   LOADTEST_REDIS_CONTAINER=<scratch redis container> LOADTEST_REDIS_URL=redis://127.0.0.1:26381 //   node scripts/loadtest/bp-stack.mjs <backendDir without .env> <outDir>
//
// Same rules as run.mjs: containers and the database must have "scratch" in their names.
// Load storm-size data afterwards with scripts/loadtest/storm-data.sql.
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const [backendDir, outDir] = process.argv.slice(2);
const lib = await import(pathToFileURL(path.join(backendDir, 'scripts/loadtest/lib.mjs')).href);
const { startFakeIdp, psql, psqlScript, docker, assertScratch, startBackend, waitHealthy, waitPortFree } = lib;

const PG_URL_BASE = process.env.LOADTEST_PG_URL_BASE, PG = process.env.LOADTEST_PG_CONTAINER;
const REDIS = process.env.LOADTEST_REDIS_CONTAINER, REDIS_URL = process.env.LOADTEST_REDIS_URL;
const dbname = 'oms_scratch_bp';
assertScratch(dbname);
fs.mkdirSync(outDir, { recursive: true });

const idp = await startFakeIdp();
psql(PG, 'oms', 'postgres', `DROP DATABASE IF EXISTS ${dbname}`);
psql(PG, 'oms', 'postgres', `CREATE DATABASE ${dbname}`);
psqlScript(PG, 'oms', dbname, ['postgis', 'timescaledb', 'uuid-ossp', 'pg_trgm', 'pgcrypto']
  .map((e) => `CREATE EXTENSION IF NOT EXISTS "${e}";`).join('\n'));
docker('exec', REDIS, 'redis-cli', 'FLUSHALL');

const env = { ...process.env };
for (const k of Object.keys(env)) if (/^LOADTEST_/.test(k)) delete env[k];
Object.assign(env, {
  DATABASE_URL: `${PG_URL_BASE}/${dbname}`, REDIS_URL, KEYCLOAK_JWKS_URI: idp.jwksUri,
  SIMULATOR: 'off', EVENT_BUS_DRIVER: 'memory', ENCRYPTION_KEY: 'loadtest-only-key', NODE_ENV: 'production',
});
const logFile = path.join(outDir, 'backend.log');
fs.writeFileSync(logFile, '');
await waitPortFree('http://127.0.0.1:4100');
const api = startBackend({ backendDir, env: { ...env, PORT: '4100', ROLE: 'api' }, logFile, label: 'api' });
await waitHealthy('http://127.0.0.1:4100', 240000, '/api/health', api);
const worker = startBackend({ backendDir, env: { ...env, PORT: '4101', ROLE: 'worker' }, logFile, label: 'worker' });
await waitHealthy('http://127.0.0.1:4101', 240000, '/api/health', worker);
// Same as the harness: the phone-encryption migrations a deployment applies.
for (const f of ['encrypt_phone_at_rest.sql', 'safe_decrypt_phone.sql']) {
  psqlScript(PG, 'oms', dbname, fs.readFileSync(path.join(backendDir, '../db/migrations', f), 'utf8').replace(/:key\b/g, "'" + env.ENCRYPTION_KEY + "'"));
}
fs.writeFileSync(path.join(outDir, 'token.txt'), idp.mint('bp-operator', ['oms_operator', 'system_admin'], 8));
fs.writeFileSync(path.join(outDir, 'pids.json'), JSON.stringify({ api: api.pid, worker: worker.pid }));
console.log(`READY api pid ${api.pid}, worker pid ${worker.pid}`);
const stop = () => { for (const c of [api, worker]) try { lib.killHard(c); } catch {} idp.close(); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
