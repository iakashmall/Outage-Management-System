// Review and approval of the GIS team's CIM files by an OMS user (docs/CIM_UPLOAD_API.md, "Approval").
// Mounted at /api/cim-approvals behind requireAuth. Approving only marks the upload: the job
// (realtime/cimUploadJob.js) applies it, and compares once more before it does.
import { Router } from 'express';
import { promisify } from 'node:util';
import { gunzip as gunzipCb } from 'node:zlib';
import { db } from '../infra/db.js';
import { FINAL_STATUSES, OPEN_STATUSES, transition } from '../infra/cimUploadStore.js';
import { requireRole } from './auth.js';
import { UUID } from './cimUpload.js';

const gunzip = promisify(gunzipCb);
export const APPROVE_ROLES = ['system_admin', 'dms_operator'];
const ITEM_TYPES = ['equipment', 'feeder', 'substation', 'usage_point', 'connectivity_node', 'terminal']; // also the display order
const CHANGES = ['added', 'changed', 'replaced', 'removed'];

// Every column except the file itself.
const COLUMNS = ['id', 'key_id', 'region', 'kind', 'file_name', 'substation', 'removals', 'replacements', 'sha256', 'bytes', 'status', 'status_message',
  'attempts', 'revision', 'network_version', 'scope', 'scope_how', 'summary', 'warnings', 'blockers', 'received_at', 'checked_at', 'decided_by',
  'decided_at', 'decision_note', 'applied_at', 'import_run_id'];
const select = (columns) => `SELECT ${columns.map((c) => `u.${c}`).join(', ')}, k.name AS key_name FROM network.cim_uploads u JOIN network.cim_api_keys k USING (key_id)`;
const SELECT = select(COLUMNS);
// The list is read every 10 s by every open screen, up to 200 files at a time: without the parts that can be long.
const SELECT_LIST = select(COLUMNS.filter((c) => !['blockers', 'removals', 'replacements'].includes(c)));

class BadRequest extends Error {}
const oneOf = (q, name, allowed, fallback) => {
  if (q[name] === undefined || q[name] === '') return fallback;
  if (!allowed.includes(q[name])) throw new BadRequest(`${name} must be one of ${allowed.join(', ')}`);
  return q[name];
};
const whole = (q, name, fallback, min, max) => {
  if (q[name] === undefined || q[name] === '') return fallback;
  if (!/^\d{1,9}$/.test(q[name]) || Number(q[name]) < min || Number(q[name]) > max) throw new BadRequest(`${name} must be a whole number from ${min} to ${max}`);
  return Number(q[name]);
};
const revisionOf = (body) => {
  if (!Number.isInteger(body?.revision)) throw new BadRequest('revision is required: the revision of the comparison you looked at');
  return body.revision;
};

// networkVersion(cx, region): infra/cimCompare.js. Given by the caller, so the tests can change "the network" at will.
export function createCimApprovalRoutes({ networkVersion, database = db }) {
  const router = Router();
  router.use(requireRole(...APPROVE_ROLES));
  router.param('id', (req, res, next, id) => (UUID.test(id) ? next() : res.status(404).json({ error: 'upload not found' })));
  const notFound = (res) => res.status(404).json({ error: 'upload not found' });

  // current: the live network is still the one the file was compared with.
  async function withCurrent(cx, rows) {
    const live = {};
    for (const r of rows) if (r.network_version !== null) live[r.region] ??= await networkVersion(cx, r.region);
    return rows.map((r) => ({ ...r, current: r.network_version !== null && String(live[r.region]) === r.network_version }));
  }
  const load = async (cx, id) => (await withCurrent(cx, await cx.any(`${SELECT} WHERE u.id = $1`, [id])))[0] ?? null;

  router.get('/', async (req, res) => {
    const status = oneOf(req.query, 'status', ['open', 'done', 'all'], 'open');
    const limit = whole(req.query, 'limit', 50, 1, 200), offset = whole(req.query, 'offset', 0, 0, 1_000_000);
    const wanted = { open: OPEN_STATUSES, done: FINAL_STATUSES, all: [...OPEN_STATUSES, ...FINAL_STATUSES] }[status];
    res.json(await database.task(async (t) => {
      const uploads = await withCurrent(t, await t.any(`${SELECT_LIST} WHERE u.status = ANY($1) ORDER BY u.received_at DESC, u.id LIMIT $2 OFFSET $3`, [wanted, limit, offset]));
      const n = await t.one(`SELECT count(*) FILTER (WHERE status = ANY($1))::int AS total, count(*) FILTER (WHERE status = 'pending_approval')::int AS pending FROM network.cim_uploads`, [wanted]);
      return { uploads, ...n };
    }));
  });

  router.get('/:id', async (req, res) => {
    const out = await database.task(async (t) => {
      const upload = await load(t, req.params.id);
      return upload && { upload, history: await t.any('SELECT id, old_status, new_status, status_message, changed_by, changed_at FROM network.cim_upload_history WHERE upload_id = $1 ORDER BY id', [req.params.id]) };
    });
    return out ? res.json(out) : notFound(res);
  });

  router.get('/:id/changes', async (req, res) => {
    const change = oneOf(req.query, 'change', CHANGES, null), itemType = oneOf(req.query, 'item_type', ITEM_TYPES, null);
    const clears = oneOf(req.query, 'clears', ['1', '0'], '0') === '1';
    const limit = whole(req.query, 'limit', 100, 1, 500), offset = whole(req.query, 'offset', 0, 0, 100_000_000);
    const q = req.query.q ?? '';
    if (typeof q !== 'string' || q.length > 200) throw new BadRequest('q must be a text of at most 200 characters');
    // strpos, not LIKE: % and _ in the search text are ordinary characters (mRIDs are full of _).
    const where = `upload_id = $1 AND ($2::text IS NULL OR change = $2) AND ($3::text IS NULL OR item_type = $3) AND (NOT $4::boolean OR clears_values)
      AND ($5 = '' OR strpos(lower(concat_ws(E'\\n', mrid, replaced_by_mrid, name, feeder, cim_class)), lower($5)) > 0)`;
    const args = [req.params.id, change, itemType, clears, q.trim()];
    const out = await database.task(async (t) => {
      if (!(await t.oneOrNone('SELECT 1 FROM network.cim_uploads WHERE id = $1', [req.params.id]))) return null;
      const { total } = await t.one(`SELECT count(*)::int AS total FROM network.cim_upload_changes WHERE ${where}`, args);
      const changes = await t.any(`SELECT id, item_type, mrid, change, replaced_by_mrid, cim_class, name, feeder, old_values, new_values, clears_values
        FROM network.cim_upload_changes WHERE ${where} ORDER BY array_position($6::text[], item_type), id LIMIT $7 OFFSET $8`, [...args, ITEM_TYPES, limit, offset]);
      return { total, changes };
    });
    return out ? res.json(out) : notFound(res);
  });

  router.get('/:id/file', async (req, res) => {
    const row = await database.oneOrNone('SELECT id, file_name, xml_gz FROM network.cim_uploads WHERE id = $1', [req.params.id]);
    if (!row) return notFound(res);
    if (!row.xml_gz) return res.status(404).json({ error: 'the file is no longer kept; only its history is' });
    const name = row.file_name || row.id;
    res.attachment(/\.xml$/i.test(name) ? name : `${name}.xml`); // file_name holds only [\w. ()-], checked at upload
    res.type('application/xml').set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).send(await gunzip(row.xml_gz));
  });

  // A decision: the row is locked, so of two approvers one gets 200 and the other sees the new status and gets 409.
  const decide = async (req, res, fn) => {
    const out = await database.tx('cim-decision', async (t) => {
      const u = await t.oneOrNone(`SELECT ${COLUMNS.join(', ')} FROM network.cim_uploads WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!u) return { status: 404, error: 'upload not found' };
      if (u.status !== 'pending_approval') return { status: 409, error: `this upload is not waiting for approval (it is ${u.status}${u.decided_by ? `, decided by ${u.decided_by}` : ''})` };
      return (await fn(t, u)) ?? { row: await load(t, u.id) };
    });
    return out.row ? res.json(out.row) : res.status(out.status).json({ error: out.error });
  };
  const otherRevision = (u, revision) => (u.revision === revision ? null : { status: 409, error: `the file was compared again since you opened it (revision ${u.revision}, you saw ${revision}); look at the new comparison` });
  const cleared = { attempts: 0, decided_by: null, decided_at: null, decision_note: null };

  router.post('/:id/approve', async (req, res) => {
    const revision = revisionOf(req.body);
    const { confirm, note } = req.body;
    if (confirm !== undefined && typeof confirm !== 'boolean') throw new BadRequest('confirm must be true or false');
    if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 1000)) throw new BadRequest('note must be a text of at most 1000 characters');
    const by = req.user.username;
    await decide(req, res, async (t, u) => {
      const other = otherRevision(u, revision);
      if (other) return other;
      if (u.network_version === null || String(await networkVersion(t, u.region)) !== u.network_version) {
        await transition(t, u.id, { from: ['pending_approval'], to: 'waiting', message: 'The live network changed after the comparison; the file is being compared again.', by, set: cleared });
        return { status: 409, error: 'the live network changed after the comparison; the file is being compared again, look at the new result' };
      }
      if (u.blockers.length) return { status: 409, error: `it cannot be approved yet: ${u.blockers.length} item(s) are still in use` };
      const n = ['removed', 'replaced', 'clears_values'].map((k) => Number(u.summary[k]) || 0);
      if (n.some((x) => x > 0) && confirm !== true) return { status: 400, error: `this file removes ${n[0]} item(s), replaces ${n[1]} and empties values of ${n[2]}: send confirm: true to approve it` };
      await transition(t, u.id, { from: ['pending_approval'], to: 'approved', by, set: { attempts: 0, decided_by: by, decided_at: new Date(), decision_note: note?.trim() || null } });
      return null;
    });
  });

  router.post('/:id/reject', async (req, res) => {
    const revision = revisionOf(req.body);
    const message = typeof req.body.status_message === 'string' ? req.body.status_message.trim() : '';
    if (message.length < 3 || message.length > 1000) throw new BadRequest('status_message is required: 3 to 1000 characters; the GIS team reads it');
    const by = req.user.username;
    await decide(req, res, async (t, u) => {
      const other = otherRevision(u, revision);
      if (other) return other;
      await transition(t, u.id, { from: ['pending_approval'], to: 'rejected', message, by, set: { decided_by: by, decided_at: new Date() } });
      return null;
    });
  });

  router.post('/:id/recheck', (req, res) => decide(req, res, async (t, u) => {
    await transition(t, u.id, { from: ['pending_approval'], to: 'waiting', message: 'Waiting to be compared again with the live network.', by: req.user.username, set: cleared });
    return null;
  }));

  router.use((req, res) => res.status(404).json({ error: 'not found' }));
  router.use((err, req, res, next) => (err instanceof BadRequest ? res.status(400).json({ error: err.message }) : next(err)));
  return router;
}
