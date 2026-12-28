// The background job behind the CIM uploads: checks waiting files and applies approved ones, one at a time, each in a child
// process (infra/cimUploadProcess.js). index.js starts it with runExclusive('cim-uploads', startCimUploads), so it runs in one
// process only. All state is in network.cim_uploads: after a crash or a move to the other server the next run goes on from
// there. Settings: CIM_POLL_MS (3000), CIM_CHECK_TIMEOUT_MS (300000), CIM_APPLY_TIMEOUT_MS (600000), CIM_CHILD_HEAP_MB (768),
// CIM_KEEP_DAYS (90; files that were never decided on: 3).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { db } from '../infra/db.js';
import { transition } from '../infra/cimUploadStore.js';
import { ACTOR, refreshIdentity } from '../infra/cimApply.js';

const CHILD = fileURLToPath(new URL('../infra/cimUploadProcess.js', import.meta.url));
export const MAX_ATTEMPTS = 3;
const HOUR = 3600000;
const setting = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : dflt; };
export const CHECK_FAILED = 'The file could not be checked because of a server problem.';
export const CHECK_TOO_LONG = 'The file takes too long to check.';
export const APPLY_FAILED = `The changes could not be applied because of a server problem (tried ${MAX_ATTEMPTS} times). Nothing was changed.`;

/** The child's environment: its own heap limit (never the parent's NODE_OPTIONS value) and time limits that fit a whole file. */
export function childEnv(env, timeoutMs) {
  const options = (env.NODE_OPTIONS || '').split(/\s+/).filter((o) => o && !/^--(max[-_]old[-_]space[-_]size|inspect)/.test(o)).join(' ');
  const out = { ...env, PG_POOL_MAX: '2', PG_STATEMENT_TIMEOUT_MS: String(timeoutMs), PG_IDLE_TX_TIMEOUT_MS: '120000' };
  delete out.CIM_KEY_ENCRYPTION_KEY; // only the API checks signatures; the process that parses the files has no use for it
  if (options) out.NODE_OPTIONS = options; else delete out.NODE_OPTIONS;
  return out;
}

/** Runs one step in a child process; resolves { code, timedOut } when it has ended. onStart gets the child. */
export function runStep(step, id, { onStart = () => {} } = {}) {
  const timeoutMs = step === 'check' ? setting('CIM_CHECK_TIMEOUT_MS', 300000) : setting('CIM_APPLY_TIMEOUT_MS', 600000);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${setting('CIM_CHILD_HEAP_MB', 768)}`, CHILD, step, id], { env: childEnv(process.env, timeoutMs), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => process.stdout.write(d));
    child.stderr.on('data', (d) => process.stderr.write(d));
    let ended = false;
    const end = (code) => { if (ended) return; ended = true; clearTimeout(timer); resolve({ code, timedOut }); };
    child.on('error', (e) => { console.error(`[cim-uploads] could not start the ${step} process: ${e.message}`); end(1); });
    child.on('close', (code) => end(code));
    onStart(child);
  });
}

/** Puts back an upload whose check ended without a result: tried again, or failed after MAX_ATTEMPTS. */
async function giveBack(row) {
  const again = row.attempts < MAX_ATTEMPTS;
  await transition(db, row.id, { from: ['checking'], to: again ? 'waiting' : 'failed', by: ACTOR,
    message: again ? 'The check was interrupted; the file is waiting to be checked again.' : CHECK_FAILED, set: again ? {} : { checked_at: new Date() } });
}

async function checkOne(row, onStart) {
  const started = await transition(db, row.id, { from: ['waiting'], to: 'checking', by: ACTOR, set: { attempts: row.attempts + 1 } });
  if (!started) return;
  const r = await runStep('check', row.id, { onStart });
  const now = await db.one('SELECT id, status, attempts FROM network.cim_uploads WHERE id = $1', [row.id]);
  if (now.status !== 'checking' || now.attempts !== started.attempts) return;
  console.error(`[cim-uploads] check of ${row.id} ended without a result (exit ${r.code}${r.timedOut ? ', took too long' : ''}), attempt ${now.attempts} of ${MAX_ATTEMPTS}`);
  // The check waits for no lock, so a second try would take as long, and the files behind it would wait again.
  if (r.timedOut) await transition(db, row.id, { from: ['checking'], to: 'failed', by: ACTOR, message: CHECK_TOO_LONG, set: { checked_at: new Date() } });
  else await giveBack(now);
}

const applyFailed = (id) => transition(db, id, { from: ['approved'], to: 'pending_approval', by: ACTOR, message: APPLY_FAILED,
  set: { attempts: 0, decided_by: null, decided_at: null, decision_note: null } });

async function applyOne(row, onStart) {
  if (row.attempts >= MAX_ATTEMPTS) { await applyFailed(row.id); return; } // the server went down during the last attempt
  const started = await db.oneOrNone(`UPDATE network.cim_uploads SET attempts = attempts + 1 WHERE id = $1 AND status = 'approved' RETURNING attempts`, [row.id]);
  if (!started) return;
  const r = await runStep('apply', row.id, { onStart });
  if (r.code === 0) return;
  const now = await db.one('SELECT status, attempts FROM network.cim_uploads WHERE id = $1', [row.id]);
  if (now.status === 'applied') return; // it ended right after the commit; the names are rebuilt by round()
  console.error(`[cim-uploads] apply of ${row.id} failed (exit ${r.code}${r.timedOut ? ', took too long' : ''}), attempt ${now.attempts} of ${MAX_ATTEMPTS}`);
  if (now.status === 'approved' && now.attempts >= MAX_ATTEMPTS) await applyFailed(row.id);
}

/**
 * Hourly: expired nonces go; an old finished upload keeps its row and history, not the file and the list of changes. Old =
 * CIM_KEEP_DAYS for applied and rejected ones; 3 days for the others, which nobody needs for an undo and which can come in
 * by the hundred.
 */
export async function cleanUp() {
  await db.none('DELETE FROM network.cim_api_nonces WHERE expires_at < now()');
  const days = setting('CIM_KEEP_DAYS', 90);
  const emptied = await db.tx('cim-clean-up', async (t) => { // together: the list of changes is found by the file that is still there
    const old = await t.any(`UPDATE network.cim_uploads SET xml_gz = NULL WHERE xml_gz IS NOT NULL AND status IN ('applied', 'rejected', 'refused', 'failed', 'no_changes')
      AND GREATEST(received_at, checked_at, decided_at, applied_at) < now() - CASE WHEN status IN ('applied', 'rejected') THEN $1 ELSE $2 END * interval '1 day' RETURNING id`, [days, Math.min(days, 3)]);
    if (old.length) await t.none('DELETE FROM network.cim_upload_changes WHERE upload_id = ANY($1::uuid[])', [old.map((r) => r.id)]);
    return old.length;
  });
  if (emptied) console.log(`[cim-uploads] emptied ${emptied} old upload(s)`);
}

/** Starts the job; returns stop(): no new step begins, resolves when the running one has ended ({ kill: true }: is ended now). */
export function startCimUploads() {
  const pollMs = setting('CIM_POLL_MS', 3000);
  let stopped = false, timer = null, child = null, ready = false, cleanedAt = 0, lastError = '';
  // The feeder names are rebuilt after the commit of an apply. The server that did it may have died in between, so they are
  // due when this job starts and after every apply step, until it has worked once.
  let identityDue = true;
  const onStart = (c) => { child = c; };

  async function round() {
    if (!ready) {
      ready = (await db.one("SELECT to_regclass('network.cim_uploads') IS NOT NULL AS ok")).ok;
      if (!ready) return;
    }
    if (Date.now() - cleanedAt >= HOUR) { await cleanUp(); cleanedAt = Date.now(); }
    while (!stopped) {
      if (identityDue) identityDue = !(await refreshIdentity(1));
      // no step runs now, so an upload that says 'checking' was left behind by a process that died
      for (const row of await db.any("SELECT id, attempts FROM network.cim_uploads WHERE status = 'checking'")) await giveBack(row);
      const next = await db.oneOrNone(`SELECT id, status, attempts FROM network.cim_uploads WHERE status IN ('approved', 'waiting')
        ORDER BY (status = 'approved') DESC, CASE WHEN status = 'approved' THEN decided_at END, received_at, id LIMIT 1`);
      if (!next || stopped) return;
      if (next.status === 'approved') identityDue = true;
      await (next.status === 'approved' ? applyOne : checkOne)(next, onStart);
      child = null;
      // a step that failed and is due again waits for the next round: a server problem gets a moment to pass
      const after = await db.oneOrNone('SELECT status, attempts FROM network.cim_uploads WHERE id = $1', [next.id]);
      if (after?.status === next.status && after.attempts > 0) return;
    }
  }
  async function loop() {
    try { await round(); lastError = ''; }
    catch (e) {
      if (e.message !== lastError) console.error(`[cim-uploads] ${e.message}; trying again every ${pollMs} ms`);
      lastError = e.message;
    }
    if (!stopped) { timer = setTimeout(() => { running = loop(); }, pollMs); timer.unref?.(); }
  }
  let running = loop();
  return async ({ kill = false } = {}) => { stopped = true; clearTimeout(timer); if (kill) child?.kill('SIGKILL'); await running; };
}
