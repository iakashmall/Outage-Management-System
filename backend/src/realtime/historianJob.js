import pgPromise from 'pg-promise';
import { repo } from '../infra/repo.js';
import { db } from '../infra/db.js';
import { loadHistorianConfig, readSince } from '../infra/historianImport.js';
import { clearKpiCache } from './feederKpi.js';

// Imports feeder currents/voltages from the Action.NET historian every
// pollMinutes into feeder_telemetry (see infra/historianImport.js).
// Runs as ONE exclusive job across the app servers (runExclusive), so two
// servers never import the same rows; inserts are idempotent anyway.

const pgp = pgPromise({ capSQL: true });
let timer = null;
let hdb = null;
let state = { lastRunAt: null, lastOkAt: null, lastError: null, imported: 0, cursorMs: null, missing: [], lastStats: null };

export const historianStatus = () => ({ ...state, running: !!timer });

async function startCursor(cfg) {
  const r = await db.oneOrNone(`SELECT max(ts) AS ts FROM feeder_telemetry WHERE source = 'HISTORIAN'`);
  const last = r?.ts ? new Date(r.ts).getTime() : null;
  return last != null ? last - cfg.overlapMs : Date.now() - cfg.firstLookbackMs;
}

export async function runHistorianPass(cfg, { log = console.log } = {}) {
  state.lastRunAt = new Date().toISOString();
  if (state.cursorMs == null) state.cursorMs = await startCursor(cfg);
  let plan;
  let total = 0;
  // Keep reading while a table hits the batch limit (catching up after downtime).
  for (let round = 0; round < 50; round++) {
    const r = await readSince(hdb, cfg, state.cursorMs, { plan });
    plan = r.plan;
    state.missing = r.plan.missing;
    state.lastStats = r.stats;
    total += r.samples.length ? await repo.insertFeederTelemetry(r.samples) : 0;
    state.cursorMs = r.resumeMs;
    if (!r.truncated) break;
  }
  state.imported += total;
  state.lastOkAt = new Date().toISOString();
  state.lastError = null;
  if (total) {
    clearKpiCache();
    log(`[historian] imported ${total} samples up to ${new Date(state.cursorMs).toISOString()}`);
  }
  return total;
}

export async function startHistorianImport({ configPath, log = console.log } = {}) {
  const cfg = loadHistorianConfig(configPath);
  hdb = pgp({ connectionString: cfg.url, max: 2, application_name: 'oms-historian-import' });
  await repo.ensureFeederRatings(cfg.feeders.map((f) => ({ feeder: f.feeder, substation: f.substation })));
  log(`[historian] ${cfg.feeders.length} feeders from the Action.NET historian, every ${cfg.pollMs / 60000} min`);
  const tick = () => runHistorianPass(cfg, { log }).catch((e) => {
    state.lastError = e.message;
    console.error('[historian] import failed:', e.message);
  });
  await tick();
  if (state.missing.length) log(`[historian] not in the historian (skipped): ${state.missing.slice(0, 20).join(', ')}${state.missing.length > 20 ? ` +${state.missing.length - 20} more` : ''}`);
  timer = setInterval(tick, cfg.pollMs);
  timer.unref?.();
}

export async function stopHistorianImport() {
  if (timer) clearInterval(timer);
  timer = null;
  if (hdb) await hdb.$pool.end().catch(() => {});
  hdb = null;
  state = { lastRunAt: null, lastOkAt: null, lastError: null, imported: 0, cursorMs: null, missing: [], lastStats: null };
}
