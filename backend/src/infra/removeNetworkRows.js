// Removes live network equipment by mRID: the separate, explicit step for something a survey part got wrong, since
// importing a part (mode merge) only ever adds and updates. Removes the equipment, its terminals, and the connectivity
// nodes that are left with nothing on them. Refuses when an incident or a protection asset still points at it.
// Records an import run ('removal: ...'), so the map and every NCA trace pick the change up at once.
//   DATABASE_URL=<db> npm run network:remove -- --region haridwar --mrid 123,456 --reason "duplicate of 789"          (preview)
//   DATABASE_URL=<db> npm run network:remove -- --region haridwar --mrid 123,456 --reason "duplicate of 789" --apply  (write)
// Refuses to run without an explicit DATABASE_URL (there is no default).
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { db } from './db.js';
import { CimImportError, ImportRefused, SCOPED_REGIONS, requireExplicitDatabase } from './importCimNetwork.js';

class Preview extends Error { constructor(result) { super('preview'); this.result = result; } }

export async function removeNetworkRows({ region, mrids, reason, apply = false }) {
  if (!SCOPED_REGIONS.includes(region)) throw new CimImportError(`unknown region ${region} (${SCOPED_REGIONS.join(' or ')})`);
  const list = [...new Set((mrids || []).map((m) => String(m).trim()).filter(Boolean))].sort();
  if (!list.length) throw new CimImportError('give one or more mRIDs with --mrid a,b,c');
  const why = String(reason || '').trim();
  if (!why) throw new CimImportError('give a reason with --reason "..." (it is kept with the removal)');
  return db.tx(async (t) => {
    const rows = await t.any(`SELECT id, cim_mrid, cim_class, name, import_scope FROM network.conducting_equipment
      WHERE region = $1 AND NOT is_superseded AND cim_mrid = ANY($2) ORDER BY cim_mrid`, [region, list]);
    const missing = list.filter((m) => !rows.some((r) => r.cim_mrid === m));
    if (missing.length) throw new ImportRefused(`not live equipment of ${region}: ${missing.join(', ')}. Nothing was removed`);
    const ids = rows.map((r) => r.id);
    const refs = await t.any(`
      SELECT 'incident ' || i.id AS dependent, e.cim_mrid AS equipment FROM incidents i JOIN network.conducting_equipment e ON e.id = i.tripped_equipment_id
        WHERE to_regclass('public.incidents') IS NOT NULL AND e.id = ANY($1::bigint[])
      UNION ALL
      SELECT 'protection_asset ' || p.cim_mrid, e.cim_mrid FROM network.protection_assets p JOIN network.conducting_equipment e ON e.id = p.equipment_id WHERE e.id = ANY($1::bigint[])
      UNION ALL
      SELECT 'protection_asset ' || p.cim_mrid, e.cim_mrid FROM network.protection_assets p JOIN network.terminals x ON x.id = p.terminal_id
        JOIN network.conducting_equipment e ON e.id = x.equipment_id WHERE e.id = ANY($1::bigint[])
      ORDER BY 1 LIMIT 20`, [ids]).catch((e) => { if (e.code === '42P01') return []; throw e; });
    if (refs.length) throw new ImportRefused(`still referenced: ${refs.map((r) => `${r.dependent} -> ${r.equipment}`).join('; ')}. Nothing was removed`);
    const nodes = (await t.any('SELECT DISTINCT connectivity_node_id AS id FROM network.terminals WHERE equipment_id = ANY($1::bigint[]) AND connectivity_node_id IS NOT NULL', [ids])).map((r) => r.id);
    const terminals = (await t.result('DELETE FROM network.terminals WHERE equipment_id = ANY($1::bigint[])', [ids])).rowCount;
    const equipment = (await t.result('DELETE FROM network.conducting_equipment WHERE id = ANY($1::bigint[])', [ids])).rowCount;
    const orphanNodes = nodes.length ? (await t.result(`DELETE FROM network.connectivity_nodes n WHERE n.id = ANY($1::bigint[])
      AND NOT EXISTS (SELECT 1 FROM network.terminals x WHERE x.connectivity_node_id = n.id)`, [nodes])).rowCount : 0;
    const scopes = [...new Set(rows.map((r) => r.import_scope).filter(Boolean))];
    const removed = { equipment, terminals, connectivityNodes: orphanNodes };
    const counts = { mode: 'remove', removed, mrids: list, reason: why, items: rows.map((r) => ({ mrid: r.cim_mrid, cls: r.cim_class, name: r.name, scope: r.import_scope })) };
    const run = await t.one(`INSERT INTO network.import_runs (region, file_name, sha256, counts, scope) VALUES ($1, $2, $3, $4, $5) RETURNING id, imported_at`,
      [region, `removal: ${list.length} item(s)`, createHash('sha256').update(`remove:${region}:${list.join(',')}:${Date.now()}`).digest('hex'), counts, scopes.length === 1 ? scopes[0] : null]);
    const out = { region, removed, items: counts.items, runId: run.id, applied: apply };
    if (!apply) throw new Preview({ ...out, runId: null });
    return out;
  }).catch((e) => { if (e instanceof Preview) return e.result; throw e; });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  try {
    const target = requireExplicitDatabase();
    const r = await removeNetworkRows({ region: opt('--region'), mrids: String(opt('--mrid') || '').split(','), reason: opt('--reason'), apply: args.includes('--apply') });
    console.log(`[network:remove] target ${target}`);
    console.table(r.items);
    console.log(r.applied
      ? `[network:remove] removed ${r.removed.equipment} equipment, ${r.removed.terminals} terminals, ${r.removed.connectivityNodes} empty nodes (run ${r.runId})`
      : `[network:remove] PREVIEW ONLY: would remove ${r.removed.equipment} equipment, ${r.removed.terminals} terminals, ${r.removed.connectivityNodes} empty nodes. Add --apply to do it.`);
    await db.$pool.end();
    process.exit(0);
  } catch (e) {
    console.error(`[network:remove] ${e.message}`);
    process.exit(e instanceof CimImportError || e instanceof ImportRefused ? 2 : 1);
  }
}
