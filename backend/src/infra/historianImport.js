import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Feeder telemetry from the Action.NET historian (reports and feeder KPIs).
//
// Live SCADA (OPC UA) carries only trips and alarms. Currents and voltages for
// reports are read from Action.NET's own PostgreSQL historian and written to
// feeder_telemetry (source HISTORIAN), so every feeder KPI and report works
// on them unchanged.
//
// The historian layout (seen in the client's "ActionNet" database):
//   * Wide tables, one row per logging instant. A substation's points spill
//     over several tables (HRD03, HRD03_001, HRD03_002, ...), so the column
//     for a point is looked up, never assumed.
//   * Columns: "ID", "UTCTimestamp_Ticks" (.NET ticks, UTC), "LogType",
//     "NotSync", then per point "<tag>" (double) and "<tag>_Q" (quality).
//   * Point column = tag with dots as underscores after the bay, e.g.
//     UT/HRD/HRD_03/L11KV/AL/FD_ANA_IR.
//   * Quality 192 = Good, 64 = Uncertain, 0 = Bad. Only Good is imported.
//   * LogType 1 = the periodic sample (every 5 min). 0 and 2 are extra rows
//     written when logging starts or stops; they are skipped by default.
//
// Units: the OMS stores volts phase-to-neutral and amps. During commissioning
// the same feeder's voltage was logged as kV (6.3), V/10 (634) and V (6300) on
// one day, so a voltage is scaled per value by default ("auto": the factor of
// 1, 10 or 1000 that puts it inside a plausible 11 kV band), or by a fixed
// factor per feeder once site confirms the units.
//
// Config: backend/config/historian.json (see historian.example.json).

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG = resolve(HERE, '../../config/historian.json');

export const GOOD = 192;
const TICKS_AT_EPOCH = 621355968000000000n; // .NET ticks at 1970-01-01T00:00:00Z
const TICKS_PER_MS = 10000n;

// The OMS quantity -> the historian's point suffix.
export const POINTS = { v_r: 'V_R', v_y: 'V_Y', v_b: 'V_B', i_r: 'IR', i_y: 'IY', i_b: 'IB' };
const VOLTAGE = new Set(['v_r', 'v_y', 'v_b']);

// Plausible phase-to-neutral voltage for auto scaling, as a share of nominal.
// Wide enough for real over/under-voltage and sags down to 30 %; a deeper sag
// cannot be told apart from a different unit, so it is dropped, not guessed.
export const AUTO_BAND = [0.3, 1.7];
const AUTO_FACTORS = [1, 10, 1000];

export const ticksToMs = (ticks) => Number((BigInt(ticks) - TICKS_AT_EPOCH) / TICKS_PER_MS);
export const msToTicks = (ms) => String(BigInt(Math.round(ms)) * TICKS_PER_MS + TICKS_AT_EPOCH);

// Column name of a point: "<prefix>_ANA_<POINT>", e.g. UT/HRD/HRD_03/L11KV/AL/FD_ANA_IR.
export const pointColumn = (prefix, quantity) => `${prefix}_ANA_${POINTS[quantity]}`;

// The historian prefix of a feeder from its breaker status tag in the OPC UA
// tag list, e.g. "ns=2;s=UT/HRD/HRD_03/L11KV/AL/FD.CB.DISC.STATUS" -> "UT/HRD/HRD_03/L11KV/AL/FD".
export function prefixFromStatusTag(nodeIdOrTag) {
  const m = String(nodeIdOrTag || '').match(/(UT\/[^;]+?\/FD)\.CB\.DISC\.STATUS$/);
  return m ? m[1] : null;
}

// Scale one voltage to volts. scale = number (fixed factor) or 'auto'.
// Returns { v, factor } or { v: null } when it cannot be placed.
export function scaleVoltage(raw, scale, nominalV) {
  if (raw == null || !Number.isFinite(raw)) return { v: null };
  if (typeof scale === 'number') return { v: raw * scale, factor: scale };
  if (raw === 0) return { v: 0, factor: null }; // a dead phase reads 0 in any unit
  const lo = AUTO_BAND[0] * nominalV;
  const hi = AUTO_BAND[1] * nominalV;
  const fits = AUTO_FACTORS.filter((f) => Math.abs(raw) * f >= lo && Math.abs(raw) * f <= hi);
  return fits.length === 1 ? { v: raw * fits[0], factor: fits[0] } : { v: null };
}

// ---- config ----

function asScale(v, where) {
  if (v === undefined || v === null || v === '' || v === 'auto') return 'auto';
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${where}: scale must be "auto" or a positive number`);
  return n;
}

function parseCsvRows(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { cells.push(cur); cur = ''; } else cur += c;
    }
    cells.push(cur); rows.push(cells);
  }
  const [head, ...body] = rows;
  return (body || []).map((r) => Object.fromEntries((head || []).map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

// Validates historian.json. Feeders come from "feeders" and/or from the OPC UA
// tag list ("tagsCsv": the status rows of opcua-tags.csv), so the two never
// disagree on feeder names. Returns a normalised config or throws.
export function parseHistorianConfig(cfg, { baseDir = dirname(DEFAULT_CONFIG), readFile = (p) => readFileSync(p, 'utf8'), env = process.env } = {}) {
  if (!cfg || typeof cfg !== 'object') throw new Error('historian config must be an object');
  const urlEnv = cfg.urlEnv || 'HISTORIAN_DATABASE_URL';
  const url = env[urlEnv];
  if (!url) throw new Error(`historian: set ${urlEnv} (read-only connection to the Action.NET database)`);
  const nominalV = Number(cfg.nominalV ?? 6350.85);
  const pollMs = Math.max(60_000, Number(cfg.pollMinutes ?? 5) * 60_000);
  const firstLookbackMs = Math.max(0, Number(cfg.firstRunHours ?? 24) * 3_600_000);
  const overlapMs = Math.max(0, Number(cfg.overlapMinutes ?? 15) * 60_000);
  const logTypes = (cfg.logTypes ?? [1]).map(Number);
  if (!logTypes.length || logTypes.some((t) => !Number.isInteger(t))) throw new Error('historian: logTypes must be a list of integers');
  const defScale = { v: asScale(cfg.voltageScale, 'voltageScale'), i: asScale(cfg.currentScale ?? 1, 'currentScale') };

  const feeders = [];
  const add = (f, where) => {
    const feeder = String(f.feeder || '').trim();
    const prefix = String(f.prefix || '').trim();
    if (!feeder) throw new Error(`${where}: feeder name missing`);
    if (!/^UT\/.+\/FD$/.test(prefix)) throw new Error(`${where}: prefix must look like UT/HRD/HRD_03/L11KV/AL/FD`);
    if (feeders.some((x) => x.feeder === feeder)) throw new Error(`${where}: feeder "${feeder}" is listed twice`);
    if (feeders.some((x) => x.prefix === prefix)) throw new Error(`${where}: prefix ${prefix} is listed twice`);
    feeders.push({
      feeder, prefix, substation: f.substation ? String(f.substation) : null,
      vScale: f.voltageScale !== undefined ? asScale(f.voltageScale, where) : defScale.v,
      iScale: f.currentScale !== undefined ? asScale(f.currentScale, where) : defScale.i,
    });
  };
  if (cfg.tagsCsv) {
    const rows = parseCsvRows(readFile(join(baseDir, cfg.tagsCsv)));
    rows.forEach((r, i) => {
      if ((r.kind || 'status').toLowerCase() !== 'status') return;
      const prefix = prefixFromStatusTag(r.nodeId) || prefixFromStatusTag(r.tag);
      if (!prefix || !r.feeder) return; // not a feeder breaker (e.g. a transformer bay)
      const own = (cfg.feeders || []).find((f) => f.feeder === r.feeder);
      if (own) return; // an explicit entry below wins
      add({ feeder: r.feeder, substation: r.substation, prefix }, `${cfg.tagsCsv} row ${i + 2}`);
    });
  }
  (cfg.feeders || []).forEach((f, i) => add(f, `feeders[${i}]`));
  if (!feeders.length) throw new Error('historian: no feeders (give "feeders" or "tagsCsv")');
  if (Number.isNaN(nominalV) || nominalV <= 0) throw new Error('historian: nominalV must be positive');
  return { url, urlEnv, nominalV, pollMs, firstLookbackMs, overlapMs, logTypes, feeders, batchRows: Number(cfg.batchRows ?? 5000) };
}

export function loadHistorianConfig(path = process.env.HISTORIAN_CONFIG || DEFAULT_CONFIG, opts = {}) {
  return parseHistorianConfig(JSON.parse(readFileSync(path, 'utf8')), { baseDir: dirname(path), ...opts });
}

export const historianConfigured = (path = process.env.HISTORIAN_CONFIG || DEFAULT_CONFIG) => existsSync(path);

// ---- reading ----

// Where each wanted column lives: Map(column -> table). Missing columns are
// reported, not fatal: a feeder may simply not be logged yet.
export async function locateColumns(hdb, columns) {
  const rows = await hdb.any(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = ANY($1)`, [columns]);
  const at = new Map();
  for (const r of rows) if (!at.has(r.column_name)) at.set(r.column_name, r.table_name);
  return at;
}

// Builds the read plan: per table, the points (value + quality column) to read.
export function planReads(feeders, located) {
  const byTable = new Map();
  const missing = [];
  for (const f of feeders) {
    for (const q of Object.keys(POINTS)) {
      const col = pointColumn(f.prefix, q);
      const table = located.get(col);
      if (!table || !located.has(`${col}_Q`)) { missing.push(`${f.feeder}:${POINTS[q]}`); continue; }
      if (!byTable.has(table)) byTable.set(table, []);
      byTable.get(table).push({ feeder: f.feeder, quantity: q, col, qcol: `${col}_Q` });
    }
  }
  return { byTable, missing };
}

const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;

// Raw rows of one table after a tick, oldest first.
export async function readTable(hdb, table, points, { afterTicks, logTypes, limit }) {
  const cols = points.flatMap((p) => [ident(p.col), ident(p.qcol)]).join(', ');
  return hdb.any(
    `SELECT "UTCTimestamp_Ticks"::text AS ticks, ${cols} FROM ${ident(table)}
      WHERE "UTCTimestamp_Ticks" > $1::bigint AND "LogType" = ANY($2::int[])
      ORDER BY "UTCTimestamp_Ticks" LIMIT $3`, [afterTicks, logTypes, limit]);
}

// Turns raw rows (from any tables) into feeder_telemetry samples.
// Returns { samples, stats } - stats count what was dropped and why, and which
// voltage factors auto scaling picked, per feeder (for the import log).
export function toSamples(feeders, readsByTable, nominalV) {
  const fByName = new Map(feeders.map((f) => [f.feeder, f]));
  const acc = new Map(); // `${feeder}|${ms}` -> sample
  const stats = { notGood: 0, unscaled: 0, factors: {} };
  for (const { points, rows } of readsByTable) {
    for (const row of rows) {
      const ms = ticksToMs(row.ticks);
      for (const p of points) {
        const raw = row[p.col];
        const quality = Number(row[p.qcol]);
        if (raw == null) continue;
        if (quality !== GOOD) { stats.notGood++; continue; }
        const f = fByName.get(p.feeder);
        let v;
        if (VOLTAGE.has(p.quantity)) {
          const s = scaleVoltage(Number(raw), f.vScale, nominalV);
          if (s.v == null) { stats.unscaled++; continue; }
          if (s.factor != null && f.vScale === 'auto') {
            const k = `${f.feeder} x${s.factor}`;
            stats.factors[k] = (stats.factors[k] || 0) + 1;
          }
          v = s.v;
        } else {
          v = Number(raw) * (f.iScale === 'auto' ? 1 : f.iScale);
        }
        const key = `${p.feeder}|${ms}`;
        if (!acc.has(key)) acc.set(key, { feeder: p.feeder, ts: new Date(ms), v_r: null, v_y: null, v_b: null, i_r: null, i_y: null, i_b: null, quality: 'GOOD', source: 'HISTORIAN' });
        acc.get(key)[p.quantity] = v;
      }
    }
  }
  const samples = [...acc.values()].sort((a, b) => a.ts - b.ts || a.feeder.localeCompare(b.feeder));
  return { samples, stats };
}

// One import pass: reads everything after `sinceMs` and returns the samples.
// The caller stores them and continues from resumeMs. When a table hit the
// batch limit (truncated), resumeMs is the oldest last-row of those tables, so
// nothing is skipped; rows read twice are ignored on insert.
export async function readSince(hdb, cfg, sinceMs, { plan } = {}) {
  const p = plan || planReads(cfg.feeders, await locateColumns(hdb, cfg.feeders.flatMap((f) => Object.keys(POINTS).flatMap((q) => [pointColumn(f.prefix, q), `${pointColumn(f.prefix, q)}_Q`]))));
  const afterTicks = msToTicks(sinceMs);
  const reads = [];
  let newestMs = null;
  let truncatedAt = null;
  for (const [table, points] of p.byTable) {
    const rows = await readTable(hdb, table, points, { afterTicks, logTypes: cfg.logTypes, limit: cfg.batchRows });
    const lastMs = rows.length ? ticksToMs(rows[rows.length - 1].ticks) : null;
    if (lastMs != null) newestMs = Math.max(newestMs ?? lastMs, lastMs);
    if (rows.length >= cfg.batchRows) truncatedAt = Math.min(truncatedAt ?? lastMs, lastMs);
    reads.push({ table, points, rows });
  }
  const { samples, stats } = toSamples(cfg.feeders, reads, cfg.nominalV);
  const truncated = truncatedAt != null;
  return { samples, stats, plan: p, newestMs, truncated, resumeMs: truncated ? truncatedAt : (newestMs ?? sinceMs) };
}
