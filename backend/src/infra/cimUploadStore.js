// Rows of network.cim_uploads: the one place that creates an upload or changes its status, so the history
// (network.cim_upload_history) and the audit log are always written in the same transaction as the change.
// Used by the signed API, the approval API and the check/apply job.
import { repo } from './repo.js';

export const REGIONS = ['haridwar', 'dehradun'];
export const FINAL_STATUSES = ['refused', 'failed', 'no_changes', 'rejected', 'applied'];
export const OPEN_STATUSES = ['waiting', 'checking', 'pending_approval', 'approved'];

// The standard texts. refused, failed, rejected and a repeated check carry their own.
export const STATUS_MESSAGES = {
  waiting: 'File received. Waiting to be checked.',
  checking: 'The file is being compared with the live network.',
  pending_approval: 'Checked. Waiting for approval.',
  no_changes: 'Checked. The live network already matches this file; there is nothing to apply.',
  approved: 'Approved. The changes are being applied.',
  applied: 'Applied to the live network.',
};
// A refusal can repeat names from the file, and the history keeps every text for good.
const MESSAGE_MAX = 1000;
export const cutMessage = (text) => (text?.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX - 3)}...` : text);
export const blockedMessage = (n) => `Checked, but it cannot be approved yet: ${n} item(s) are still in use.`;

const NEXT = {
  waiting: ['checking'],
  checking: ['pending_approval', 'no_changes', 'refused', 'failed', 'waiting'],
  pending_approval: ['approved', 'rejected', 'waiting'],
  approved: ['applied', 'waiting', 'pending_approval'],
};

// Extra columns a status change may set, with their cast.
const SETTABLE = {
  attempts: 'int', revision: 'int', network_version: 'text', scope: 'text', scope_how: 'text',
  summary: 'jsonb', warnings: 'jsonb', blockers: 'jsonb', checked_at: 'timestamptz',
  decided_by: 'text', decided_at: 'timestamptz', decision_note: 'text', applied_at: 'timestamptz', import_run_id: 'bigint',
};

// History, audit and the change itself must commit together, also when the caller passes a plain connection.
const inTx = (t, fn) => (t.ctx?.inTransaction ? fn(t) : t.tx('cim-upload', fn));

async function record(t, id, oldStatus, to, message, by) {
  await t.none(`INSERT INTO network.cim_upload_history (upload_id, old_status, new_status, status_message, changed_by)
    VALUES ($1, $2, $3, $4, $5)`, [id, oldStatus, to, message, by]);
  await repo.audit(by, `cim.upload.${to}`, id, t);
}

/**
 * Moves an upload to another status. Returns the new row, or null when the upload is not in one of `from` (somebody else
 * was faster, or it does not exist). `set` = extra columns (see SETTABLE); a change the status machine does not know throws.
 * The message is cut to 1,000 characters.
 */
export function transition(t, id, { from, to, message: text = STATUS_MESSAGES[to], by, set = {} }) {
  const message = cutMessage(text);
  const bad = from.filter((s) => !NEXT[s]?.includes(to));
  if (!from.length || bad.length) throw new Error(`cim upload: no such status change: ${bad.join(', ') || '(none)'} -> ${to}`);
  if (!message || !by) throw new Error('cim upload: a status change needs a message and an actor');
  const cols = Object.keys(set);
  const unknown = cols.filter((c) => !Object.hasOwn(SETTABLE, c));
  if (unknown.length) throw new Error(`cim upload: column(s) not settable: ${unknown.join(', ')}`);
  // JSON goes in as text: pg-promise would turn a JS array into a Postgres array.
  const values = cols.map((c) => (SETTABLE[c] === 'jsonb' && typeof set[c] !== 'string' ? JSON.stringify(set[c]) : set[c]));
  return inTx(t, async (cx) => {
    const old = await cx.oneOrNone('SELECT status FROM network.cim_uploads WHERE id = $1 AND status = ANY($2) FOR UPDATE', [id, from]);
    if (!old) return null;
    const row = await cx.one(`UPDATE network.cim_uploads SET status = $2, status_message = $3${cols.map((c, i) => `, ${c} = $${i + 4}::${SETTABLE[c]}`).join('')}
      WHERE id = $1 RETURNING *`, [id, to, message, ...values]);
    await record(cx, id, old.status, to, message, by);
    return row;
  });
}

export const LIMITS = { inProgress: 5, undecidedPerKey: 20, perMinute: 10, storedMb: 2048 };

/**
 * Stores a received file as 'waiting'. Returns { row }, or { refused: { status, error, id?, retryAfter? } } when a limit is
 * reached or the same file is already open. One lock for all uploads: two API servers cannot pass a limit together.
 */
export function createUpload(t, u, limits = LIMITS) {
  return inTx(t, async (cx) => {
    await cx.one('SELECT pg_advisory_xact_lock(41020, 2)');
    const replacements = JSON.stringify(u.replacements);
    const same = await cx.oneOrNone(`SELECT id FROM network.cim_uploads WHERE key_id = $1 AND status = ANY($2) AND sha256 = $3 AND region = $4 AND kind = $5
      AND substation IS NOT DISTINCT FROM $6 AND removals = $7::text[] AND replacements = $8::jsonb ORDER BY received_at LIMIT 1`,
    [u.key_id, OPEN_STATUSES, u.sha256, u.region, u.kind, u.substation, u.removals, replacements]);
    if (same) return { refused: { status: 409, id: same.id, error: 'the same file is already being handled; see the upload with this id' } };
    const n = await cx.one(`SELECT count(*) FILTER (WHERE status IN ('waiting', 'checking'))::int AS in_progress,
        count(*) FILTER (WHERE key_id = $1 AND status IN ('waiting', 'checking', 'pending_approval'))::int AS undecided
      FROM network.cim_uploads WHERE status IN ('waiting', 'checking', 'pending_approval')`, [u.key_id]);
    // The process counts requests per minute as well (routes/cimUpload.js); this is the limit across all API servers.
    const minute = await cx.one(`SELECT count(*)::int AS n, ceil(extract(epoch FROM min(received_at) + interval '1 minute' - clock_timestamp()))::int AS wait
      FROM network.cim_uploads WHERE key_id = $1 AND received_at > clock_timestamp() - interval '1 minute'`, [u.key_id]);
    if (minute.n >= limits.perMinute) return { refused: { status: 429, retryAfter: Math.max(1, minute.wait), error: `rate limit exceeded (${limits.perMinute} uploads a minute)` } };
    if (n.undecided >= limits.undecidedPerKey) return { refused: { status: 429, retryAfter: 3600, error: `${n.undecided} of your files are still waiting for a decision; send more after they are decided` } };
    if (n.in_progress >= limits.inProgress) return { refused: { status: 503, retryAfter: 60, error: 'other files are still being checked, try again in a minute' } };
    // Finished files stay for a while too (cleanUp in realtime/cimUploadJob.js), in the database the whole OMS lives in.
    const { stored } = await cx.one('SELECT COALESCE(sum(octet_length(xml_gz)), 0)::float8 AS stored FROM network.cim_uploads WHERE key_id = $1', [u.key_id]);
    if (stored + u.xml_gz.length > limits.storedMb * 1048576) return { refused: { status: 429, retryAfter: 86400, error: `the stored files of this key have reached the limit of ${limits.storedMb} MB; older ones are deleted after some days, or ask the OMS team` } };
    const row = await cx.one(`INSERT INTO network.cim_uploads
        (id, key_id, region, kind, file_name, substation, removals, replacements, sha256, bytes, xml_gz, status, status_message, received_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9, $10, $11, 'waiting', $12, clock_timestamp()) RETURNING *`,
    [u.id, u.key_id, u.region, u.kind, u.file_name, u.substation, u.removals, replacements, u.sha256, u.bytes, u.xml_gz, STATUS_MESSAGES.waiting]);
    await record(cx, u.id, null, 'waiting', STATUS_MESSAGES.waiting, u.key_id);
    return { row };
  });
}
