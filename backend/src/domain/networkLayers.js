// Maps tab data, straight from the network.* tables (nothing here reads the CIM file or network.json):
//   regions()                 the data sets the map can show, each with its data label and per-group counts
//   layerCounts(region)       counts per toggle group + the feeders of that region (no geometry)
//   layerGeoJSON(region, g)   GeoJSON for ONE region and ONE group, so only toggled layers load
//   search(region, q)         name / mRID search over the region's rows
//
// Both regions are CIM XML imports. Dehradun: one file, final for the region. Haridwar: one file per substation,
// each replacing only its own rows. The older Haridwar survey rows are kept in the database but marked
// is_superseded, and every query here excludes them. A row's region is network.*.region.
import { db } from '../infra/db.js';

export const REGION_IDS = ['dehradun', 'haridwar'];
const REGIONS = {
  dehradun: { name: 'Dehradun', sourceKind: 'cim_xml', byFile: true },
  haridwar: { name: 'Haridwar', sourceKind: 'cim_xml', byFile: true },
};

// Removals are recorded as runs too (removeNetworkRows.js), but "removal: 2 item(s)" is not the file the map shows.
const FILE_RUN = `counts->>'mode' IS DISTINCT FROM 'remove'`;

/** The substations loaded into a region (live rows only), each with the file and time of the import that wrote it. */
export async function loadedSubstations(region) {
  const rows = await db.any(`SELECT s.cim_mrid, s.name, s.code, (s.geog IS NOT NULL) AS has_location, r.file_name, r.imported_at, r.id AS run_id
    FROM network.substations s
    LEFT JOIN LATERAL (SELECT id, file_name, imported_at FROM network.import_runs
                       WHERE region = $1 AND scope IS NOT DISTINCT FROM s.import_scope AND ${FILE_RUN} ORDER BY imported_at DESC, id DESC LIMIT 1) r ON true
    WHERE s.region = $1 AND NOT s.is_superseded ORDER BY s.name NULLS LAST, s.cim_mrid`, [region]);
  return rows.map((r) => ({ mrid: r.cim_mrid, name: r.name || r.code || r.cim_mrid, code: r.code, hasLocation: r.has_location,
    fileName: r.file_name, importedAt: r.imported_at, runId: r.run_id }));
}

const LINE_CLASSES = ['overhead_line', 'underground_line', 'other_line'];
// Toggle groups. `cls`: effective equipment classes; kv: voltage filter for line groups.
export const GROUPS = {
  substations: { table: 'substations' },
  power_transformers: { cls: ['power_transformer'] },
  distribution_transformers: { cls: ['distribution_transformer'] },
  fuses: { cls: ['fuse'] },
  load_break_switches: { cls: ['load_break_switch'] },
  breakers: { cls: ['breaker'] },
  sectionalizers: { cls: ['sectionalizer'] },
  other_switches: { cls: ['other_switch'] },
  surge_arresters: { cls: ['surge_arrester'] },
  capacitor_banks: { cls: ['shunt_compensator'] },
  current_transformers: { cls: ['current_transformer'] },
  potential_transformers: { cls: ['potential_transformer'] },
  busbars: { cls: ['busbar'] },
  overhead_lines: { cls: ['overhead_line'] },
  underground_lines: { cls: ['underground_line'] },
  other_lines: { cls: ['other_line'] },
  lines_33kv: { cls: LINE_CLASSES, kv: 'ge33' },
  lines_11kv: { cls: LINE_CLASSES, kv: 'lt33' },
  // every line once, with type, voltage and feeder as properties; the map shows a line when its type, voltage and feeder toggles are all on
  lines: { cls: LINE_CLASSES },
  usage_points: { table: 'usage_points' },
  nodes: { table: 'connectivity_nodes' },
};

// Equipment with its effective class. Dehradun rows carry asset_class from the importer; Haridwar rows
// (written by importHaridwarInferred.js) have none, so it is derived from their cim_class / mRID prefix.
const BASE = `
  SELECT ce.id, ce.cim_mrid, ce.cim_class, ce.name, ce.feeder_id, ce.substation_id, ce.geog, ce.path_geog, ce.normal_open, ce.length_m,
         COALESCE(ce.asset_class,
           CASE WHEN ce.cim_mrid LIKE 'DT:%' THEN 'distribution_transformer'
                WHEN ce.cim_mrid LIKE 'PT:%' THEN 'power_transformer'
                WHEN ce.cim_mrid LIKE 'FUSE:%' THEN 'fuse'
                WHEN ce.cim_mrid LIKE 'SW:%' THEN 'other_switch'
                WHEN ce.cim_mrid LIKE 'LINE:%' THEN 'other_line' END) AS eff,
         COALESCE(ce.rated_voltage_v / 1000, NULLIF(ce.raw_attrs->'original'->>'kv', '')::numeric) AS kv
  FROM network.conducting_equipment ce
  WHERE ce.region = $1 AND NOT ce.is_superseded`;

const kvSql = (kv) => (kv === 'ge33' ? 'AND b.kv >= 33' : kv === 'lt33' ? 'AND b.kv < 33' : '');
const feederSql = (g) => (g.feederOnly ? 'AND b.feeder_id IS NOT NULL' : '');

export const isRegion = (r) => REGION_IDS.includes(r);
export const isGroup = (g) => Object.prototype.hasOwnProperty.call(GROUPS, g);

/** Counts per toggle group (rows in the database) and how many of them have geometry. */
export async function layerCounts(region) {
  const out = { total: {}, drawn: {} };
  for (const g of Object.keys(GROUPS)) { out.total[g] = 0; out.drawn[g] = 0; }
  const eq = await db.any(`WITH b AS (${BASE})
    SELECT b.eff, (b.kv >= 33) AS hv, (b.feeder_id IS NOT NULL) AS has_feeder, count(*)::int AS n,
           count(COALESCE(b.path_geog, b.geog))::int AS drawn
    FROM b GROUP BY 1, 2, 3`, [region]);
  for (const [name, g] of Object.entries(GROUPS)) {
    if (!g.cls) continue;
    for (const r of eq) {
      if (!g.cls.includes(r.eff)) continue;
      if (g.kv === 'ge33' && r.hv !== true) continue;
      if (g.kv === 'lt33' && r.hv !== false) continue; // kv null: in neither voltage group
      if (g.feederOnly && !r.has_feeder) continue;
      out.total[name] += r.n; out.drawn[name] += r.drawn;
    }
  }
  const t = await db.one(`SELECT
    (SELECT count(*)::int FROM network.substations WHERE region = $1 AND NOT is_superseded) s, (SELECT count(geog)::int FROM network.substations WHERE region = $1 AND NOT is_superseded) sg,
    (SELECT count(*)::int FROM network.usage_points WHERE region = $1 AND NOT is_superseded AND kind = 'usage_point') u, (SELECT count(geog)::int FROM network.usage_points WHERE region = $1 AND NOT is_superseded AND kind = 'usage_point') ug,
    (SELECT count(*)::int FROM network.connectivity_nodes WHERE region = $1 AND NOT is_superseded) n, (SELECT count(geog)::int FROM network.connectivity_nodes WHERE region = $1 AND NOT is_superseded) ng`, [region]);
  Object.assign(out.total, { substations: t.s, usage_points: t.u, nodes: t.n });
  Object.assign(out.drawn, { substations: t.sg, usage_points: t.ug, nodes: t.ng });

  // one entry per feeder: its equipment rows, its lines, its voltage (highest line voltage)
  const feeders = await db.any(`WITH b AS (${BASE})
    SELECT f.cim_mrid AS mrid, f.name, f.code, s.cim_mrid AS substation,
           count(b.id)::int AS equipment,
           count(b.id) FILTER (WHERE b.eff = ANY($2) AND COALESCE(b.path_geog, b.geog) IS NOT NULL)::int AS lines,
           max(b.kv) FILTER (WHERE b.eff = ANY($2)) AS kv
    FROM network.feeders f
    LEFT JOIN network.substations s ON s.id = f.substation_id
    LEFT JOIN b ON b.feeder_id = f.id
    WHERE f.region = $1 AND NOT f.is_superseded
    GROUP BY f.id, s.cim_mrid ORDER BY f.name NULLS LAST, f.cim_mrid`, [region, LINE_CLASSES]);
  return { region, counts: out.total, drawn: out.drawn, feeders: feeders.map((f) => ({ ...f, kv: f.kv == null ? null : Number(f.kv) })) };
}

/** Extent [w, s, e, n] of everything the region has on the map, or null. */
async function extentOf(region) {
  const r = await db.oneOrNone(`SELECT ST_XMin(x) w, ST_YMin(x) s, ST_XMax(x) e, ST_YMax(x) n FROM (
    SELECT ST_Extent(g) x FROM (
      SELECT COALESCE(path_geog, geog)::geometry g FROM network.conducting_equipment WHERE region = $1 AND NOT is_superseded AND COALESCE(path_geog, geog) IS NOT NULL
      UNION ALL SELECT geog::geometry FROM network.substations WHERE region = $1 AND NOT is_superseded AND geog IS NOT NULL) u) q WHERE x IS NOT NULL`, [region]);
  return r ? [r.w, r.s, r.e, r.n].map(Number) : null;
}

export async function regions() {
  const out = [];
  for (const id of REGION_IDS) {
    const meta = REGIONS[id];
    const run = await db.oneOrNone(`SELECT id, file_name, sha256, imported_at, declared_crs, bbox, counts, warnings
      FROM network.import_runs WHERE region = $1 AND ${FILE_RUN} ORDER BY imported_at DESC, id DESC LIMIT 1`, [id]);
    const c = await layerCounts(id);
    // a region built file by file fits the substations that are loaded now, never an older run's box
    const box = !meta.byFile && run?.bbox ? [run.bbox.minLon, run.bbox.minLat, run.bbox.maxLon, run.bbox.maxLat] : await extentOf(id);
    const has = Object.values(c.counts).some((n) => n > 0);
    const subs = await loadedSubstations(id);
    out.push({
      id, name: meta.name, sourceKind: meta.sourceKind, byFile: meta.byFile, hasData: has, bbox: box,
      substations: subs, substationsLoaded: subs.length,
      data: run && (!meta.byFile || subs.length)
        ? { fileName: run.file_name, importedAt: run.imported_at, crs: run.declared_crs, sha256: run.sha256, runId: run.id,
            countsByClass: run.counts?.equipmentByClass || null, warnings: run.warnings }
        : { fileName: null, importedAt: null, crs: null, sha256: null, runId: null, countsByClass: null, warnings: [] },
      counts: c.counts, drawn: c.drawn,
    });
  }
  return out;
}

/** GeoJSON for one region and one group. `feeder` (a feeder mRID) narrows the feeders group to one feeder. */
export async function layerGeoJSON(region, group, { feeder = null } = {}) {
  const g = GROUPS[group];
  let rows;
  if (g.table === 'substations') {
    rows = await db.any(`SELECT cim_mrid AS mrid, name, code, ST_AsGeoJSON(geog::geometry, 6)::json AS geometry FROM network.substations WHERE region = $1 AND NOT is_superseded AND geog IS NOT NULL ORDER BY cim_mrid`, [region]);
    return fc(rows.map((r) => feature(r.geometry, { mrid: r.mrid, name: r.name, code: r.code, cls: 'Substation', assetClass: 'substation' })));
  }
  if (g.table === 'usage_points') {
    rows = await db.any(`SELECT u.cim_mrid AS mrid, u.name, u.phase_code, u.consumer_type, f.cim_mrid AS feeder, ST_AsGeoJSON(u.geog::geometry, 6)::json AS geometry
      FROM network.usage_points u LEFT JOIN network.feeders f ON f.id = u.feeder_id
      WHERE u.region = $1 AND NOT u.is_superseded AND u.kind = 'usage_point' AND u.geog IS NOT NULL ORDER BY u.cim_mrid`, [region]);
    return fc(rows.map((r) => feature(r.geometry, { mrid: r.mrid, name: r.name, cls: 'UsagePoint', assetClass: 'usage_point', feeder: r.feeder, phaseCode: r.phase_code, consumerType: r.consumer_type })));
  }
  if (g.table === 'connectivity_nodes') {
    rows = await db.any(`SELECT n.cim_mrid AS mrid, f.cim_mrid AS feeder, ST_AsGeoJSON(n.geog::geometry, 6)::json AS geometry
      FROM network.connectivity_nodes n LEFT JOIN network.feeders f ON f.id = n.feeder_id
      WHERE n.region = $1 AND NOT n.is_superseded AND n.geog IS NOT NULL ORDER BY n.cim_mrid`, [region]);
    return fc(rows.map((r) => feature(r.geometry, { mrid: r.mrid, name: null, cls: 'ConnectivityNode', assetClass: 'node', feeder: r.feeder })));
  }
  const params = [region, g.cls];
  let more = `${kvSql(g.kv)} ${feederSql(g)}`;
  if (feeder) { params.push(feeder); more += ` AND f.cim_mrid = $${params.length}`; }
  rows = await db.any(`WITH b AS (${BASE})
    SELECT b.cim_mrid AS mrid, b.cim_class AS cls, b.name, b.eff, b.kv, b.normal_open, b.length_m, f.cim_mrid AS feeder, f.name AS feeder_name, su.cim_mrid AS substation, su.name AS substation_name,
           ST_AsGeoJSON(COALESCE(b.path_geog, b.geog)::geometry, 6)::json AS geometry
    FROM b LEFT JOIN network.feeders f ON f.id = b.feeder_id LEFT JOIN network.substations su ON su.id = COALESCE(f.substation_id, b.substation_id)
    WHERE b.eff = ANY($2) AND COALESCE(b.path_geog, b.geog) IS NOT NULL ${more}
    ORDER BY b.cim_mrid`, params);
  return fc(rows.map((r) => feature(r.geometry, {
    mrid: r.mrid, name: r.name, cls: r.cls, assetClass: r.eff, kv: r.kv == null ? null : Number(r.kv),
    feeder: r.feeder, feederName: r.feeder_name, substation: r.substation, substationName: r.substation_name, normalOpen: r.normal_open, lengthM: r.length_m == null ? null : Number(r.length_m),
  })));
}
const fc = (features) => ({ type: 'FeatureCollection', features });
const feature = (geometry, properties) => ({ type: 'Feature', geometry, properties });

/** Search a region's rows by name or mRID (case-insensitive substring). */
export async function search(region, q, limit = 30) {
  const like = `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const eq = await db.any(`WITH b AS (${BASE})
    SELECT b.cim_mrid AS mrid, b.name, b.cim_class AS cls_name, b.eff, b.kv, f.cim_mrid AS feeder, f.name AS feeder_name, ST_Y(ST_PointOnSurface(COALESCE(b.path_geog, b.geog)::geometry)) AS lat, ST_X(ST_PointOnSurface(COALESCE(b.path_geog, b.geog)::geometry)) AS lon
    FROM b LEFT JOIN network.feeders f ON f.id = b.feeder_id
    WHERE COALESCE(b.path_geog, b.geog) IS NOT NULL AND (b.cim_mrid ILIKE $2 OR b.name ILIKE $2)
    ORDER BY (lower(b.cim_mrid) = lower($3)) DESC, (b.cim_mrid ILIKE $4 OR b.name ILIKE $4) DESC, b.eff NULLS LAST, b.cim_mrid LIMIT $5`, [region, like, q, `${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`, limit]);
  const subs = await db.any(`SELECT cim_mrid AS mrid, name, ST_Y(geog::geometry) AS lat, ST_X(geog::geometry) AS lon FROM network.substations
    WHERE region = $1 AND NOT is_superseded AND geog IS NOT NULL AND (cim_mrid ILIKE $2 OR name ILIKE $2 OR code ILIKE $2) ORDER BY cim_mrid LIMIT 10`, [region, like]);
  const fd = await db.any(`SELECT f.cim_mrid AS mrid, f.name, ST_XMin(x) w, ST_YMin(x) s, ST_XMax(x) e, ST_YMax(x) n FROM network.feeders f
    JOIN LATERAL (SELECT ST_Extent(COALESCE(ce.path_geog, ce.geog)::geometry) x FROM network.conducting_equipment ce WHERE ce.feeder_id = f.id AND COALESCE(ce.path_geog, ce.geog) IS NOT NULL) q ON q.x IS NOT NULL
    WHERE f.region = $1 AND NOT f.is_superseded AND (f.cim_mrid ILIKE $2 OR f.name ILIKE $2) ORDER BY f.cim_mrid LIMIT 10`, [region, like]);
  return [
    ...subs.map((r) => ({ type: 'Substation', mrid: r.mrid, label: r.name || r.mrid, lat: r.lat, lon: r.lon, group: 'substations' })),
    ...fd.map((r) => ({ type: 'Feeder', mrid: r.mrid, label: r.name || r.mrid, bbox: [r.w, r.s, r.e, r.n].map(Number), group: 'lines' })),
    ...eq.map((r) => ({ type: r.cls_name, assetClass: r.eff, mrid: r.mrid, label: r.name || r.mrid, lat: r.lat, lon: r.lon, group: groupOfClass(r.eff),
      feeder: r.feeder, feederName: r.feeder_name, kv: r.kv == null ? null : Number(r.kv) })),
  ].slice(0, limit);
}

const CLASS_GROUP = { power_transformer: 'power_transformers', distribution_transformer: 'distribution_transformers', fuse: 'fuses', load_break_switch: 'load_break_switches',
  breaker: 'breakers', sectionalizer: 'sectionalizers', other_switch: 'other_switches', surge_arrester: 'surge_arresters', shunt_compensator: 'capacitor_banks', current_transformer: 'current_transformers',
  potential_transformer: 'potential_transformers', busbar: 'busbars', overhead_line: 'overhead_lines', underground_line: 'underground_lines', other_line: 'other_lines' };
export const groupOfClass = (c) => CLASS_GROUP[c] || null;
