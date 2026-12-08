// Imports the CIM survey files of a region: every .xml in backend/data/cim/<region>/ (git-ignored), and prints what each
// file did and the per-substation counts. Survey files arrive in parts until the sites are fully surveyed, so the
// default is mode merge: a file adds and updates rows of its substation and never deletes any. The routine is:
//   1. drop the new part file(s) into backend/data/cim/<region>/
//   2. DATABASE_URL=<db> npm run import:cim:haridwar        (or import:cim:dehradun)
// Files already imported (same content) are skipped, so the whole folder can be run again every time. A file with no
// Substation element is filed under the substation it connects to; when it connects to none (or to two) the import stops
// and says so, and --substation <mRID> settles it. Nothing is guessed.
//   [-- --dir <folder>] [-- --file a.xml,b.xml]  only these files     [-- --order a.xml,b.xml]  this order
//   [-- --dry-run]       check and count, write nothing                [-- --force]  import even an unchanged file again
//   [-- --substation <mRID>]  the substation a part belongs to         [-- --epsg <code>]
//   [-- --mode replace]  a complete re-export: the file is final for its substation (what it lacks is deleted)
// Removing equipment is a separate step: npm run network:remove (see src/infra/removeNetworkRows.js).
// Refuses to run without an explicit DATABASE_URL (there is no default).
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { db } from './db.js';
import { importCim, CimImportError, ImportRefused, MODES } from './importCimNetwork.js';
import { getTopology } from '../domain/ncaTopology.js';

export const DEFAULT_DIR = fileURLToPath(new URL('../../data/cim/haridwar/', import.meta.url));

/** Per live substation of a region: feeders, and equipment by class (rows owned by that substation's file). */
export async function substationCounts(region = 'haridwar') {
  const subs = await db.any(`SELECT cim_mrid, name, import_scope FROM network.substations WHERE region = $1 AND NOT is_superseded ORDER BY name, cim_mrid`, [region]);
  const out = [];
  for (const s of subs) {
    const one = (tb, extra = '') => db.one(`SELECT count(*)::int n FROM network.${tb} WHERE region = $1 AND import_scope IS NOT DISTINCT FROM $2 AND NOT is_superseded ${extra}`, [region, s.import_scope]).then((r) => r.n);
    const byClass = await db.any(`SELECT cim_class, count(*)::int n FROM network.conducting_equipment WHERE region = $1 AND import_scope IS NOT DISTINCT FROM $2 AND NOT is_superseded GROUP BY 1`, [region, s.import_scope]);
    const c = Object.fromEntries(byClass.map((r) => [r.cim_class, r.n]));
    const d = (await db.one("SELECT to_regclass('network.source_designations') IS NOT NULL AS ok")).ok
      ? await db.oneOrNone('SELECT busbar_mrid, origin, needs_confirmation FROM network.source_designations WHERE substation_mrid = $1', [s.cim_mrid]) : null;
    out.push({ substation: s.name, mrid: s.cim_mrid, feeders: await one('feeders'), transformers: c.PowerTransformer || 0, fuses: c.Fuse || 0, breakers: c.Breaker || 0,
      loadBreakSwitches: c.LoadBreakSwitch || 0, busbars: c.Busbar || 0, shuntCompensators: c.ShuntCompensator || 0, equipment: await one('conducting_equipment'),
      terminals: await one('terminals'), nodes: await one('connectivity_nodes'),
      source: d ? `${d.busbar_mrid ?? '(none)'} ${d.origin}${d.needs_confirmation ? ', needs confirmation' : ''}` : '(no designation)' });
  }
  return out;
}

/** The import checks of the latest run of each loaded substation, one row per substation. */
export async function substationChecks(region = 'haridwar') {
  const subs = await db.any(`SELECT cim_mrid, name, import_scope FROM network.substations WHERE region = $1 AND NOT is_superseded ORDER BY name, cim_mrid`, [region]);
  const out = [];
  for (const s of subs) {
    const run = await db.oneOrNone(`SELECT file_name, counts->'guards' AS g FROM network.import_runs WHERE region = $1 AND scope IS NOT DISTINCT FROM $2 ORDER BY imported_at DESC, id DESC LIMIT 1`, [region, s.import_scope]);
    const g = run?.g || {};
    const at = (k) => g[k]?.bySubstation?.[s.cim_mrid] ?? 0;
    out.push({ substation: s.name, file: run?.file_name ?? null, deadEndSwitches: at('switchesWithDeadEndNode'),
      deadEndByClass: JSON.stringify(Object.fromEntries((g.switchesWithDeadEndNode?.items || []).length ? Object.entries(g.switchesWithDeadEndNode.byClass || {}) : [])),
      energySourcesNotConnected: at('energySourcesNotConnected'), transformersWithoutFeeder: at('transformersWithoutFeeder'),
      ofThemLinkedToSubstation: (g.transformersWithoutFeeder?.items || []).filter((i) => i.substation === s.cim_mrid && i.substationDerived).length });
  }
  return out;
}

const fmtN = (o) => Object.values(o || {}).reduce((a, b) => a + (Number(b) || 0), 0);

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  const tag = '[import:cim]';
  try {
    if (!process.env.DATABASE_URL) throw new CimImportError('DATABASE_URL is not set. Set it explicitly to the target database; there is no default.');
    const region = opt('--region') || 'haridwar';
    if (!['haridwar', 'dehradun'].includes(region)) throw new CimImportError(`unknown region ${region} (haridwar or dehradun)`);
    const mode = args.includes('--replace') ? 'replace' : opt('--mode') || 'merge';
    if (!MODES.includes(mode)) throw new CimImportError(`--mode must be one of ${MODES.join(', ')}`);
    const dryRun = args.includes('--dry-run'); const force = args.includes('--force');
    const substation = opt('--substation');
    const dir = opt('--dir') || (region === 'dehradun' ? fileURLToPath(new URL('../../data/cim/dehradun/', import.meta.url)) : DEFAULT_DIR);
    let files;
    try { files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.xml')).sort(); } catch { throw new CimImportError(`folder not found: ${dir}`); }
    if (opt('--order')) files = opt('--order').split(',');
    if (opt('--file')) { const only = opt('--file').split(','); const absent = only.filter((f) => !files.includes(f)); if (absent.length) throw new CimImportError(`not in ${dir}: ${absent.join(', ')}`); files = only; }
    if (!files.length) throw new CimImportError(`no .xml file in ${dir}`);
    const epsg = opt('--epsg') ? Number(opt('--epsg')) : null;
    console.log(`${tag} region ${region}, mode ${mode}${dryRun ? ', DRY RUN (nothing is written)' : ''}, ${files.length} file(s) in ${dir}`);

    // A part may connect only to another part of the same batch: files refused for "cannot tell the substation" are
    // tried again after the others, until a pass makes no progress.
    const report = []; let pending = files; let refusedHard = 0;
    while (pending.length) {
      const retry = [];
      for (const f of pending) {
        const t0 = Date.now();
        try {
          const r = await importCim(join(dir, f), { epsgOverride: epsg, region, mode, substation, dryRun, force });
          if (r.skipped) { report.push({ file: f, result: 'skipped (already imported)', substation: r.previous.scope, how: `run ${r.previous.id}, ${new Date(r.previous.imported_at).toISOString().slice(0, 16)}` }); continue; }
          report.push({ file: f, result: dryRun ? 'preview' : 'imported', substation: r.scope, how: r.scopeHow, new: fmtN(r.inserted), updated: fmtN(r.existing), deleted: fmtN(r.deleted), warnings: r.warnings.length, ms: Date.now() - t0 });
          for (const w of r.warnings) console.log(`${tag}   ${f}: ${w}`);
        } catch (e) {
          if (e.code === 'no_scope' && pending.length > 1) { retry.push({ f, e }); continue; }
          if (!(e instanceof ImportRefused || e instanceof CimImportError)) throw e;
          refusedHard++;
          report.push({ file: f, result: 'REFUSED', how: e.message });
        }
      }
      if (retry.length === pending.length) { // no progress: report them
        for (const { f, e } of retry) { refusedHard++; report.push({ file: f, result: 'REFUSED', how: e.message }); }
        break;
      }
      pending = retry.map((x) => x.f);
    }
    console.table(report);
    for (const r of report.filter((x) => x.result === 'REFUSED')) console.error(`${tag} ${r.file}: ${r.how}`);
    if (!dryRun) {
      console.table(await substationCounts(region));
      console.log(`${tag} import checks (reported, not refused):`);
      console.table(await substationChecks(region));
      const topo = await getTopology(db, region);
      const pendingSw = topo.ambiguous.length + topo.ties.length;
      console.log(`${tag} NCA: ${topo.sources.length} source busbar(s), ${topo.rewired.length + topo.decided.length} switches placed, ${pendingSw} need an operator decision`
        + `${topo.stale.length ? ` (${topo.stale.length} earlier decision(s) no longer match the data)` : ''}, ${topo.islands.islands.length} part(s) not connected to a source.`
        + `${pendingSw ? ' Settle them on the Maps tab: Network tracing > Switches needing a decision.' : ''}`);
    }
    await db.$pool.end();
    process.exit(refusedHard ? 2 : 0);
  } catch (e) {
    console.error(`${tag} ${e.message}`);
    process.exit(e instanceof CimImportError || e instanceof ImportRefused ? 2 : 1);
  }
}
