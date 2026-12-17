// CIM files uploaded in Admin -> Network data (routes/networkCim.js). Plan: docs/CIM_IMPORT_SCREEN_PLAN.md (PR 1).
//
//   upload  -> cim_uploads row, status 'checking'
//   worker  -> dry run of the same importer as the command line (importCimNetwork.js): 'ready' with a preview, or
//              'refused' (an mRID of another substation, no Substation element ...), 'skipped' (this exact file is
//              already imported) or 'failed'
//   admin   -> import: status 'importing'
//   worker  -> the real import, one transaction: 'imported' (or 'refused' / 'failed'; nothing written)
//
// Only whole-substation files (mode 'replace'); survey parts (merge) stay on the command line. The work runs in a
// worker process, never in the API: parsing a 14 MB file takes seconds of CPU. One job at a time across every process
// (a session advisory lock); a job cut off by a crash is picked up again, and an import that had already committed is
// recognised by its sha256 and recorded, not repeated.
import { createHash } from 'node:crypto';
import { db } from './db.js';
import { repo } from './repo.js';
import { importCimBuffer, ImportRefused, CimImportError, SCOPED_REGIONS } from './importCimNetwork.js';

export const CIM_REGIONS = SCOPED_REGIONS;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const KEEP_VERSIONS = 5;          // imported files kept per substation
export const KEEP_UNIMPORTED_DAYS = 7;   // a file checked but never imported is dropped after this
const JOB_LOCK = [41032, 1];

export class CimUploadError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// Fields shown on the screen: everything but the file itself.
const COLS = `id, region, file_name, sha256, size_bytes, (data IS NOT NULL) AS file_kept, uploaded_by, uploaded_at, status,
  scope, preview, result, error, import_run_id, imported_by, imported_at, updated_at`;

export function checkUploadInput({ region, fileName, buf }) {
  if (!CIM_REGIONS.includes(region)) return `region must be one of ${CIM_REGIONS.join(', ')}`;
  const name = String(fileName || '').trim();
  if (!/^[\w .()-]{1,200}\.xml$/i.test(name)) return 'file name must end in .xml and use letters, digits, spaces, dots, dashes, underscores or brackets';
  if (!Buffer.isBuffer(buf) || !buf.length) return 'the file is empty';
  if (buf.length > MAX_UPLOAD_BYTES) return `the file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`;
  const head = buf.subarray(0, 4096).toString('utf8').replace(/^﻿/, '').trimStart();
  if (!head.startsWith('<')) return 'this is not an XML file';
  if (!/rdf:RDF|xmlns:cim=/i.test(head)) return 'this XML file is not a CIM RDF export (no rdf:RDF or cim namespace near the top)';
  return null;
}

export async function createUpload({ region, fileName, buf, by }) {
  const bad = checkUploadInput({ region, fileName, buf });
  if (bad) throw new CimUploadError(400, 'bad_input', bad);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const row = await db.one(`INSERT INTO cim_uploads (region, file_name, sha256, size_bytes, data, uploaded_by)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLS}`, [region, String(fileName).trim(), sha256, buf.length, buf, by]);
  await repo.audit(by, 'network.cim.upload', `${region}:${row.file_name}:${sha256.slice(0, 12)}`);
  return row;
}

export const getUpload = (id) => db.oneOrNone(`SELECT ${COLS} FROM cim_uploads WHERE id = $1`, [id]);
export const listUploads = (limit = 50) => db.any(`SELECT ${COLS} FROM cim_uploads ORDER BY uploaded_at DESC, id DESC LIMIT $1`, [limit]);

export async function requestImport(id, by) {
  const row = await db.oneOrNone(`UPDATE cim_uploads SET status = 'importing', imported_by = $2, error = NULL, updated_at = now()
    WHERE id = $1 AND status = 'ready' AND data IS NOT NULL RETURNING ${COLS}`, [id, by]);
  if (row) { await repo.audit(by, 'network.cim.import.requested', `${row.region}:${row.scope}:${row.file_name}`); return row; }
  const now = await getUpload(id);
  if (!now) throw new CimUploadError(404, 'not_found', 'no such upload');
  throw new CimUploadError(409, 'not_ready', `this upload is ${now.status}; only a checked file that is ready can be imported`);
}

// ---------- the worker side ----------

const refusal = (e) => e instanceof ImportRefused || e instanceof CimImportError;
// The importer's messages are written for the command line; say the same to an admin on the screen.
const forScreen = (msg) => (/no Substation element/.test(msg)
  ? 'This file has no Substation in it, so it is only part of a substation (a survey part). The screen imports whole substation files only: ask GIS for the complete file of the substation, or have an engineer import the part from the command line. Nothing was written.'
  : msg);
const set = (id, fields) => {
  const keys = Object.keys(fields);
  return db.none(`UPDATE cim_uploads SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
    [id, ...keys.map((k) => (fields[k] !== null && typeof fields[k] === 'object' && !(fields[k] instanceof Date) ? JSON.stringify(fields[k]) : fields[k]))]);
};

// What is live now for this substation (scope): its last import and its row counts, for "before" in the preview.
async function liveVersion(region, scope) {
  const run = await db.oneOrNone(`SELECT id, file_name, imported_at FROM network.import_runs
    WHERE region = $1 AND scope IS NOT DISTINCT FROM $2 ORDER BY imported_at DESC, id DESC LIMIT 1`, [region, scope]);
  const n = (tb) => db.one(`SELECT count(*)::int AS n FROM network.${tb} WHERE region = $1 AND import_scope IS NOT DISTINCT FROM $2 AND NOT is_superseded`, [region, scope]).then((r) => r.n);
  const counts = { substations: await n('substations'), feeders: await n('feeders'), equipment: await n('conducting_equipment'),
    terminals: await n('terminals'), nodes: await n('connectivity_nodes'), usagePoints: await n('usage_points') };
  return { run, counts, exists: counts.substations > 0 };
}

async function runCheck(u) {
  try {
    const r = await importCimBuffer(u.data, u.file_name, { region: u.region, mode: 'replace', dryRun: true });
    if (r.skipped) {
      return set(u.id, { status: 'skipped', scope: r.previous.scope, preview: { previous: r.previous },
        error: `this exact file is already imported (${new Date(r.previous.imported_at).toISOString().slice(0, 16).replace('T', ' ')} UTC, import ${r.previous.id})` });
    }
    const live = await liveVersion(u.region, r.scope);
    const preview = {
      kind: live.exists ? 'replace' : 'new', scope: r.scope, substations: r.substations, scopeHow: r.scopeHow,
      previous: live.run, before: live.counts, counts: r.counts, inserted: r.inserted, existing: r.existing, deleted: r.deleted,
      warnings: r.warnings || [], crs: r.crs, bbox: r.bbox,
    };
    return set(u.id, { status: 'ready', scope: r.scope, preview, error: null });
  } catch (e) {
    return set(u.id, { status: refusal(e) ? 'refused' : 'failed', error: forScreen(e.message) });
  }
}

async function runImport(u) {
  try {
    const r = await importCimBuffer(u.data, u.file_name, { region: u.region, mode: 'replace' });
    // skipped = committed already (a crash after the commit, before this row was updated): record that run.
    const runId = r.skipped ? r.previous.id : r.runId;
    const result = r.skipped ? { recovered: true, previous: r.previous } : {
      runId: r.runId, scope: r.scope, counts: r.counts, inserted: r.inserted, existing: r.existing, deleted: r.deleted,
      warnings: r.warnings || [], identity: r.identity ? { feeders: r.identity.feeders, substations: r.identity.substations } : null,
    };
    await set(u.id, { status: 'imported', import_run_id: runId, scope: r.scope ?? r.previous?.scope ?? u.scope, result, imported_at: new Date(), error: null });
    await repo.audit(u.imported_by || 'unknown', 'network.cim.import', `${u.region}:${r.scope ?? u.scope}:${u.file_name}:run ${runId}`);
    await pruneFiles(u.region, r.scope ?? u.scope);
  } catch (e) {
    await set(u.id, { status: refusal(e) ? 'refused' : 'failed', error: forScreen(e.message) });
    await repo.audit(u.imported_by || 'unknown', 'network.cim.import.failed', `${u.region}:${u.scope}:${u.file_name}`).catch(() => {});
  }
}

// Keep the file of the last KEEP_VERSIONS imports of a substation; drop files checked but never imported after a week.
export async function pruneFiles(region, scope) {
  await db.none(`UPDATE cim_uploads SET data = NULL WHERE id IN (
      SELECT id FROM cim_uploads WHERE region = $1 AND scope IS NOT DISTINCT FROM $2 AND status = 'imported' AND data IS NOT NULL
      ORDER BY imported_at DESC, id DESC OFFSET $3)`, [region, scope, KEEP_VERSIONS]);
  await db.none(`UPDATE cim_uploads SET data = NULL WHERE status IN ('ready', 'refused', 'skipped', 'failed') AND data IS NOT NULL
      AND uploaded_at < now() - make_interval(days => $1)`, [KEEP_UNIMPORTED_DAYS]);
}

/** Runs the next waiting job, if any and if no other process is running one. Returns its id, or null. */
export async function runNextCimJob() {
  return db.task('cim-job', async (t) => {
    const { ok } = await t.one('SELECT pg_try_advisory_lock($1, $2) AS ok', JOB_LOCK);
    if (!ok) return null;
    try {
      const u = await t.oneOrNone(`SELECT id, region, file_name, data, status, scope, imported_by FROM cim_uploads
        WHERE status IN ('checking', 'importing') ORDER BY id LIMIT 1`);
      if (!u) return null;
      if (!u.data) { await set(u.id, { status: 'failed', error: 'the file is no longer kept; upload it again' }); return u.id; }
      if (u.status === 'checking') await runCheck(u); else await runImport(u);
      return u.id;
    } finally {
      await t.one('SELECT pg_advisory_unlock($1, $2)', JOB_LOCK).catch(() => {});
    }
  });
}

/** Polls for jobs; started by every worker process (ROLE=worker or all). Returns stop(). */
export function startCimUploadWorker({ intervalMs = Number(process.env.CIM_JOB_POLL_MS) || 2000, log = console.log } = {}) {
  let stopped = false, timer = null;
  const loop = async () => {
    if (stopped) return;
    let ran = null;
    try { ran = await runNextCimJob(); } catch (e) { log(`[cim] job error: ${e.message}`); }
    if (ran) log(`[cim] upload ${ran} processed`);
    if (!stopped) timer = setTimeout(loop, ran ? 0 : intervalMs);
  };
  timer = setTimeout(loop, intervalMs);
  return () => { stopped = true; clearTimeout(timer); };
}
