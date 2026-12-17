// Loads the Action.NET tag list into the equipment master (schema "master", db/migrations/master_equipment.sql).
// The tag name carries the hierarchy: Tag.UT/<region>/<substation>/<voltage>/<bay>/<device>.ANA.<measurement>
//
//   DATABASE_URL=<db> npm run import:scada-master -- <tags.csv> [--dry-run]
//
// The CSV needs the headings TagName and TableName (an export of Action.NET's TagsDictionary). One transaction; the same
// file twice changes nothing. Items missing from the file are reported, never retired: a list may be partial.
// Official names that people entered are never overwritten.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export class MasterImportError extends Error {}

const TYPES = [                                   // device name -> type; the first match wins
  [/^RTU$/, 'rtu'], [/^T\d+$/, 'transformer'], [/^LN\d+$/, 'line_33kv'], [/^BC\d+$/, 'bus_coupler'],
  [/^C\d+$/, 'capacitor'], [/^FD$/, 'feeder'], [/^FPI_\w+$/, 'fault_indicator'], [/^F_\w+\.VCB\d+$/, 'field_breaker'],
];
const KV = { L33KV: 33, L11KV: 11 };

// One tag -> { region, substation, key, type, voltageKv, parentKey, side, measurement, placeholder }; null if not understood.
export function parseTag(tag) {
  const m = /^Tag\.UT\/(\w+)\/(\w+)\/(.+)\.ANA\.(\w+)$/.exec(tag);
  if (!m) return null;
  const [, region, substation, rest, measurement] = m;
  const parts = rest.split('/');
  let device = parts.pop(), side = null;
  const t = /^(T\d+)\.(HIGH|LOW|OLTC)$/.exec(device);
  if (t) [, device, side] = t;
  const type = TYPES.find(([re]) => re.test(device))?.[1];
  const [volt, bay] = parts;
  if (!type || parts.length > 2 || (volt && !KV[volt])) return null;
  if (['feeder', 'field_breaker', 'fault_indicator'].includes(type) !== !!bay) return null;
  return {
    region, substation, type, side, measurement, voltageKv: KV[volt] ?? null,
    key: [substation, volt, bay, device].filter(Boolean).join('/'),
    parentKey: type === 'field_breaker' ? [substation, volt, bay, 'FD'].join('/') : substation,
    placeholder: type === 'feeder' && /^TBD\d*$/.test(bay),
  };
}

export function readTagCsv(text) {
  const cells = (line) => [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map((m) => m[1].replace(/^"|"$/g, '').replace(/""/g, '"').trim());
  const [head, ...lines] = text.replace(/^\ufeff/, '').split(/\r?\n/).filter((l) => l.trim());
  const h = cells(head || '').map((c) => c.toLowerCase());
  const tag = h.indexOf('tagname'), table = h.indexOf('tablename');
  if (tag < 0 || table < 0) throw new MasterImportError('the CSV needs the headings TagName and TableName');
  return lines.map(cells).map((c) => ({ tag: c[tag], table: c[table] || null }));
}

// Throws before any write when the list cannot be trusted (a breaker without its feeder, a tag listed twice).
export function buildMaster(rows) {
  const items = new Map(), points = new Map(), system = [], unknown = [];
  const add = (key, v) => { if (!items.has(key)) items.set(key, { key, ...v }); };
  for (const { tag, table } of rows) {
    if (tag.startsWith('Tag.SysServerTags/')) { system.push(tag); continue; }
    const p = parseTag(tag);
    if (!p) { unknown.push(tag); continue; }
    if (points.has(tag)) throw new MasterImportError(`tag listed twice: ${tag}`);
    add(p.region, { type: 'region', parentKey: null, voltageKv: null });
    add(p.substation, { type: 'substation', parentKey: p.region, voltageKv: null });
    if (items.get(p.substation).parentKey !== p.region) throw new MasterImportError(`substation ${p.substation} is in two regions`);
    add(p.key, { type: p.type, parentKey: p.parentKey, voltageKv: p.voltageKv, placeholder: p.placeholder });
    points.set(tag, { tag, key: p.key, measurement: p.measurement, side: p.side, table });
  }
  if (!items.size) throw new MasterImportError('no equipment tags found in the file');
  for (const i of items.values()) if (i.parentKey && !items.has(i.parentKey)) throw new MasterImportError(`${i.key}: its feeder ${i.parentKey} is not in the file`);
  return { items, points: [...points.values()], system, unknown };
}

const BY = 'import:action.net';
export async function importScadaMaster(db, rows, { dryRun = false } = {}) {
  const { items, points, system, unknown } = buildMaster(rows);
  const result = { items: items.size, tags: points.length, newItems: 0, newTags: 0, removedItemsSkipped: [], missingItems: [], missingTags: 0, systemTagsSkipped: system.length, unknownTags: unknown };
  const undo = new Error('dry run');
  try {
    await db.tx('scada-master', async (t) => {
      await t.any('SELECT pg_advisory_xact_lock(41030, 1)');           // one import at a time
      const ids = new Map((await t.any("SELECT external_key, asset_id FROM master.asset_name WHERE source = 'SCADA'")).map((r) => [r.external_key, r.asset_id]));
      // an item someone removed (record_status 0) stays removed, and so does anything new under it
      const removed = new Set((await t.any(`SELECT n.external_key FROM master.asset_name n JOIN master.asset a ON a.id = n.asset_id
        WHERE n.source = 'SCADA' AND (n.record_status = 0 OR a.record_status = 0)`)).map((r) => r.external_key));
      result.missingItems = [...ids.keys()].filter((k) => !items.has(k)).sort();
      const order = { region: 0, substation: 1, field_breaker: 3 };   // parents first; everything else is level 2
      for (const i of [...items.values()].sort((a, b) => (order[a.type] ?? 2) - (order[b.type] ?? 2))) {
        if (removed.has(i.key) || removed.has(i.parentKey)) { removed.add(i.key); continue; }
        if (ids.has(i.key)) continue;
        const { id } = await t.one(`INSERT INTO master.asset (parent_id, type, voltage_kv, status, updated_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [i.parentKey ? ids.get(i.parentKey) : null, i.type, i.voltageKv, i.placeholder ? 'placeholder' : 'active', BY]);
        await t.none(`INSERT INTO master.asset_name (asset_id, source, external_key, confirmed_by) VALUES ($1, 'SCADA', $2, $3)`, [id, i.key, BY]);
        ids.set(i.key, id);
        result.newItems++;
      }
      result.removedItemsSkipped = [...removed].filter((k) => items.has(k)).sort();
      const live = points.filter((p) => !removed.has(p.key));
      await t.none("UPDATE master.asset_name SET last_seen_at = now() WHERE source = 'SCADA' AND external_key = ANY($1)", [[...items.keys()]]);
      const before = (await t.one('SELECT count(*)::int AS n FROM master.scada_point')).n;
      await t.none(`INSERT INTO master.scada_point (tag_name, asset_id, measurement, side, scada_table)
        SELECT * FROM unnest($1::text[], $2::bigint[], $3::text[], $4::text[], $5::text[])
        ON CONFLICT (tag_name) DO UPDATE SET scada_table = EXCLUDED.scada_table, last_seen_at = now()`,
      [live.map((p) => p.tag), live.map((p) => ids.get(p.key)), live.map((p) => p.measurement), live.map((p) => p.side), live.map((p) => p.table)]);
      const after = (await t.one('SELECT count(*)::int AS n FROM master.scada_point')).n;
      result.newTags = after - before;
      const tags = new Set(points.map((p) => p.tag));
      result.missingTags = (await t.any('SELECT tag_name FROM master.scada_point')).filter((r) => !tags.has(r.tag_name)).length;
      if (dryRun) throw undo;
    });
  } catch (e) { if (e !== undo) throw e; }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), file = args.find((a) => !a.startsWith('--')), dryRun = args.includes('--dry-run');
  try {
    if (!process.env.DATABASE_URL) throw new MasterImportError('DATABASE_URL is not set; there is no default');
    if (!file) throw new MasterImportError('usage: npm run import:scada-master -- <tags.csv> [--dry-run]');
    const rows = readTagCsv(readFileSync(file, 'utf8'));
    const { db } = await import('./db.js');
    const r = await importScadaMaster(db, rows, { dryRun });
    console.log(`[scada-master]${dryRun ? ' DRY RUN, nothing saved' : ''}`);
    console.log(JSON.stringify({ ...r, removedItemsSkipped: r.removedItemsSkipped.length, missingItems: { count: r.missingItems.length, first: r.missingItems.slice(0, 20) }, unknownTags: { count: r.unknownTags.length, first: r.unknownTags.slice(0, 20) } }, null, 2));
    process.exit(0);
  } catch (e) { console.error(`[scada-master] ${e.message}`); process.exit(e instanceof MasterImportError ? 2 : 1); }
}
