// One step of one CIM upload, in a process of its own so that parsing a 30 MB file never blocks the server:
//   node src/infra/cimUploadProcess.js check <upload id>    compare the file with the live network
//   node src/infra/cimUploadProcess.js apply <upload id>    put the approved file into the live network (cimApply.js)
// Started by realtime/cimUploadJob.js, which also ends it when it takes too long. Exit code 0 = the upload has its new
// status; 1 = a server problem, the upload is unchanged and the job tries again. Details go to the log only.
const [step, id] = process.argv.slice(2);
if (!['check', 'apply'].includes(step) || !/^[0-9a-f-]{36}$/i.test(id || '')) { console.error('usage: node src/infra/cimUploadProcess.js check|apply <upload id>'); process.exit(2); }
// While checking, every session of this process is read-only in Postgres itself, whatever the code does. Set before db.js is
// loaded. Only the result is written, at the end, through a pool of its own.
if (step === 'check') process.env.PGOPTIONS = `${process.env.PGOPTIONS || ''} -c default_transaction_read_only=on`.trim();
// The job ends a step that takes too long; this is for a step whose server has gone away meanwhile.
const limitMs = Number(process.env[step === 'check' ? 'CIM_CHECK_TIMEOUT_MS' : 'CIM_APPLY_TIMEOUT_MS']) || (step === 'check' ? 300000 : 600000);
setTimeout(() => { console.error(`[cim-${step}] ${id}: still not finished, giving up`); process.exit(1); }, limitMs + 15000).unref();

const { db, pgp } = await import('./db.js');
const { ImportRefused, CimImportError, prepareCim, jsonBatches } = await import('./importCimNetwork.js');
const { compareCim, networkVersion, hasChanges, apiMessage } = await import('./cimCompare.js');
const { transition, STATUS_MESSAGES, blockedMessage } = await import('./cimUploadStore.js');
const { applyUpload, storedXml, modeOf, ACTOR } = await import('./cimApply.js');

const ended = (text) => { const s = text.trim().replace(/[.\s]+$/, ''); return `${s[0].toUpperCase()}${s.slice(1)}.`; };
// Messages quote the file: the log gets them cut, like the upload (transition in cimUploadStore.js).
const cut = (text, max = 1000) => (text.length > max ? `${text.slice(0, max)}...` : text);

/** What the check of this upload ends in: { to, message, changes?, set } . Throws on a server problem. */
async function compare(row) {
  const nothing = { summary: {}, warnings: [], blockers: [], network_version: null };
  const buf = storedXml(row);
  if (!buf) return { to: 'failed', message: 'The stored copy of the file is damaged. Please send the file again.', set: nothing };
  try {
    const { TransactionMode, isolationLevel } = pgp.txMode;
    return await db.tx({ mode: new TransactionMode({ tiLevel: isolationLevel.repeatableRead, readOnly: true }) }, async (t) => {
      const version = await networkVersion(t, row.region);
      const { model, part } = await prepareCim(buf, { region: row.region, mode: modeOf(row.kind), substation: row.substation, checkXml: true, cx: t });
      const c = await compareCim(t, { model, part, region: row.region, kind: row.kind, removals: row.removals, replacements: row.replacements });
      const to = hasChanges(c.summary) ? 'pending_approval' : 'no_changes';
      return {
        to, message: to === 'pending_approval' && c.blockers.length ? blockedMessage(c.blockers.length) : STATUS_MESSAGES[to], changes: c.changes,
        set: { summary: c.summary, warnings: c.warnings, blockers: c.blockers, network_version: version, scope: c.scope, scope_how: part?.how ? apiMessage(part.how) : null, revision: row.revision + 1 },
      };
    });
  } catch (e) {
    // advice to apply a migration is for us, not for the sender
    if ((e instanceof ImportRefused || e instanceof CimImportError) && !/db\/migrations|schema not found/.test(e.message)) return { to: 'refused', message: ended(apiMessage(e.message)), set: nothing };
    // class 22, data exception: a value of the file does not fit its column (a sequence number of 1.5, a NUL character)
    if (/^22/.test(e.code || '')) return { to: 'refused', message: ended(`the file holds a value that cannot be stored: ${e.message}`), set: nothing };
    throw e;
  }
}

async function check() {
  const row = await db.oneOrNone('SELECT * FROM network.cim_uploads WHERE id = $1', [id]);
  if (row?.status !== 'checking') { console.log(`[cim-check] ${id}: nothing to do (${row?.status ?? 'not found'})`); return; }
  const t0 = Date.now();
  const r = await compare(row);
  const writer = pgp({ ...db.$cn, max: 1, options: '-c default_transaction_read_only=off' });
  const written = await writer.tx('cim-check-result', async (t) => {
    // the attempt number tells this check from a later one of the same upload (the job moved to another server meanwhile)
    if (!(await t.oneOrNone(`SELECT 1 FROM network.cim_uploads WHERE id = $1 AND status = 'checking' AND attempts = $2 FOR UPDATE`, [id, row.attempts]))) return false;
    await t.none('DELETE FROM network.cim_upload_changes WHERE upload_id = $1', [id]);
    for (const batch of jsonBatches(r.changes || [], 1000)) {
      await t.none(`INSERT INTO network.cim_upload_changes (upload_id, item_type, mrid, change, replaced_by_mrid, cim_class, name, feeder, old_values, new_values, clears_values)
        SELECT $1, c.item_type, c.mrid, c.change, c.replaced_by_mrid, c.cim_class, c.name, c.feeder, c.old_values, c.new_values, c.clears_values
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS a(v, n), jsonb_to_record(a.v) AS c(item_type text, mrid text, change text, replaced_by_mrid text, cim_class text, name text, feeder text,
          old_values jsonb, new_values jsonb, clears_values boolean) ORDER BY a.n`, [id, batch]);
    }
    await transition(t, id, { from: ['checking'], to: r.to, message: r.message, by: ACTOR, set: { ...r.set, attempts: 0, checked_at: new Date() } });
    return true;
  });
  const s = r.set.summary;
  console.log(`[cim-check] ${id}: ${written ? r.to : 'dropped, the upload moved on'} in ${Date.now() - t0} ms, peak ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`
    + `${r.changes ? `; added ${s.added}, changed ${s.changed}, replaced ${s.replaced}, removed ${s.removed}, unchanged ${s.unchanged}` : `; ${cut(r.message)}`}`);
}

try {
  if (step === 'check') await check();
  else {
    const t0 = Date.now();
    const r = await applyUpload(id);
    console.log(`[cim-apply] ${id}: ${r.skipped ? `nothing to do (${r.status ?? 'not found'})` : r.status} in ${Date.now() - t0} ms, peak ${Math.round(process.resourceUsage().maxRSS / 1024)} MB${r.runId ? `, import run ${r.runId}` : ''}${r.message ? `; ${cut(r.message)}` : ''}`);
  }
  process.exit(0);
} catch (e) {
  console.error(`[cim-${step}] ${id}: ${cut(e.stack || e.message, 4000)}`);
  process.exit(1);
}
