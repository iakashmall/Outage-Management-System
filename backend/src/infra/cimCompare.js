// What applying a CIM file would change in the live network, worked out without writing anything.
//
// compareCim() predicts exactly what writeModel (importCimNetwork.js) and, for a delta, removeNetworkRows would do with the
// same model: the same ownership checks (shared functions), the same record definitions and geometry conversion (in
// Postgres), then the difference between the rows as they are and the rows as they would be. Everything is compared by mRID,
// never by row id, because rows the file adds have no id yet. selftest-cim-engine.js proves the prediction against the
// tables before and after a real apply; a change to writeModel or removeNetworkRows needs the same change here.
import { ImportRefused, CimImportError, SCOPED_REGIONS, RECORD, GEOG, jsonBatches, scopeOf, assertSchema, assertScopedRegion, modelOwnership, equipmentReferences } from './importCimNetwork.js';
import { loadNetwork, deriveTopology, makeSwitchState, isDistributionTx, SWITCHES } from '../domain/ncaTopology.js';
import { pickSource } from '../domain/networkSource.js';
import { norm } from './networkIdentity.js';

export const ITEM_TYPE = { conducting_equipment: 'equipment', feeders: 'feeder', substations: 'substation', usage_points: 'usage_point', connectivity_nodes: 'connectivity_node', terminals: 'terminal' };
const TABLES = Object.keys(ITEM_TYPE); // the order the approver reads them in
const LABEL = { conducting_equipment: 'equipment', feeders: 'feeder', substations: 'substation', usage_points: 'usage point', connectivity_nodes: 'connectivity node', terminals: 'terminal' };
// Coordinates closer than this (degrees, about 0.1 mm) are the same point: the last digits of a converted coordinate may
// differ between two builds of the maths library, and that is not a moved item.
const SAME_POINT = 1e-9;
const BLOCKERS_MAX = 500;
// Beyond these (the real files have 5 items on a node and one or two substations) the supply is not traced: it would take minutes.
const JOINED_MAX = 1000;
const POINTS_MAX = 5000;
const PAIRS_MAX = 200000; // substations x busbars
const inBatches = async (rows, query) => { const out = []; for (const batch of jsonBatches(rows)) out.push(...await query(batch)); return out; };

// ---------- the rows as readable fields, the same names for a live row (x) and a row of the file (r) ----------
const LINK = {
  feeder: 'LEFT JOIN network.feeders f ON f.id = x.feeder_id', substation: 'LEFT JOIN network.substations s ON s.id = x.substation_id',
  terminal: 'LEFT JOIN network.conducting_equipment e ON e.id = x.equipment_id LEFT JOIN network.connectivity_nodes n ON n.id = x.connectivity_node_id LEFT JOIN network.feeders f ON f.id = e.feeder_id',
};
const VIEW = {
  substations: { record: RECORD.substations, joins: '', fields: { name: ['x.name', 'r.name'], code: ['x.code', 'r.code'] }, point: true, attrs: true },
  feeders: { record: RECORD.feeders, joins: LINK.substation, fields: { name: ['x.name', 'r.name'], code: ['x.code', 'r.code'], substation: ['s.cim_mrid', 'r.substation'] }, attrs: true },
  connectivity_nodes: { record: RECORD.connectivity_nodes, joins: LINK.feeder, fields: { feeder: ['f.cim_mrid', 'r.feeder'] }, point: true },
  conducting_equipment: {
    record: RECORD.conducting_equipment, joins: `${LINK.feeder} ${LINK.substation}`, point: true, path: true, attrs: true,
    fields: {
      name: ['x.name', 'r.name'], cim_class: ['x.cim_class', 'r.cls'], asset_class: ['x.asset_class', 'r."assetClass"'], feeder: ['f.cim_mrid', 'r.feeder'], substation: ['s.cim_mrid', 'r.substation'],
      rated_voltage_v: ['x.rated_voltage_v', 'r."ratedVoltageV"'], rated_s: ['x.rated_s', 'r."ratedS"'], secondary_voltage_v: ['x.secondary_voltage_v', 'r."secondaryVoltageV"'],
      length_m: ['x.length_m', 'r."lengthM"'], underground: ['x.underground', 'r.underground'], normal_open: ['x.normal_open', 'r."normalOpen"'],
    },
  },
  // a terminal whose node (or equipment) no file has defined yet keeps the mRID it waits for
  terminals: {
    record: `${RECORD.terminals}, "nodeLink" text, "equipmentLink" text, feeder text`, joins: LINK.terminal, extra: ['f.cim_mrid', 'r.feeder'],
    fields: {
      equipment: ['e.cim_mrid', 'r."equipmentLink"'], connectivity_node: ['n.cim_mrid', 'r."nodeLink"'], sequence_number: ['x.sequence_number', 'r.seq'],
      equipment_not_defined_yet: ['CASE WHEN e.id IS NULL THEN x.equipment_mrid END', 'CASE WHEN r."equipmentLink" IS NULL THEN r.equipment END'],
      connectivity_node_not_defined_yet: ['CASE WHEN n.id IS NULL THEN x.connectivity_node_mrid END', 'CASE WHEN r."nodeLink" IS NULL THEN r.node END'],
    },
  },
  usage_points: {
    record: RECORD.usage_points, joins: LINK.feeder, point: true, attrs: true,
    fields: { kind: ['x.kind', 'r.kind'], name: ['x.name', 'r.name'], service_location: ['x.service_location_mrid', 'r."serviceLocation"'], feeder: ['f.cim_mrid', 'r.feeder'],
      phase_code: ['x.phase_code', 'r."phaseCode"'], consumer_type: ['x.consumer_type', 'r."consumerType"'] },
  },
};
const WAITING = new Set(['equipment_not_defined_yet', 'connectivity_node_not_defined_yet']);
const objectSql = (view, side) => `jsonb_build_object(${Object.entries(view.fields).map(([k, v]) => `'${k}', ${v[side]}`).join(', ')})`;
const pointSql = (g) => `CASE WHEN ${g} IS NULL THEN NULL ELSE jsonb_build_array(ST_Y((${g})::geometry), ST_X((${g})::geometry)) END`;
const pathSql = (g) => `CASE WHEN ${g} IS NULL THEN NULL ELSE ST_AsGeoJSON((${g})::geometry, 15)::jsonb->'coordinates' END`;
const LIVE_COLUMNS = (view) => `${objectSql(view, 0)} AS o, ${view.point ? pointSql('x.geog') : 'NULL::jsonb'} AS "oPoint", ${view.path ? pathSql('x.path_geog') : 'NULL::jsonb'} AS "oPath",
  ${view.attrs ? 'x.raw_attrs' : 'NULL::jsonb'} AS "oAttrs", ${view.extra ? view.extra[0] : 'NULL::text'} AS "oFeeder"`;

const side = (r, k) => ({ fields: r[k], point: r[`${k}Point`], path: r[`${k}Path`], attrs: r[`${k}Attrs`], feeder: r[`${k}Feeder`] });

/** Live rows that match `where` (alias x), as { id, mrid, live: side }. */
async function liveRows(cx, tb, where, params) {
  const v = VIEW[tb];
  const rows = await cx.any(`SELECT x.id, x.cim_mrid AS mrid, ${LIVE_COLUMNS(v)} FROM network.${tb} x ${v.joins} WHERE ${where} ORDER BY x.cim_mrid`, params);
  return rows.map((r) => ({ id: r.id, mrid: r.mrid, live: side(r, 'o') }));
}

/** The file's rows of one table that are not in the live network yet, or differ from it: { mrid, fresh, live, next }. */
async function fileRowsThatDiffer(cx, tb, rows) {
  const v = VIEW[tb];
  const differs = [`${objectSql(v, 0)} IS DISTINCT FROM ${objectSql(v, 1)}`];
  if (v.attrs) differs.push('x.raw_attrs IS DISTINCT FROM r.attrs');
  if (v.point) differs.push(`x.geog::text IS DISTINCT FROM (${GEOG('wkt')})::text`); // the stored bytes, not a distance
  if (v.path) differs.push(`x.path_geog::text IS DISTINCT FROM (${GEOG('"pathWkt"')})::text`);
  const found = await inBatches(rows, (batch) => cx.any(`SELECT r.mrid, x.id IS NULL AS fresh, COALESCE(x.is_superseded, false) AS superseded, ${LIVE_COLUMNS(v)},
      ${objectSql(v, 1)} AS n, ${v.point ? pointSql(GEOG('wkt')) : 'NULL::jsonb'} AS "nPoint", ${v.path ? pathSql(GEOG('"pathWkt"')) : 'NULL::jsonb'} AS "nPath",
      ${v.attrs ? 'r.attrs' : 'NULL::jsonb'} AS "nAttrs", ${v.extra ? v.extra[1] : 'NULL::text'} AS "nFeeder"
    FROM jsonb_to_recordset($1::jsonb) AS r(${v.record}) LEFT JOIN network.${tb} x ON x.cim_mrid = r.mrid ${v.joins}
    WHERE x.id IS NULL OR x.is_superseded OR ${differs.join(' OR ')} ORDER BY r.mrid`, [batch]));
  // a superseded (survey) row of the same mRID is hidden today: for the live network the item is new
  return found.map((r) => ({ mrid: r.mrid, fresh: r.fresh, live: r.fresh || r.superseded ? null : side(r, 'o'), next: side(r, 'n') }));
}

// ---------- readable old and new values ----------
// A raw attribute of the file that only repeats a named field (its name without the namespace prefix).
const REPEATS = {
  'IdentifiedObject.name': 'name', 'ConductingEquipment.ratedVoltage': 'rated_voltage_v', 'EnergySource.nominalVoltage': 'rated_voltage_v', 'Conductor.length': 'length_m',
  'PowerSystemResource.underground': 'underground', 'Switch.normalOpen': 'normal_open', 'Equipment.Feeder': 'feeder', 'Equipment.EquipmentContainer': 'feeder',
  'ServiceLocation.EquipmentContainer': 'feeder', 'EquipmentContainer.BelongsToEquipmentContainer': 'substation', 'UsagePoint.ServiceLocation': 'service_location',
  'UsagePoint.phaseCode': 'phase_code', 'ServiceLocation.phases': 'phase_code', 'UsagePoint.consumerType': 'consumer_type',
  'end1.PowerTransformerEnd.ratedU': 'rated_voltage_v', 'end1.PowerTransformerEnd.ratedS': 'rated_s', 'end2.PowerTransformerEnd.ratedU': 'secondary_voltage_v', 'substation.mrid': 'substation',
};
const REPEATS_CODE = { 'IdentifiedObject.localName': 'code', 'IdentifiedObject.aliasName': 'code' }; // substations and feeders only
const isEmpty = (v) => v === null || v === undefined || v === '';
/** JSON text with sorted keys: equal for equal values, whatever order Postgres or the file has them in. */
export const canonical = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x)) ?? 'null';
const equal = (a, b) => canonical(a ?? null) === canonical(b ?? null);

// raw_attrs as one flat list: references by their mRID, the folded-in parts (transformer ends, impedances) as end1.<name> ...
function flatAttrs(attrs, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (!prefix && k === 'derived') { flatAttrs(v, '', out); continue; }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (Object.keys(v).length === 1 && typeof v.resource === 'string') out[prefix + k] = v.resource;
      else flatAttrs(v, `${prefix}${k}.`, out);
    } else out[prefix + k] = Array.isArray(v) ? v.map((x) => (Array.isArray(x) ? x.join('+') : x)).join(', ') : v;
  }
  return out;
}
const bare = (k) => k.replace(/(^|\.)[a-z]+:/g, '$1');
const repeats = (tb, k) => REPEATS[bare(k)] ?? (tb === 'substations' || tb === 'feeders' ? REPEATS_CODE[bare(k)] : undefined);
const near = (a, b) => Math.abs(a - b) <= SAME_POINT;
const samePoint = (a, b) => (a && b ? near(a[0], b[0]) && near(a[1], b[1]) : !a && !b);
const samePath = (a, b) => (a && b ? a.length === b.length && a.every((p, i) => samePoint(p, b[i])) : !a && !b);
const deg = (n) => Number(n.toFixed(9));
const locationText = (p) => (p ? `${deg(p[0])}, ${deg(p[1])}` : null);
const pathValue = (p, changed) => (p ? { points: p.length, ...(changed ? { changed: true } : {}), coordinates: p.map(([lon, lat]) => [deg(lat), deg(lon)]) } : null);

/**
 * Old and new values of one item. diffOnly: only the fields that differ, both sides filled in (null = empty), or null when
 * nothing differs; otherwise every filled field. clears: a value that exists today would become empty.
 */
function readable(tb, live, next, { diffOnly = false } = {}) {
  const oF = live?.fields || {}, nF = next?.fields || {};
  const oA = flatAttrs(live?.attrs), nA = flatAttrs(next?.attrs);
  const differs = new Set(Object.keys({ ...oF, ...nF }).filter((k) => !equal(oF[k], nF[k])));
  if (!samePoint(live?.point, next?.point)) differs.add('location');
  if (!samePath(live?.path, next?.path)) differs.add('path');
  const o = {}, n = {};
  const put = (k, a, b) => { if (diffOnly || !isEmpty(a)) o[k] = a ?? null; if (diffOnly || !isEmpty(b)) n[k] = b ?? null; };
  for (const k of new Set([...Object.keys(oF), ...Object.keys(nF)])) if (!diffOnly || differs.has(k)) put(k, oF[k], nF[k]);
  if (!diffOnly || differs.has('location')) put('location', locationText(live?.point), locationText(next?.point));
  if (!diffOnly || differs.has('path')) put('path', pathValue(live?.path), pathValue(next?.path, diffOnly));
  for (const k of new Set([...Object.keys(oA), ...Object.keys(nA)])) {
    const named = repeats(tb, k);
    if (diffOnly ? equal(oA[k], nA[k]) || (named && differs.has(named)) : named && !(isEmpty(oF[named]) && isEmpty(nF[named]))) continue;
    put(`attrs.${k}`, oA[k], nA[k]);
  }
  if (diffOnly && !Object.keys(o).length) {
    if (equal(live?.attrs, next?.attrs)) return null; // only the last digits of a coordinate
    o.attrs = canonical(live?.attrs); n.attrs = canonical(next?.attrs); // same text, stored in another form
  }
  const clears = !!live && !!next && Object.keys(o).some((k) => !WAITING.has(k) && !isEmpty(o[k]) && isEmpty(n[k]));
  return { old_values: live ? o : null, new_values: next ? n : null, clears };
}

const CLASS_NAME = { substations: 'Substation', feeders: 'Feeder', connectivity_nodes: 'ConnectivityNode', terminals: 'Terminal' };
const classOf = (tb, s) => (tb === 'conducting_equipment' ? s.fields.cim_class : tb === 'usage_points' ? (s.fields.kind === 'service_location' ? 'ServiceLocation' : 'UsagePoint') : CLASS_NAME[tb]);
const feederOf = (tb, mrid, s) => (tb === 'feeders' ? mrid : tb === 'terminals' ? s.feeder : s.fields.feeder) ?? null;

function changeRow(tb, change, mrid, live, next, values, replacedBy = null) {
  const now = change === 'replaced' ? live : next || live; // a replaced pair is listed under the old item
  return {
    item_type: ITEM_TYPE[tb], mrid, change, replaced_by_mrid: replacedBy, cim_class: classOf(tb, now), name: now.fields.name ?? live?.fields.name ?? null,
    feeder: feederOf(tb, mrid, now) ?? (live ? feederOf(tb, mrid, live) : null), old_values: values.old_values, new_values: values.new_values, clears_values: values.clears,
  };
}

// ---------- version of the live network ----------
/**
 * Changes with every import and removal, of any region (an import elsewhere can take an mRID this file wants). Every writer
 * records an import run; the row counts also catch rows deleted or added by hand. The source busbars are part of it: an
 * operator who confirms one after the comparison must not lose it without the approver being told. Whether a removed item is
 * in use by an incident is not part of it: applyUpload compares again and sees that itself.
 */
export async function networkVersion(cx, region) {
  const r = await cx.one(`SELECT (SELECT coalesce(max(id), 0) || '.' || count(*) FROM network.import_runs) AS runs,
    ${TABLES.map((tb) => `(SELECT count(*) FROM network.${tb})`).join(" || '.' || ")} AS counts,
    (SELECT md5(coalesce(string_agg(substation_mrid || '>' || coalesce(busbar_mrid, '-') || ':' || origin || ':' || enabled::text, ',' ORDER BY substation_mrid), ''))
       FROM network.source_designations WHERE region = $1) AS sources`, [region]);
  return `${region}/${r.runs}/${r.counts}/${r.sources}`;
}

// ---------- the comparison ----------
const short = (s, max = 160) => (String(s).length > max ? `${String(s).slice(0, max)}...` : String(s)); // names come from the file, of any length
const list = (ids, max = 5) => `${ids.slice(0, max).map((x) => short(x)).join(', ')}${ids.length > max ? ` and ${ids.length - max} more` : ''}`;
const refuse = (message) => { throw new ImportRefused(`${message}. Nothing was changed`); };

/** Checks the removals and replacements of a delta; returns [{ mrid, id, replacedBy }] of the equipment to remove. */
async function resolveRemovals(cx, { model, region, scope, removals, replacements }) {
  const pairs = Object.entries(replacements);
  const wanted = [...removals.map((mrid) => ({ mrid, replacedBy: null })), ...pairs.map(([mrid, replacedBy]) => ({ mrid, replacedBy }))];
  if (!wanted.length) return [];
  const ids = wanted.map((w) => w.mrid);
  const twice = ids.filter((m, i) => ids.indexOf(m) !== i);
  if (twice.length) refuse(`given more than once in remove and replace: ${list([...new Set(twice)])}`);
  const live = new Map((await cx.any(`SELECT id, cim_mrid, import_scope FROM network.conducting_equipment WHERE region = $1 AND NOT is_superseded AND cim_mrid = ANY($2)`, [region, ids])).map((r) => [r.cim_mrid, r]));
  const missing = ids.filter((m) => !live.has(m));
  if (missing.length) refuse(`to be removed or replaced, but not live equipment of ${region}: ${list(missing)}`);
  const foreign = ids.filter((m) => live.get(m).import_scope !== scope);
  if (foreign.length) refuse(`to be removed or replaced, but part of another substation than this file (${scope}): ${list(foreign.map((m) => `${m} of ${live.get(m).import_scope}`))}`);
  const everything = new Set([model.substations, model.feeders, model.nodes, model.terminals, model.equipment, model.usagePoints].flatMap((rows) => rows.map((r) => r.mrid)));
  const inFile = ids.filter((m) => everything.has(m));
  if (inFile.length) refuse(`to be removed or replaced, but still in the file: ${list(inFile)}`);
  const gone = new Set(ids);
  const pointing = model.terminals.filter((t) => gone.has(t.equipment));
  if (pointing.length) refuse(`terminals of this file still point at equipment to be removed or replaced: ${list(pointing.map((t) => `${t.mrid} at ${t.equipment}`))}`);
  const news = pairs.map(([, n]) => n);
  const twiceNew = news.filter((m, i) => news.indexOf(m) !== i);
  if (twiceNew.length) refuse(`one new item cannot replace several old ones (${list([...new Set(twiceNew)])}); name one pair in replace and the other old items in remove`);
  const equipment = new Set(model.equipment.map((e) => e.mrid));
  const absent = news.filter((m) => !equipment.has(m));
  if (absent.length) refuse(`given as the new item of a replacement, but not equipment in this file: ${list(absent)}`);
  const taken = (await cx.any('SELECT cim_mrid FROM network.conducting_equipment WHERE cim_mrid = ANY($1) AND NOT is_superseded', [news])).map((r) => r.cim_mrid);
  if (taken.length) refuse(`given as the new item of a replacement, but already in the live network: ${list(taken)}`);
  return wanted.map((w) => ({ ...w, id: live.get(w.mrid).id }));
}

const OPEN_INCIDENT = "i.status NOT IN ('resolved', 'closed', 'cancelled')";

/** Rows that still point at something that would be removed, and are not removed or rewritten themselves. One entry per removed item. */
async function findBlockers(cx, { removed, rewritten, lateLinks }) {
  const messages = new Map();
  const block = (mrid, text) => { if (!messages.has(mrid)) messages.set(mrid, []); messages.get(mrid).push(text); };
  const idsOf = (tb) => removed[tb].map((r) => r.id);
  // incidents and protection assets: the same lookup the importer and the removal refuse by
  for (const r of await equipmentReferences(cx, idsOf('conducting_equipment'), { limit: 1000 })) block(r.equipment, `${r.kind === 'incident' ? 'incident' : 'protection asset'} ${r.ref} still refers to it`);
  // a planned outage that is not over yet names its switches and its place of work as plain text, which no foreign key guards
  if (idsOf('conducting_equipment').length && (await cx.one("SELECT to_regclass('public.switching_steps') IS NOT NULL AND to_regclass('public.planned_outages') IS NOT NULL AS ok")).ok) {
    for (const r of await cx.any(`SELECT DISTINCT u.mrid, u.id, u.step FROM (
        SELECT po.work_mrid AS mrid, po.id, false AS step, po.incident_id FROM planned_outages po
        UNION ALL SELECT s.device_mrid, po.id, true, po.incident_id FROM switching_steps s JOIN switching_plans p ON p.id = s.plan_id JOIN planned_outages po ON po.id = p.planned_outage_id) u
      JOIN incidents i ON i.id = u.incident_id WHERE u.mrid = ANY($1) AND ${OPEN_INCIDENT} ORDER BY 1, 2, 3 LIMIT 1000`, [removed.conducting_equipment.map((r) => r.mrid)])) {
      block(r.mrid, `planned outage ${r.id} ${r.step ? 'switches it in its switching plan' : 'has it as its place of work'}`);
    }
  }
  // everything else the database itself would stop the delete for
  const keys = await cx.any(`SELECT ns.nspname AS schema, rel.relname AS tbl, a.attname AS col, target.relname AS target,
      EXISTS (SELECT 1 FROM pg_attribute m WHERE m.attrelid = c.conrelid AND m.attname = 'cim_mrid' AND NOT m.attisdropped) AS "hasMrid"
    FROM pg_constraint c JOIN pg_class rel ON rel.oid = c.conrelid JOIN pg_namespace ns ON ns.oid = rel.relnamespace
      JOIN pg_class target ON target.oid = c.confrelid JOIN pg_namespace tn ON tn.oid = target.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confdeltype IN ('a', 'r') AND cardinality(c.conkey) = 1 AND tn.nspname = 'network' AND target.relname = ANY($1) ORDER BY 1, 2, 3`, [TABLES]);
  const goneEquipment = new Set(removed.conducting_equipment.map((r) => r.mrid));
  const equipmentOfTerminal = new Map(removed.terminals.map((r) => [r.mrid, r.live.fields.equipment]));
  for (const k of keys) {
    if (!removed[k.target].length) continue;
    const ours = k.schema === 'network' && TABLES.includes(k.tbl);
    const protection = k.schema === 'network' && k.tbl === 'protection_assets';
    if (k.target === 'conducting_equipment' && (protection || (k.schema === 'public' && k.tbl === 'incidents'))) continue; // reported above
    const rows = await cx.any(`SELECT t.cim_mrid AS target, ${k.hasMrid ? 'y.cim_mrid' : 'NULL::text'} AS ref, ${ours ? 'y.import_scope' : 'NULL::text'} AS scope
      FROM $1:name.$2:name y JOIN network.${k.target} t ON t.id = y.$3:name WHERE t.id = ANY($4::bigint[])${ours ? ' AND NOT (y.cim_mrid = ANY($5)) AND NOT (y.id = ANY($6::bigint[]))' : ''}
      ORDER BY 1, 2 LIMIT 1000`, [k.schema, k.tbl, k.col, idsOf(k.target), ours ? rewritten[k.tbl] : [], ours ? idsOf(k.tbl) : []]);
    for (const r of rows) {
      if (protection && goneEquipment.has(equipmentOfTerminal.get(r.target))) continue;
      block(r.target, ours ? `${LABEL[k.tbl]} ${r.ref} of substation file ${r.scope} is still connected to it` : `${k.tbl.replace(/_/g, ' ').replace(/s$/, '')}${r.ref ? ` ${r.ref}` : ''} still refers to it`);
    }
  }
  const gone = { node: new Set(removed.connectivity_nodes.map((r) => r.mrid)), equipment: goneEquipment };
  for (const l of lateLinks) for (const [what, to] of [['node', l.toNode], ['equipment', l.toEquipment]]) if (to && gone[what].has(to)) block(to, `terminal ${l.mrid}, loaded earlier, is waiting for it`);
  return [...messages].slice(0, BLOCKERS_MAX).map(([mrid, texts]) => ({ mrid, message: `${mrid} would be removed, but ${list([...new Set(texts)], 3)}` }));
}

// ---------- what the approver should know: supply, names ----------
/**
 * The source busbar each substation of the scope has now and would have: what designateDefaultSources (networkSource.js) will
 * choose on the network as it would be. An operator's busbar stays while it is a busbar with a position, else the nearest one.
 * Returns [{ substation, now, next, operator, enabled }], or null when there are too many pairs to measure.
 */
async function sourcesAfter(cx, { region, scope, rows, goneOf }) {
  const bars = rows.conducting_equipment.filter((e) => e.assetClass === 'busbar' && (e.wkt || e.pathWkt)).map((e) => ({ mrid: e.mrid, wkt: e.pathWkt || e.wkt, v: e.ratedVoltageV }));
  if (rows.substations.length > POINTS_MAX || bars.length > POINTS_MAX || rows.substations.length * bars.length > PAIRS_MAX) return null;
  const params = [region, scope, JSON.stringify(rows.substations.map((s) => ({ mrid: s.mrid, wkt: s.wkt }))), rows.substations.map((s) => s.mrid).concat([...goneOf.substations]),
    JSON.stringify(bars), rows.conducting_equipment.map((e) => e.mrid).concat([...goneOf.conducting_equipment])];
  const pairs = await cx.any(`WITH s AS (SELECT r.mrid, ${GEOG('wkt')} AS g FROM jsonb_to_recordset($3::jsonb) AS r(mrid text, wkt text)
      UNION ALL SELECT cim_mrid, geog FROM network.substations WHERE region = $1 AND import_scope = $2 AND NOT is_superseded AND NOT (cim_mrid = ANY($4))),
    b AS (SELECT r.mrid, r.v, ${GEOG('wkt')} AS g FROM jsonb_to_recordset($5::jsonb) AS r(mrid text, wkt text, v numeric)
      UNION ALL SELECT cim_mrid, rated_voltage_v, COALESCE(path_geog, geog) FROM network.conducting_equipment WHERE region = $1 AND import_scope = $2 AND NOT is_superseded
        AND asset_class = 'busbar' AND COALESCE(path_geog, geog) IS NOT NULL AND NOT (cim_mrid = ANY($6)))
    SELECT s.mrid AS substation, b.mrid, b.v / 1000 AS kv, ST_Distance(s.g, b.g) AS d FROM s LEFT JOIN b ON true ORDER BY 1, 2`, params);
  const current = new Map((await cx.any('SELECT * FROM network.source_designations WHERE region = $1', [region])).map((r) => [r.substation_mrid, r]));
  const candidates = new Map();
  for (const p of pairs) {
    if (!candidates.has(p.substation)) candidates.set(p.substation, []);
    if (p.mrid) candidates.get(p.substation).push({ mrid: p.mrid, voltageKv: p.kv == null ? null : Number(p.kv), distanceM: p.d == null ? NaN : Number(p.d) });
  }
  return [...candidates].map(([substation, cands]) => {
    const cur = current.get(substation);
    const operator = cur?.origin === 'operator';
    const kept = operator && cands.some((c) => c.mrid === cur.busbar_mrid);
    return { substation, known: !!cur, now: cur?.busbar_mrid ?? null, next: kept ? cur.busbar_mrid : pickSource(cands)?.chosen.mrid ?? null, operator, enabled: cur?.enabled !== false };
  });
}

// equipment -> nodes and node -> equipment, as loadNetwork builds them
function wire(net, links) {
  const eqNodes = new Map(), nodeEqs = new Map();
  for (const [eq, node] of links) {
    if (!node || !net.equip.has(eq)) continue;
    if (!eqNodes.has(eq)) eqNodes.set(eq, []);
    eqNodes.get(eq).push(node);
    if (!nodeEqs.has(node)) nodeEqs.set(node, new Set());
    nodeEqs.get(node).add(eq);
  }
  return { ...net, eqNodes, nodeEqs };
}
const crowded = (net) => [...net.nodeEqs].find(([, s]) => s.size > JOINED_MAX)?.[0] ?? [...net.eqNodes].find(([, n]) => n.length > JOINED_MAX)?.[0];

/** Everything a source busbar reaches over closed switches: what energisation() of ncaTopology.js calls energised, in one walk for all sources. */
function supplied(topo) {
  const state = makeSwitchState(topo.equip), sources = new Set(topo.sources);
  const seen = new Set(sources), nodes = new Set();
  for (const e of seen) { // grows while it is walked
    if (!sources.has(e) && SWITCHES.has(topo.equip.get(e).cim_class) && state(e) === 'open') continue;
    for (const n of topo.eqNodes.get(e) || []) if (!nodes.has(n)) { nodes.add(n); for (const x of topo.nodeEqs.get(n)) seen.add(x); }
  }
  return seen;
}

/**
 * The network as the Maps tracing sees it (ncaTopology.js), now and with this file applied: { now, next }, each a derived
 * topology with `on`, the set of supplied equipment. { problem } instead when the network is too tangled to trace quickly.
 */
async function traceBoth(cx, { region, scope, rows, goneOf, lateLinks, sources }) {
  const live = await loadNetwork(cx, region);
  live.equip = new Map([...live.equip].sort(([a], [b]) => (a < b ? -1 : 1))); // no order in its query; equal comparisons give equal results
  const equip = new Map([...live.equip].filter(([m]) => !goneOf.conducting_equipment.has(m)));
  for (const r of rows.conducting_equipment) equip.set(r.mrid, { cim_mrid: r.mrid, cim_class: r.cls, name: r.name, normal_open: r.normalOpen, import_scope: scope, feeder: r.feeder });
  const links = new Map((await cx.any(`SELECT t.cim_mrid AS mrid, e.cim_mrid AS eq, n.cim_mrid AS node FROM network.terminals t LEFT JOIN network.conducting_equipment e ON e.id = t.equipment_id
      LEFT JOIN network.connectivity_nodes n ON n.id = t.connectivity_node_id WHERE t.region = $1 OR e.region = $1 ORDER BY t.cim_mrid`, [region])).map((t) => [t.mrid, [t.eq, t.node]]));
  for (const l of lateLinks) { const t = links.get(l.mrid); links.set(l.mrid, [l.toEquipment ?? t?.[0], l.toNode ?? t?.[1]]); }
  for (const m of goneOf.terminals) links.delete(m);
  for (const r of rows.terminals) links.set(r.mrid, [r.equipmentLink, r.nodeLink]);
  const using = new Map((await cx.any('SELECT substation_mrid, busbar_mrid FROM network.source_designations WHERE region = $1 AND enabled ORDER BY 1', [region])).map((r) => [r.substation_mrid, r.busbar_mrid]));
  for (const m of goneOf.substations) using.delete(m);
  for (const s of sources) if (s.enabled) using.set(s.substation, s.next);
  const after = wire({ ...live, equip, sources: [...using.values()].filter((b) => equip.has(b)) }, links.values());
  const tangle = crowded(live) ?? crowded(after);
  if (tangle) return { problem: `${tangle} joins more than ${JOINED_MAX} items` };
  const [now, next] = [live, after].map((net) => { const topo = deriveTopology(net); return { ...topo, on: supplied(topo) }; });
  return { now, next };
}

const perFeeder = (ms, topo) => {
  const n = new Map();
  for (const m of ms) { const f = topo.equip.get(m).feeder; n.set(f, (n.get(f) || 0) + 1); }
  return list([...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([f, k]) => `${k} on ${f}`));
};

/** Supply lost or never there, a source busbar that changes, operator decisions that stop counting. Returns { texts, after }. */
async function supplyWarnings(cx, { region, scope, rows, goneOf, lateLinks, replacedBy }) {
  const sources = await sourcesAfter(cx, { region, scope, rows, goneOf });
  const both = sources ? await traceBoth(cx, { region, scope, rows, goneOf, lateLinks, sources }) : { problem: 'it has too many substations and busbars' };
  const texts = [];
  if (both.problem) texts.push(`whether this file cuts anything off from the supply could not be worked out: ${short(both.problem)}`);
  else {
    const { now, next } = both;
    const isTx = (topo, m) => isDistributionTx(topo.equip.get(m));
    const lost = [...now.on].filter((m) => isTx(now, m) && next.equip.has(replacedBy.get(m) ?? m) && !next.on.has(replacedBy.get(m) ?? m)).sort();
    if (lost.length) texts.push(`${lost.length} distribution transformer(s) that have supply now would have none after this file (${perFeeder(lost, now)})`);
    const replacing = new Set(replacedBy.values());
    const added = rows.conducting_equipment.map((e) => e.mrid).filter((m) => isTx(next, m) && !now.equip.has(m) && !replacing.has(m));
    const dark = added.filter((m) => !next.on.has(m));
    const isNew = ![...now.equip.values()].some((e) => e.import_scope === scope);
    if (dark.length) texts.push(`${dark.length} of ${added.length} distribution transformers ${isNew ? 'of the file' : 'this file adds'} cannot be traced to the supply (${perFeeder(dark, next)})`);
    const still = new Set(next.decided);
    const outdated = now.decided.filter((m) => !still.has(m)).sort();
    if (outdated.length) texts.push(`${outdated.length} operator decision(s) about which lines a switch feeds would no longer apply (switch ${list(outdated)}); check them in Network tracing afterwards`);
  }
  const moved = (sources || []).filter((s) => s.known && s.now !== s.next && !goneOf.substations.has(s.substation));
  if (moved.length) texts.push(`the supply source would change: ${list(moved.map((s) => `${s.substation} from ${s.operator ? "the operator's busbar " : 'busbar '}${s.now ?? '(none)'} to ${s.next ?? '(none)'}`))}; confirm it on the Maps tab afterwards`);
  return { texts, after: both.problem ? null : { sources: sources.map((s) => ({ substation: s.substation, busbar: s.next })), supplied: both.next.on } };
}

/** Feeder and substation names SCADA events, complaints and open incidents are matched by (networkIdentity.js), where this file breaks them. */
async function nameWarnings(cx, { rows, differing, removed }) {
  if (!(await cx.one("SELECT to_regclass('public.feeder_identity') IS NOT NULL AND to_regclass('public.substation_identity') IS NOT NULL AND to_regclass('public.incidents') IS NOT NULL AS ok")).ok) return [];
  const subName = new Map(rows.substations.map((s) => [s.mrid, s.name || s.code || s.mrid]));
  const elsewhere = [...new Set(rows.feeders.map((f) => f.substation).filter((m) => m && !subName.has(m)))];
  if (elsewhere.length) for (const s of await cx.any('SELECT cim_mrid, COALESCE(name, code, cim_mrid) AS name FROM network.substations WHERE cim_mrid = ANY($1)', [elsewhere])) subName.set(s.cim_mrid, s.name);
  const KINDS = [
    { tb: 'feeders', what: 'feeder', identity: 'feeder_identity', key: 'feeder_code', column: 'feeder', key0: (m, f) => f.code || f.name || m, effect: 'they would then be matched by their substation only, and a trip of another feeder there could be taken for the same outage' },
    { tb: 'substations', what: 'substation', identity: 'substation_identity', key: 'substation', column: 'substation', key0: (m, f) => f.name || f.code || m, effect: 'new events of the substation would no longer be matched to them' },
  ];
  const texts = [];
  for (const k of KINDS) {
    const gone = [], fresh = [];
    for (const { mrid, live, next } of [...differing[k.tb], ...removed[k.tb]]) {
      const names = (f) => new Map([f?.name, f?.code].filter(norm).map((x) => [norm(x), x])); // as they are matched: case and punctuation do not count
      const old = names(live?.fields), now = names(next?.fields);
      for (const [key, name] of old) if (!now.has(key)) gone.push({ mrid, name, own: k.key0(mrid, live.fields) });
      for (const [key, name] of now) if (!old.has(key)) fresh.push({ mrid, name, own: k.key0(mrid, next.fields), was: live ? k.key0(mrid, live.fields) : null, sub: k.tb === 'feeders' ? subName.get(next.fields.substation) ?? null : null });
    }
    const carriedOn = new Set(fresh.map((f) => norm(f.name))); // the same name under another mRID
    const lost = gone.filter((g) => !carriedOn.has(norm(g.name)));
    // only a name that leads to this very feeder today can stop doing so
    const open = await inBatches(lost, (batch) => cx.any(`WITH n AS MATERIALIZED (SELECT DISTINCT oms_norm(r.name) AS key, oms_norm(r.own) AS own FROM jsonb_to_recordset($1::jsonb) AS r(name text, own text))
      SELECT i.id, i.${k.column} AS name FROM incidents i JOIN n ON n.key = oms_norm(i.${k.column}) JOIN ${k.identity} d ON d.alias_norm = n.key AND oms_norm(d.${k.key}) = n.own
      WHERE ${OPEN_INCIDENT} ORDER BY 1`, [batch]));
    if (open.length) texts.push(`${open.length} open incident(s) are on a ${k.what} name or code that this file changes or removes (${list(open.map((r) => `${r.id} on ${short(r.name, 60)}`))}); ${k.effect}`);
    // The name is its own when it led to this item before, or to the entry of the built-in model or of a removed item that it
    // continues (same code, same substation); every other owner loses it, or shares it from now on.
    const goneKeys = removed[k.tb].map((r) => k.key0(r.mrid, r.live.fields));
    const taken = await inBatches(fresh, (batch) => cx.any(`WITH n AS MATERIALIZED (SELECT r.*, oms_norm(r.name) AS key FROM jsonb_to_recordset($1::jsonb) AS r(mrid text, name text, own text, was text, sub text))
      SELECT n.mrid, n.name, d.${k.key} AS owner, ${k.tb === 'feeders' ? 'd.substation' : 'NULL AS substation'} FROM n JOIN ${k.identity} d ON d.alias_norm = n.key
      WHERE oms_norm(d.${k.key}) IS DISTINCT FROM oms_norm(n.was) AND NOT (oms_norm(d.${k.key}) = oms_norm(n.own) AND (d.source <> 'network.${k.tb}' OR d.${k.key} = ANY($2))
        ${k.tb === 'feeders' ? 'AND (n.sub IS NULL OR d.substation IS NULL OR oms_norm(d.substation) = oms_norm(COALESCE((SELECT si.substation FROM substation_identity si WHERE si.alias_norm = oms_norm(n.sub)), n.sub)))' : ''})
      ORDER BY 1, 2`, [batch, goneKeys]));
    if (taken.length) texts.push(`${taken.length} new ${k.what} name(s) or code(s) already belong to another ${k.what} (${list(taken.map((r) => `"${short(r.name, 60)}" of ${r.mrid} is ${short(r.owner, 60)}${r.substation ? ` of ${short(r.substation, 60)}` : ''} today`))}); SCADA events and complaints with such a name would no longer be matched to that ${k.what}`);
  }
  return texts;
}

/**
 * Compares a prepared file (prepareCim) with the live network. Reads only: run it in a REPEATABLE READ, READ ONLY
 * transaction, or in the transaction that is about to apply it.
 *   kind 'full'   the file is final for its substation: live rows of its scope that it lacks are removed
 *   kind 'delta'  add and update; removals: [mRID], replacements: { old mRID: new mRID } name the equipment that goes
 * Returns { scope, summary, warnings, blockers, changes, expect, after }. warnings: the comparison's own first, the loss of
 * supply before all others, then the importer's routine ones. expect: the row counts per table writeModel and
 * removeNetworkRows must report when they apply this. after: the source busbars and the supplied equipment the Maps tracing
 * must then show (null when nothing changes or it was not worked out).
 * Throws ImportRefused / CimImportError when the file cannot be applied.
 */
export async function compareCim(cx, { model, part, region, kind = 'full', removals = [], replacements = {} }) {
  if (!SCOPED_REGIONS.includes(region)) throw new CimImportError(`unknown region ${region} (${SCOPED_REGIONS.join(' or ')})`);
  if (!['full', 'delta'].includes(kind)) throw new CimImportError(`kind must be full or delta, not ${kind}`);
  const full = kind === 'full';
  await assertSchema(cx);
  if (!(await cx.one(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'network' AND table_name = 'terminals' AND column_name = 'connectivity_node_mrid') AS ok`)).ok) {
    throw new CimImportError('apply db/migrations/network_nca_parts.sql first');
  }
  if (full && !model.substations.length) refuse('this file has no Substation element, so it is not a full substation file');
  if (full && (removals.length || Object.keys(replacements).length)) refuse('remove and replace are only for kind=delta: a full file removes whatever it leaves out');
  const scope = part?.scope ?? scopeOf(model);
  if (!scope) refuse('this file has no Substation, so it cannot be placed in the region');
  await assertScopedRegion(cx, region);
  const { sharedNodes, ownNodes, ids } = await modelOwnership(cx, model, { region, scope });
  const leaving = full ? [] : await resolveRemovals(cx, { model, region, scope, removals, replacements });

  // ---- the file's rows with their links as writeModel would make them: to a row of the file or a stored one, else none ----
  const inFile = { substations: new Set(ids.substations), feeders: new Set(ids.feeders), connectivity_nodes: new Set(model.nodes.map((n) => n.mrid)), conducting_equipment: new Set(ids.conducting_equipment) };
  const linker = async (tb, refs) => {
    const outside = [...new Set(refs.filter((m) => m && !inFile[tb].has(m)))];
    const stored = new Set(outside.length ? (await cx.any(`SELECT cim_mrid FROM network.${tb} WHERE cim_mrid = ANY($1)`, [outside])).map((r) => r.cim_mrid) : []);
    return (m) => (m && (inFile[tb].has(m) || stored.has(m)) ? m : null);
  };
  const toSub = await linker('substations', [...model.feeders, ...model.equipment].map((r) => r.substation));
  const toFeeder = await linker('feeders', [...ownNodes, ...model.equipment, ...model.usagePoints].map((r) => r.feeder));
  const toNode = await linker('connectivity_nodes', model.terminals.map((t) => t.node));
  const toEquipment = await linker('conducting_equipment', model.terminals.map((t) => t.equipment));
  const feederOfEquipment = new Map(model.equipment.map((e) => [e.mrid, toFeeder(e.feeder)]));
  const rows = {
    substations: model.substations,
    feeders: model.feeders.map((r) => ({ ...r, substation: toSub(r.substation) })),
    connectivity_nodes: ownNodes.map((r) => ({ ...r, feeder: toFeeder(r.feeder) })),
    conducting_equipment: model.equipment.map((r) => ({ ...r, feeder: toFeeder(r.feeder), substation: toSub(r.substation) })),
    terminals: model.terminals.map((r) => ({ ...r, nodeLink: toNode(r.node), equipmentLink: toEquipment(r.equipment), feeder: feederOfEquipment.get(r.equipment) ?? null })),
    usage_points: model.usagePoints.map((r) => ({ ...r, feeder: toFeeder(r.feeder) })),
  };
  const differing = {};
  for (const tb of TABLES) differing[tb] = await fileRowsThatDiffer(cx, tb, rows[tb]);
  const inserted = Object.fromEntries(TABLES.map((tb) => [tb, differing[tb].filter((r) => r.fresh).length]));

  // ---- terminals loaded earlier (any file of the region) that wait for a node or equipment that will now exist ----
  const waitsFor = (col, target, param) => `CASE WHEN x.${col}_id IS NULL AND (x.${col}_mrid = ANY(${param}) OR EXISTS (SELECT 1 FROM network.${target} w WHERE w.cim_mrid = x.${col}_mrid AND w.region = $1)) THEN x.${col}_mrid END`;
  const lateLinks = await cx.any(`SELECT * FROM (SELECT x.cim_mrid AS mrid, x.import_scope AS scope, x.is_superseded AS superseded, ${waitsFor('connectivity_node', 'connectivity_nodes', '$2')} AS "toNode",
      ${waitsFor('equipment', 'conducting_equipment', '$3')} AS "toEquipment"
    FROM network.terminals x WHERE x.region = $1 AND (x.connectivity_node_id IS NULL OR x.equipment_id IS NULL) AND NOT (x.cim_mrid = ANY($4))) q
    WHERE "toNode" IS NOT NULL OR "toEquipment" IS NOT NULL ORDER BY mrid`, [region, ids.connectivity_nodes, ids.conducting_equipment, ids.terminals]);

  // ---- what goes ----
  const removed = Object.fromEntries(TABLES.map((tb) => [tb, []]));
  const vanished = new Set(); // nodes this file adds and the removal takes away again: no change in the end
  if (full) {
    for (const tb of TABLES) removed[tb] = await liveRows(cx, tb, 'x.region = $1 AND x.import_scope = $2 AND NOT (x.cim_mrid = ANY($3))', [region, scope, ids[tb]]);
  } else if (leaving.length) {
    const goneIds = new Set(leaving.map((l) => l.mrid));
    const lateOf = new Map(lateLinks.map((l) => [l.mrid, l]));
    removed.conducting_equipment = await liveRows(cx, 'conducting_equipment', 'x.id = ANY($1::bigint[])', [leaving.map((l) => l.id)]);
    // a terminal the file defines is rewritten first and stays with the equipment the file gives it
    removed.terminals = await liveRows(cx, 'terminals', '(x.equipment_id = ANY($1::bigint[]) OR x.cim_mrid = ANY($2)) AND NOT (x.cim_mrid = ANY($3))',
      [leaving.map((l) => l.id), lateLinks.filter((l) => goneIds.has(l.toEquipment)).map((l) => l.mrid), ids.terminals]);
    // the nodes they were on go too when nothing else is left there
    const goneTerminals = new Set(removed.terminals.map((r) => r.mrid));
    const left = new Set(removed.terminals.map((r) => lateOf.get(r.mrid)?.toNode ?? r.live.fields.connectivity_node).filter(Boolean));
    const still = await cx.any(`SELECT DISTINCT n.cim_mrid AS node FROM network.terminals x JOIN network.connectivity_nodes n ON n.id = x.connectivity_node_id
      WHERE n.cim_mrid = ANY($1) AND NOT (x.cim_mrid = ANY($2))`, [[...left], [...ids.terminals, ...goneTerminals]]);
    for (const r of still) left.delete(r.node);
    for (const r of rows.terminals) left.delete(r.nodeLink);
    for (const l of lateLinks) if (!goneTerminals.has(l.mrid)) left.delete(l.toNode);
    removed.connectivity_nodes = await liveRows(cx, 'connectivity_nodes', 'x.cim_mrid = ANY($1)', [[...left]]);
    const stored = new Set(removed.connectivity_nodes.map((r) => r.mrid));
    for (const m of left) if (!stored.has(m)) vanished.add(m);
  }
  const goneOf = Object.fromEntries(TABLES.map((tb) => [tb, new Set(removed[tb].map((r) => r.mrid))]));
  if (full) {
    // a full file that points at something it leaves out contradicts itself: the row would be linked, then its target deleted
    const check = (tb, field, target) => {
      const bad = rows[tb].filter((r) => goneOf[target].has(r[field]));
      if (bad.length) refuse(`${bad.length} ${LABEL[tb]} item(s) of this file point at a ${LABEL[target]} that the file does not hold (${list(bad.map((r) => `${r.mrid} at ${r[field]}`))}); a full file must hold everything it points at`);
    };
    check('feeders', 'substation', 'substations'); check('conducting_equipment', 'feeder', 'feeders'); check('conducting_equipment', 'substation', 'substations');
    check('connectivity_nodes', 'feeder', 'feeders'); check('usage_points', 'feeder', 'feeders');
    check('terminals', 'nodeLink', 'connectivity_nodes'); check('terminals', 'equipmentLink', 'conducting_equipment');
  }

  // ---- the changes ----
  const changes = [];
  const byType = Object.fromEntries(TABLES.map((tb) => [ITEM_TYPE[tb], { added: 0, changed: 0, replaced: 0, removed: 0, unchanged: 0 }]));
  const add = (tb, change, mrid, live, next, values, by) => { changes.push(changeRow(tb, change, mrid, live, next, values, by)); byType[ITEM_TYPE[tb]][change]++; };
  const replacedBy = new Map(leaving.filter((l) => l.replacedBy).map((l) => [l.mrid, l.replacedBy]));
  const newOfPair = new Map([...replacedBy].map(([o, n]) => [n, o]));
  for (const tb of TABLES) {
    const isGone = goneOf[tb];
    let untouched = rows[tb].length;
    const pairNext = new Map();
    for (const r of differing[tb]) {
      if (isGone.has(r.mrid) || vanished.has(r.mrid)) continue;
      if (tb === 'conducting_equipment' && newOfPair.has(r.mrid)) { pairNext.set(newOfPair.get(r.mrid), r.next); untouched--; continue; }
      const values = readable(tb, r.live, r.next, { diffOnly: !!r.live });
      if (!values) continue;
      untouched--;
      add(tb, r.live ? 'changed' : 'added', r.mrid, r.live, r.next, values);
    }
    untouched -= rows[tb].filter((r) => isGone.has(r.mrid) || vanished.has(r.mrid)).length;
    byType[ITEM_TYPE[tb]].unchanged = untouched;
    if (tb === 'terminals') {
      const late = lateLinks.filter((l) => !l.superseded && !isGone.has(l.mrid));
      const live = late.length ? new Map((await liveRows(cx, tb, 'x.cim_mrid = ANY($1)', [late.map((l) => l.mrid)])).map((r) => [r.mrid, r.live])) : new Map();
      for (const l of late) {
        const now = live.get(l.mrid);
        const next = { ...now, fields: { ...now.fields, connectivity_node: l.toNode ?? now.fields.connectivity_node, equipment: l.toEquipment ?? now.fields.equipment,
          connectivity_node_not_defined_yet: l.toNode ? null : now.fields.connectivity_node_not_defined_yet, equipment_not_defined_yet: l.toEquipment ? null : now.fields.equipment_not_defined_yet } };
        add(tb, 'changed', l.mrid, now, next, readable(tb, now, next, { diffOnly: true }));
      }
    }
    for (const r of removed[tb]) {
      const next = pairNext.get(r.mrid);
      if (next) add(tb, 'replaced', r.mrid, r.live, next, readable(tb, r.live, next), replacedBy.get(r.mrid));
      else add(tb, 'removed', r.mrid, r.live, null, readable(tb, r.live, null));
    }
  }
  const CHANGE_ORDER = ['added', 'changed', 'replaced', 'removed'];
  const typeOrder = Object.values(ITEM_TYPE);
  changes.sort((a, b) => typeOrder.indexOf(a.item_type) - typeOrder.indexOf(b.item_type) || CHANGE_ORDER.indexOf(a.change) - CHANGE_ORDER.indexOf(b.change) || (a.mrid < b.mrid ? -1 : a.mrid > b.mrid ? 1 : 0));
  const total = (k) => Object.values(byType).reduce((n, t) => n + t[k], 0);
  const summary = { added: total('added'), changed: total('changed'), replaced: total('replaced'), removed: total('removed'), unchanged: total('unchanged'), clears_values: changes.filter((c) => c.clears_values).length, by_type: byType };

  // ---- what stands in the way, and what the approver should know ----
  const blockers = await findBlockers(cx, { removed, rewritten: ids, lateLinks: lateLinks.filter((l) => !goneOf.terminals.has(l.mrid)) });
  const warnings = [];
  let after = null;
  if (changes.length) {
    const supply = await supplyWarnings(cx, { region, scope, rows, goneOf, lateLinks, replacedBy });
    after = supply.after;
    warnings.push(...supply.texts);
  }
  if (removed.substations.length) warnings.push(`${removed.substations.length} substation(s) loaded with this one are not in the file and would be removed: ${list(removed.substations.map((r) => r.mrid))}`);
  warnings.push(...await nameWarnings(cx, { rows, differing, removed }));
  // what another substation's file owns can be connected to without a clash: said, because a wrong mRID looks the same
  const outside = (target, field) => [...new Set(rows.terminals.map((t) => t[field]).filter((m) => m && !inFile[target].has(m)))];
  const foreign = {};
  for (const [target, field] of [['connectivity_nodes', 'nodeLink'], ['conducting_equipment', 'equipmentLink']]) {
    const refs = outside(target, field);
    foreign[field] = new Map(refs.length ? (await cx.any(`SELECT cim_mrid, import_scope FROM network.${target} WHERE cim_mrid = ANY($1) AND import_scope <> $2 AND NOT is_superseded ORDER BY 1`, [refs, scope])).map((r) => [r.cim_mrid, r.import_scope]) : []);
  }
  const across = rows.terminals.flatMap((t) => ['nodeLink', 'equipmentLink'].filter((f) => foreign[f].has(t[f])).map((f) => `${t.mrid} at ${t[f]} of ${foreign[f].get(t[f])}`)).sort();
  if (across.length) warnings.push(`${across.length} terminal(s) of this file connect to a node or equipment of another substation (${list(across)}); check that the two are really connected there`);
  if (sharedNodes.size) warnings.push(`${sharedNodes.size} connectivity node(s) are shared with another substation's file (e.g. ${list([...sharedNodes].sort(), 3)}); this file connects to them but does not change them`);
  const unlinked = rows.terminals.filter((t) => t.node && !t.nodeLink).length;
  if (unlinked) warnings.push(`${unlinked} terminal(s) of this file point at a connectivity node that no file has defined yet; they are connected when a file that defines it is applied`);
  warnings.push(...model.warnings);

  return {
    scope, summary, warnings, blockers, changes, after,
    expect: {
      inserted, deleted: Object.fromEntries(TABLES.map((tb) => [tb, full ? removed[tb].length : 0])),
      removed: !leaving.length ? null : { equipment: removed.conducting_equipment.length, terminals: removed.terminals.length, connectivityNodes: removed.connectivity_nodes.length + vanished.size },
    },
  };
}

/** Whether two summaries say the same (the stored one comes back from jsonb with its keys in another order). */
export const sameSummary = (a, b) => equal(a, b);
export const hasChanges = (s) => s.added + s.changed + s.replaced + s.removed > 0;

/** An importer's refusal in the words of the upload API: the importer's own texts give command line advice. */
export function apiMessage(text) {
  return String(text)
    .replace(/: import it with --mode merge \(the default of npm run import:cim:\*\), which adds and updates and never deletes/, ': send it with kind=delta, which adds and updates and never deletes')
    .replace(/ \(a survey part: import it with mode merge, or name its substation with --substation\)/, ' (send it with kind=delta and the substation parameter)')
    .replace(/; re-run with --substation <mRID> to say which one it belongs to/i, '; send the substation parameter to say which one it belongs to')
    .replace(/Re-run with --substation <mRID>/g, 'Send the substation parameter')
    .replace(/--substation (?=[\w.|:-])/g, 'substation parameter ')
    .replace(/; pass --epsg <code> to set one explicitly/, '; add the Diagram element to the file')
    .replace(/[Nn]othing (was )?(written|imported|removed)/g, (m) => `${m[0]}othing was changed`)
    .trim();
}
