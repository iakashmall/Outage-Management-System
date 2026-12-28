// Puts an approved CIM upload into the live network, in ONE transaction: either everything is in place and the upload says
// 'applied', or nothing has changed. The upload's status changes in that same transaction, so a crash at any moment can
// neither leave half a file behind nor apply it twice. Runs in the child process of the job (cimUploadProcess.js).
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { db } from './db.js';
import { ImportRefused, lockNetwork, prepareCim, writeModel, refreshIdentityAfterImport } from './importCimNetwork.js';
import { removeNetworkRows } from './removeNetworkRows.js';
import { compareCim, networkVersion, sameSummary, canonical, apiMessage } from './cimCompare.js';
import { transition } from './cimUploadStore.js';
import { designateDefaultSources } from '../domain/networkSource.js';

export const ACTOR = 'cim-worker'; // who the history and the audit log name for what the job does by itself
export const modeOf = (kind) => (kind === 'full' ? 'replace' : 'merge');
// The approval was for a comparison that no longer holds: it is void, the decision fields say so.
const UNDECIDED = { attempts: 0, decided_by: null, decided_at: null, decision_note: null };

/** The XML of an upload as it was received, or null when the stored copy is missing or not what was sent. */
export function storedXml(row) {
  if (!row.xml_gz) return null;
  try {
    const buf = gunzipSync(row.xml_gz, { maxOutputLength: Math.max(1, row.bytes) });
    return createHash('sha256').update(buf).digest('hex') === row.sha256 ? buf : null;
  } catch { return null; }
}

class Refusal extends Error { constructor(message, blockers) { super(message); this.blockers = blockers; } }

/** Rebuilds the feeder and substation names SCADA events and complaints are matched by. The import stands even if this fails. */
export async function refreshIdentity(tries = 3) {
  for (let i = 1; ; i++) {
    try {
      if ((await db.one("SELECT to_regclass('public.feeder_identity') IS NOT NULL AS ok")).ok) {
        const { feederAliases, substationAliases, dropped } = await refreshIdentityAfterImport();
        console.log(`[cim-apply] names rebuilt: ${feederAliases} feeder and ${substationAliases} substation names; ${dropped.feeders.length} and ${dropped.substations.length} dropped, they stand for more than one`);
      }
      return true;
    } catch (e) {
      console.error(`[cim-apply] the feeder names could not be rebuilt (try ${i} of ${tries}): ${e.message}`);
      if (i >= tries) return false;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

/**
 * Applies one approved upload. Returns { status, ... }: 'applied', 'waiting' (the live network changed: it is compared
 * again), 'pending_approval' (refused, see its status_message), or the status it already had when it is not 'approved'.
 * Throws on a server problem; the upload is then still 'approved' and nothing has changed.
 */
export async function applyUpload(uploadId) {
  let out;
  try {
    out = await db.tx('cim-apply', async (t) => {
      await lockNetwork(t);
      const row = await t.oneOrNone('SELECT * FROM network.cim_uploads WHERE id = $1 FOR UPDATE', [uploadId]);
      if (row?.status !== 'approved') return { status: row?.status ?? null, skipped: true };
      const again = async (message) => { await transition(t, uploadId, { from: ['approved'], to: 'waiting', message, by: ACTOR, set: UNDECIDED }); return { status: 'waiting', message }; };

      const buf = storedXml(row);
      if (!buf) return again('The stored copy of the file is damaged; it is being checked again.');
      if (await networkVersion(t, row.region) !== row.network_version) return again('The live network changed after the comparison; the file is being compared again.');
      const mode = modeOf(row.kind);
      const { model, part } = await prepareCim(buf, { region: row.region, mode, substation: row.substation, checkXml: true, cx: t });
      const plan = await compareCim(t, { model, part, region: row.region, kind: row.kind, removals: row.removals, replacements: row.replacements });
      if (plan.blockers.length) throw new Refusal(`${plan.blockers.length} item(s) are still in use`, plan.blockers);
      if (!sameSummary(plan.summary, row.summary)) return again('The comparison gives another result than the approved one; the file is being compared again.');

      const run = await writeModel(model, { fileName: row.file_name || `upload ${row.id}`, sha256: row.sha256, region: row.region, mode, scope: plan.scope, cx: t });
      const leaving = [...row.removals, ...Object.keys(row.replacements)];
      let removed = null;
      if (leaving.length) {
        ({ removed } = await removeNetworkRows({ region: row.region, mrids: leaving, reason: `CIM upload ${row.id}, approved by ${row.decided_by}`, apply: true, cx: t }));
        // writeModel chose the source busbars before these rows went: a removed busbar must not stay the source
        await designateDefaultSources(t, row.region, { scope: plan.scope });
      }
      const did = { inserted: run.inserted, deleted: run.deleted, removed };
      if (canonical(did) !== canonical(plan.expect)) throw new Error(`the rows written are not the ones compared: expected ${canonical(plan.expect)}, got ${canonical(did)}`);
      const done = await transition(t, uploadId, { from: ['approved'], to: 'applied', by: ACTOR, set: { import_run_id: run.runId, applied_at: new Date() } });
      if (!done) throw new Error('the upload is no longer approved');
      return { status: 'applied', runId: run.runId, summary: plan.summary };
    });
  } catch (e) {
    if (!(e instanceof ImportRefused || e instanceof Refusal)) throw e;
    const message = `The changes could not be applied: ${apiMessage(e.message).replace(/\.? Nothing was changed\.?$/, '')}. Nothing was changed.`;
    const row = await transition(db, uploadId, { from: ['approved'], to: 'pending_approval', message, by: ACTOR, set: { ...UNDECIDED, ...(e.blockers ? { blockers: e.blockers } : {}) } });
    return { status: row?.status ?? null, message };
  }
  if (out.status === 'applied' && !out.skipped) await refreshIdentity();
  return out;
}
