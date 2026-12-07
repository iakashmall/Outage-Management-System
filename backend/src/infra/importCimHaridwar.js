// Imports every .xml in backend/data/cim/haridwar/ (git-ignored) into the Haridwar region, one file per substation, and
// prints per-substation counts. Each file replaces only its own substation; the others and the superseded survey rows stay.
//   DATABASE_URL=<db> npm run import:cim:haridwar [-- --dir <folder>] [-- --order a.xml,b.xml] [-- --epsg <code>]
// Refuses to run without an explicit DATABASE_URL (there is no default).
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { db } from './db.js';
import { importCim, CimImportError, ImportRefused } from './importCimNetwork.js';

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

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  try {
    if (!process.env.DATABASE_URL) throw new CimImportError('DATABASE_URL is not set. Set it explicitly to the target database; there is no default.');
    const region = opt('--region') || 'haridwar';
    if (!['haridwar', 'dehradun'].includes(region)) throw new CimImportError(`unknown region ${region} (haridwar or dehradun)`);
    const dir = opt('--dir') || (region === 'dehradun' ? fileURLToPath(new URL('../../data/cim/dehradun/', import.meta.url)) : DEFAULT_DIR);
    let files;
    try { files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.xml')).sort(); } catch { throw new CimImportError(`folder not found: ${dir}`); }
    if (opt('--order')) files = opt('--order').split(',');
    if (!files.length) throw new CimImportError(`no .xml file in ${dir}`);
    const epsg = opt('--epsg') ? Number(opt('--epsg')) : null;
    for (const f of files) {
      const t0 = Date.now();
      const r = await importCim(join(dir, f), { epsgOverride: epsg, region });
      console.log(`[import:cim:haridwar] ${f}: run ${r.runId}, ${r.counts.feeders} feeders, ${r.counts.equipment} equipment, ${Date.now() - t0} ms, warnings ${r.warnings.length}`);
    }
    console.table(await substationCounts(region));
    console.log('[import:cim:haridwar] import checks (reported, not refused):');
    console.table(await substationChecks(region));
    await db.$pool.end();
    process.exit(0);
  } catch (e) {
    console.error(`[import:cim:haridwar] ${e.message}`);
    process.exit(e instanceof CimImportError || e instanceof ImportRefused ? 2 : 1);
  }
}
