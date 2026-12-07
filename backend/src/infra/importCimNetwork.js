// Imports a CIM RDF/XML network export (CIM17, as used by the Dehradun export)
// into the network.* Postgres schema. The XML is read ONLY here; at runtime the
// Maps tab and every API read the database.
//
// The file is final for its region: a re-import makes the database match the
// file exactly, in ONE transaction. Rows of the same region that are not in the
// file are deleted; rows of another region (Haridwar) are never touched.
//
// Coordinates: the file declares its coordinate system as a Diagram whose mRID
// is CoordinateSystem_EPSG_<code> (Dehradun: 32644, WGS_1984_UTM_Zone_44N). That
// declaration is used only if the converted bounding box lies inside the
// region's plausible area (Uttarakhand). No declaration, an unsupported code or
// a box outside the area stops the import: nothing is guessed. An explicit
// `--epsg <code>` overrides the declaration (the box check still applies).
//
// Not stored as equipment: TextDiagramObject (geometry), PowerTransformerEnd,
// TransformerMeshImpedance, PerLengthSequenceImpedance (their values become
// attributes of the transformer / line), UsagePoint and ServiceLocation (own
// table, network.usage_points).
//
// Prerequisites: db/migrations/network_topology_schema.sql and
// db/migrations/network_cim_import.sql applied.
//
// Run (DATABASE_URL must be set explicitly, there is no default):
//   node src/infra/importCimNetwork.js <path-to-cim.xml> [--epsg 32644]
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { XMLParser } from 'fast-xml-parser';
import { db } from './db.js';
import { designateDefaultSources } from '../domain/networkSource.js';
import { utmToLonLat } from './utm.js';
import { refreshNetworkIdentity } from './networkIdentity.js';

const RDF_ID = '@_rdf:ID';
const RDF_RESOURCE = '@_rdf:resource';

export const REGION = 'dehradun';
// Plausible area for the Dehradun file's converted coordinates (Uttarakhand).
export const REGION_BOUNDS = { minLon: 77, maxLon: 81, minLat: 28.7, maxLat: 31.5 };
export const POWER_TRANSFORMER_MIN_V = 33000;

export class CimImportError extends Error {}
export class ImportRefused extends Error {}

export function parseCimXml(path) {
  return parseCimText(readFileSync(path, 'utf8'));
}

export function parseCimText(xml) {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false });
  const root = parser.parse(xml)['rdf:RDF'];
  const elements = []; // { tag, id, attrs }
  for (const [tag, val] of Object.entries(root)) {
    if (tag.startsWith('@_') || tag === '#text') continue;
    for (const node of Array.isArray(val) ? val : [val]) {
      const attrs = {};
      for (const [k, v] of Object.entries(node || {})) {
        if (k === RDF_ID || k.startsWith('@_')) continue;
        if (v && typeof v === 'object' && RDF_RESOURCE in v) attrs[k] = { resource: v[RDF_RESOURCE].replace(/^#/, '') };
        else attrs[k] = typeof v === 'object' ? (v['#text'] ?? '') : v;
      }
      elements.push({ tag, id: node?.[RDF_ID], attrs });
    }
  }
  return elements;
}

// ---------- small accessors (properties come as cim:X.y or pp:X.y) ----------
const get = (e, name) => { for (const p of ['cim:', 'pp:', 'sedms:']) { const v = e.attrs[p + name]; if (v !== undefined) return v; } return undefined; };
const refOf = (e, name) => { const v = get(e, name); return v && typeof v === 'object' ? v.resource : undefined; };
const num = (v) => { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const bool = (v) => (v === 'true' ? true : v === 'false' ? false : null);
const byTag = (els, tag) => els.filter((e) => e.tag === tag);

// Classes that are never "equipment" (own tables, geometry, or folded into another row).
const NON_EQUIPMENT_TAGS = new Set([
  'cim:Substation', 'cim:Feeder', 'cim:ConnectivityNode', 'cim:Terminal',
  'cim:GeographicalRegion', 'cim:SubGeographicalRegion', 'cim:VoltageLevel',
  'cim:PSRType', 'cim:Diagram', 'cim:DiagramObject', 'cim:DiagramObjectPoint', 'cim:TextDiagramObject',
  'cim:PowerTransformerEnd', 'cim:TransformerMeshImpedance', 'cim:PerLengthSequenceImpedance',
  'cim:UsagePoint', 'cim:ServiceLocation',
]);
const PROTECTION_TAGS = { 'cim:FaultIndicator': 'FaultIndicator', 'cim:ProtectionEquipment': 'ProtectionEquipment', 'cim:RemoteUnit': 'RTU' };

const CLASS_OF_TAG = {
  'cim:Busbar': 'busbar', 'cim:Fuse': 'fuse', 'cim:LoadBreakSwitch': 'load_break_switch', 'cim:Breaker': 'breaker',
  'cim:SurgeArrester': 'surge_arrester', 'cim:CurrentTransformer': 'current_transformer',
  'cim:PotentialTransformer': 'potential_transformer', 'cim:DMSSectionalizer': 'sectionalizer',
  'cim:EnergySource': 'energy_source', 'cim:ShuntCompensator': 'shunt_compensator',
};

// ---------- coordinate system ----------
/** The declared EPSG code, from the Diagram mRID CoordinateSystem_EPSG_<code>; null if none. */
export function declaredCrs(elements) {
  for (const d of byTag(elements, 'cim:Diagram')) {
    const m = /^CoordinateSystem_EPSG_(\d+)$/.exec(String(d.id || ''));
    if (m) return { epsg: Number(m[1]), name: get(d, 'IdentifiedObject.name') || null };
  }
  return null;
}

/** x,y in the CRS -> [lon, lat]. Supports EPSG:4326 and WGS84 UTM (326xx north, 327xx south). */
export function converterFor(epsg) {
  if (epsg === 4326) return (x, y) => [x, y];
  if (epsg >= 32601 && epsg <= 32660) return (x, y) => utmToLonLat(x, y, epsg - 32600, true);
  if (epsg >= 32701 && epsg <= 32760) return (x, y) => utmToLonLat(x, y, epsg - 32700, false);
  throw new CimImportError(`EPSG:${epsg} is not supported (EPSG:4326 and WGS84 UTM 326xx/327xx are); not guessing`);
}

/**
 * Convert every raw point and prove the result: the declared (or overridden) CRS
 * is accepted only if the converted bounding box lies inside `bounds`.
 * Returns { crs, overridden, bbox, convert }. Throws CimImportError otherwise.
 */
export function resolveCrs(elements, rawPoints, { epsgOverride = null, bounds = REGION_BOUNDS } = {}) {
  const declared = declaredCrs(elements);
  const epsg = epsgOverride ?? declared?.epsg ?? null;
  if (epsg == null) throw new CimImportError('the file declares no coordinate system (no Diagram "CoordinateSystem_EPSG_<code>"); pass --epsg <code> to set one explicitly');
  const convert = converterFor(epsg);
  if (!rawPoints.length) throw new CimImportError('the file has no diagram points, so the coordinate system cannot be proven');
  const box = { minLon: Infinity, maxLon: -Infinity, minLat: Infinity, maxLat: -Infinity };
  for (const p of rawPoints) {
    const [lo, la] = convert(p.x, p.y);
    if (!Number.isFinite(lo) || !Number.isFinite(la)) throw new CimImportError(`EPSG:${epsg}: a point converts to a non-finite coordinate`);
    box.minLon = Math.min(box.minLon, lo); box.maxLon = Math.max(box.maxLon, lo);
    box.minLat = Math.min(box.minLat, la); box.maxLat = Math.max(box.maxLat, la);
  }
  const inside = box.minLon >= bounds.minLon && box.maxLon <= bounds.maxLon && box.minLat >= bounds.minLat && box.maxLat <= bounds.maxLat;
  const fmt = (b) => `lon ${b.minLon.toFixed(4)}..${b.maxLon.toFixed(4)}, lat ${b.minLat.toFixed(4)}..${b.maxLat.toFixed(4)}`;
  if (!inside) throw new CimImportError(`EPSG:${epsg} puts the data at ${fmt(box)}, outside the expected area (${fmt(bounds)}); nothing imported`);
  const round = (n) => Math.round(n * 1e6) / 1e6;
  return {
    crs: `EPSG:${epsg}${declared && declared.epsg === epsg && declared.name ? ` (${declared.name})` : ''}`,
    overridden: epsgOverride != null && epsgOverride !== declared?.epsg,
    bbox: { minLon: round(box.minLon), maxLon: round(box.maxLon), minLat: round(box.minLat), maxLat: round(box.maxLat) },
    convert,
  };
}

// ---------- model ----------
/**
 * Pure: elements -> rows ready to write. No database. Throws CimImportError when
 * the coordinate system cannot be proven.
 */
export function buildModel(elements, { epsgOverride = null, bounds = REGION_BOUNDS, qualifyFeeders = false, keepBare = null } = {}) {
  const warnings = [];
  const warn = (m) => warnings.push(m);

  // ---- geometry ----
  const objToAsset = new Map(); // diagram object id -> asset mRID
  for (const tag of ['cim:DiagramObject', 'cim:TextDiagramObject']) {
    for (const d of byTag(elements, tag)) { const a = refOf(d, 'DiagramObject.IdentifiedObject'); if (a) objToAsset.set(d.id, a); }
  }
  const raw = [];
  for (const p of byTag(elements, 'cim:DiagramObjectPoint')) {
    const obj = refOf(p, 'DiagramObjectPoint.DiagramObject');
    const x = num(get(p, 'DiagramObjectPoint.xPosition')), y = num(get(p, 'DiagramObjectPoint.yPosition'));
    if (!obj || x == null || y == null) continue;
    raw.push({ obj, seq: num(get(p, 'DiagramObjectPoint.sequenceNumber')) ?? 0, x, y });
  }
  const { crs, overridden, bbox, convert } = resolveCrs(elements, raw, { epsgOverride, bounds });
  const ptsByObj = new Map();
  for (const p of raw) {
    const [lon, lat] = convert(p.x, p.y);
    if (!ptsByObj.has(p.obj)) ptsByObj.set(p.obj, []);
    ptsByObj.get(p.obj).push({ seq: p.seq, lon, lat });
  }
  const geomOf = new Map(); // asset mRID -> { wkt, pathWkt }
  for (const [obj, asset] of objToAsset) {
    const pts = (ptsByObj.get(obj) || []).sort((a, b) => a.seq - b.seq);
    if (!pts.length) continue;
    geomOf.set(asset, {
      wkt: `SRID=4326;POINT(${pts[0].lon} ${pts[0].lat})`,
      pathWkt: pts.length >= 2 ? `SRID=4326;LINESTRING(${pts.map((q) => `${q.lon} ${q.lat}`).join(',')})` : null,
    });
  }
  const wkt = (id) => geomOf.get(id)?.wkt ?? null;

  // ---- substations, feeders ----
  const subEls = byTag(elements, 'cim:Substation');
  const subIds = new Set(subEls.map((s) => s.id));
  const substations = subEls.map((s) => ({
    mrid: s.id, name: get(s, 'IdentifiedObject.name') || null,
    code: get(s, 'IdentifiedObject.localName') || get(s, 'IdentifiedObject.aliasName') || null,
    wkt: wkt(s.id), attrs: s.attrs,
  }));
  const feederEls = byTag(elements, 'cim:Feeder');
  const feederIds = new Set(feederEls.map((f) => f.id));
  // Files imported one per substation (Haridwar) reuse generic feeder ids: 11-KV-I-C-1/-2 are in every Haridwar file and in
  // Dehradun. Such an id is qualified by its own substation, <substation mRID>:<original id>, as both mRID and code; the
  // original stays in raw_attrs 'oms:originalMrid'. An id that already starts with its substation's mRID (UPCL-JGP-A) is
  // unique by construction and kept. The rule looks at this file only, so the result never depends on import order.
  const feederSub = new Map(feederEls.map((f) => { const sb = refOf(f, 'EquipmentContainer.BelongsToEquipmentContainer'); return [f.id, sb && subIds.has(sb) ? sb : null]; }));
  // keepBare: '<substation>|<id>' pairs already stored unqualified for that same substation (Dehradun, imported before files were
  // added one by one): they keep their id, so SCADA tags, aliases and incidents that point at them stay valid.
  const needsQualifier = (id) => qualifyFeeders && !!feederSub.get(id) && !String(id).startsWith(`${feederSub.get(id)}-`) && !(keepBare?.has(`${feederSub.get(id)}|${id}`) || keepBare?.has(`|${id}`));
  const fq = (id) => (id && needsQualifier(id) ? `${feederSub.get(id)}:${id}` : id);
  const feeders = feederEls.map((f) => {
    const sub = refOf(f, 'EquipmentContainer.BelongsToEquipmentContainer');
    if (!sub || !subIds.has(sub)) warn(`feeder ${f.id} has no substation (BelongsToEquipmentContainer ${sub ?? 'missing'})`);
    return {
      mrid: fq(f.id), name: get(f, 'IdentifiedObject.name') || null,
      code: get(f, 'IdentifiedObject.localName') || get(f, 'IdentifiedObject.aliasName') || fq(f.id),
      substation: sub && subIds.has(sub) ? sub : null, attrs: fq(f.id) !== f.id ? { ...f.attrs, 'oms:originalMrid': f.id } : f.attrs,
    };
  });
  const feederOf = (e) => {
    const direct = refOf(e, 'Equipment.Feeder');
    if (direct && feederIds.has(direct)) return fq(direct);
    const c = refOf(e, 'Equipment.EquipmentContainer');
    return c && feederIds.has(c) ? fq(c) : null;
  };

  // ---- transformer ends, impedances (folded into the transformer / line) ----
  const endsOf = new Map(); // transformer id -> { 1: attrs, 2: attrs }
  const endToTx = new Map();
  for (const en of byTag(elements, 'cim:PowerTransformerEnd')) {
    const tx = refOf(en, 'PowerTransformerEnd.PowerTransformer');
    const n = num(get(en, 'TransformerEnd.endNumber'));
    if (!tx || n == null) continue;
    if (!endsOf.has(tx)) endsOf.set(tx, {});
    endsOf.get(tx)[n] = en.attrs;
    endToTx.set(en.id, tx);
  }
  const meshOf = new Map();
  for (const m of byTag(elements, 'cim:TransformerMeshImpedance')) {
    const tx = endToTx.get(refOf(m, 'TransformerMeshImpedance.FromTransformerEnd'));
    if (tx) meshOf.set(tx, m.attrs);
  }
  const plsi = new Map(byTag(elements, 'cim:PerLengthSequenceImpedance').map((p) => [p.id, p.attrs]));
  const endVal = (attrs, k) => num(attrs?.[`cim:PowerTransformerEnd.${k}`]);

  // ---- equipment ----
  const equipment = [];
  const unclassified = {};
  for (const e of elements) {
    if (!e.id || NON_EQUIPMENT_TAGS.has(e.tag) || PROTECTION_TAGS[e.tag]) continue;
    const cls = e.tag.replace(/^[a-z]+:/, '');
    const row = {
      mrid: e.id, cls, name: get(e, 'IdentifiedObject.name') || null, feeder: feederOf(e),
      wkt: wkt(e.id), pathWkt: geomOf.get(e.id)?.pathWkt ?? null, attrs: { ...e.attrs },
      assetClass: CLASS_OF_TAG[e.tag] ?? null,
      ratedVoltageV: num(get(e, 'ConductingEquipment.ratedVoltage')) ?? num(get(e, 'EnergySource.nominalVoltage')),
      ratedS: null, secondaryVoltageV: null, lengthM: null, underground: null, normalOpen: bool(get(e, 'Switch.normalOpen')),
      substation: null,
    };
    if (e.tag === 'cim:PowerTransformer') {
      const ends = endsOf.get(e.id) || {};
      const u1 = endVal(ends[1], 'ratedU');
      if (u1 == null) warn(`transformer ${e.id} has no end-1 ratedU; classified by its ratedVoltage`);
      const u = u1 ?? row.ratedVoltageV;
      row.assetClass = u == null ? null : u >= POWER_TRANSFORMER_MIN_V ? 'power_transformer' : 'distribution_transformer';
      row.ratedVoltageV = u;
      row.ratedS = endVal(ends[1], 'ratedS');
      row.secondaryVoltageV = endVal(ends[2], 'ratedU');
      row.attrs.derived = { end1: ends[1] ?? null, end2: ends[2] ?? null, meshImpedance: meshOf.get(e.id) ?? null };
    } else if (e.tag === 'cim:ACLineSegment') {
      row.underground = bool(get(e, 'PowerSystemResource.underground'));
      row.assetClass = row.underground ? 'underground_line' : 'overhead_line';
      row.lengthM = num(get(e, 'Conductor.length'));
      const pl = refOf(e, 'ACLineSegment.PerLengthImpedance');
      row.attrs.derived = { perLengthImpedance: pl ? plsi.get(pl) ?? null : null };
    }
    if (!row.assetClass) unclassified[cls] = (unclassified[cls] || 0) + 1;
    equipment.push(row);
  }
  for (const [c, n] of Object.entries(unclassified)) warn(`${n} ${c} row(s) imported without a classification`);
  const equipmentIds = new Set(equipment.map((e) => e.mrid));

  // ---- connectivity nodes, terminals ----
  const nodes = byTag(elements, 'cim:ConnectivityNode').map((n) => {
    const c = refOf(n, 'ConnectivityNode.ConnectivityNodeContainer');
    return { mrid: n.id, feeder: c && feederIds.has(c) ? fq(c) : null, wkt: wkt(n.id) };
  });
  const terminals = byTag(elements, 'cim:Terminal').map((t) => ({
    mrid: t.id, equipment: refOf(t, 'Terminal.ConductingEquipment') ?? null,
    node: refOf(t, 'Terminal.ConnectivityNode') ?? null, seq: num(get(t, 'ACDCTerminal.sequenceNumber')),
  }));
  const orphanT = terminals.filter((t) => !t.equipment || !equipmentIds.has(t.equipment)).length;
  if (orphanT) warn(`${orphanT} terminal(s) point at something that is not imported equipment`);

  // ---- equipment with no feeder of its own: substation derived through connectivity ----
  // A terminal's node (its own feeder container, and the other equipment on it) tells which feeders, and so which substation, that side belongs to. Linked only
  // when at least two of the equipment's terminals reach feeders and every one of them is in the same
  // substation (the 33/11 kV transformer between two feeders). Anything less stays unlinked.
  const nodesOfEq = new Map(), eqAtNode = new Map();
  for (const t of terminals) {
    if (!t.equipment || !t.node || !equipmentIds.has(t.equipment)) continue;
    if (!nodesOfEq.has(t.equipment)) nodesOfEq.set(t.equipment, new Set());
    nodesOfEq.get(t.equipment).add(t.node);
    if (!eqAtNode.has(t.node)) eqAtNode.set(t.node, new Set());
    eqAtNode.get(t.node).add(t.equipment);
  }
  const eqById = new Map(equipment.map((e) => [e.mrid, e]));
  const subOfFeeder = new Map(feeders.map((f) => [f.mrid, f.substation]));
  const feederOfNode = new Map(nodes.map((n) => [n.mrid, n.feeder]));
  for (const e of equipment) {
    if (e.feeder || e.assetClass === 'energy_source') continue;
    const sides = [];
    for (const n of nodesOfEq.get(e.mrid) || []) {
      const fs = [feederOfNode.get(n), ...[...(eqAtNode.get(n) || [])].filter((o) => o !== e.mrid).map((o) => eqById.get(o).feeder)].filter(Boolean);
      if (fs.length) sides.push({ node: n, feeders: [...new Set(fs)] });
    }
    const subs = new Set(sides.flatMap((x) => x.feeders).map((f) => subOfFeeder.get(f)).filter(Boolean));
    if (sides.length >= 2 && subs.size === 1) {
      e.substation = [...subs][0];
      e.attrs.derived = { ...(e.attrs.derived || {}), substation: { mrid: e.substation, method: 'connectivity', feedersOnSides: sides.map((x) => x.feeders) } };
    } else if (qualifyFeeders && subIds.size === 1) {
      // A file imported per substation (Haridwar) holds one substation: equipment without a feeder (the 33/11 kV power
      // transformers, capacitor banks) belongs to it by the file it came from (import scope), never by a guess from
      // connectivity. Recorded as method 'import-scope'.
      e.substation = [...subIds][0];
      e.attrs.derived = { ...(e.attrs.derived || {}), substation: { mrid: e.substation, method: 'import-scope', feedersOnSides: sides.map((x) => x.feeders) } };
    } else if (e.assetClass) {
      warn(`${e.cls} ${e.mrid} has no feeder and its substation could not be derived from connectivity (${sides.length} side(s) with feeders, ${subs.size} substation(s))`);
    }
  }

  // ---- import checks: reported (counts, warnings, import_runs.counts.guards), never refused ----
  // A switch with a dead-end node: one of its sides is a node with nothing else on it (or it has fewer than two
  // distinct nodes), so it switches nothing in the graph. An EnergySource with no other equipment on any of its nodes
  // is not connected. A transformer with no feeder is linked to its substation through connectivity when it can be.
  const SWITCH_CLASSES = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse', 'DMSSectionalizer', 'Disconnector', 'Switch', 'Recloser', 'Sectionaliser', 'Jumper']);
  const containerSub = (e) => { const c = e.attrs['cim:Equipment.EquipmentContainer']?.resource; return c && subIds.has(c) ? c : null; };
  // for the per-substation report only: a file with one substation reports every unlinked row under it (no data is changed)
  const onlySub = subIds.size === 1 ? [...subIds][0] : null;
  const subOfEq = (e) => (e.feeder ? subOfFeeder.get(e.feeder) : null) || e.substation || containerSub(e) || onlySub || '(none)';
  const others = (e, n) => [...(eqAtNode.get(n) || [])].filter((o) => o !== e.mrid).length;
  const group = (list, extra = () => ({})) => {
    const bySubstation = {}, byClass = {};
    for (const e of list) { const k = subOfEq(e); bySubstation[k] = (bySubstation[k] || 0) + 1; byClass[e.cls] = (byClass[e.cls] || 0) + 1; }
    return { total: list.length, bySubstation, byClass, items: list.slice(0, 50).map((e) => ({ mrid: e.mrid, cls: e.cls, substation: subOfEq(e), ...extra(e) })), truncated: list.length > 50 };
  };
  const deadEndSwitches = equipment.filter((e) => SWITCH_CLASSES.has(e.cls)).filter((e) => {
    const ns = [...(nodesOfEq.get(e.mrid) || [])];
    return ns.length < 2 || ns.some((n) => others(e, n) === 0);
  });
  const sourcesNotConnected = equipment.filter((e) => e.cls === 'EnergySource' && ![...(nodesOfEq.get(e.mrid) || [])].some((n) => others(e, n) > 0));
  const txNoFeeder = equipment.filter((e) => e.cls === 'PowerTransformer' && !e.feeder);
  const guards = {
    switchesWithDeadEndNode: group(deadEndSwitches),
    energySourcesNotConnected: group(sourcesNotConnected),
    transformersWithoutFeeder: { ...group(txNoFeeder, (e) => ({ substationDerived: !!e.substation })), substationDerived: txNoFeeder.filter((e) => e.substation).length },
  };
  if (deadEndSwitches.length) warn(`check: ${deadEndSwitches.length} switch(es) have a dead-end node (${Object.entries(guards.switchesWithDeadEndNode.byClass).map(([k, v]) => `${v} ${k}`).join(', ')}); they switch nothing in the graph`);
  if (sourcesNotConnected.length) warn(`check: ${sourcesNotConnected.length} EnergySource(s) not connected to any other equipment (${sourcesNotConnected.map((e) => e.mrid).join(', ')})`);
  if (txNoFeeder.length) warn(`check: ${txNoFeeder.length} transformer(s) without a feeder, ${guards.transformersWithoutFeeder.substationDerived} linked to their substation (connectivity, or the file's own substation by import scope)`);

  // ---- usage points and service locations ----
  const slEls = byTag(elements, 'cim:ServiceLocation');
  const slFeeder = new Map(slEls.map((s) => { const c = refOf(s, 'ServiceLocation.EquipmentContainer'); return [s.id, c && feederIds.has(c) ? fq(c) : null]; }));
  const usagePoints = [];
  for (const u of byTag(elements, 'cim:UsagePoint')) {
    const sl = refOf(u, 'UsagePoint.ServiceLocation') ?? null;
    usagePoints.push({
      mrid: u.id, kind: 'usage_point', name: get(u, 'IdentifiedObject.name') || null, serviceLocation: sl,
      feeder: sl ? slFeeder.get(sl) ?? null : null, phaseCode: get(u, 'UsagePoint.phaseCode') ?? null,
      consumerType: get(u, 'UsagePoint.consumerType') ?? null, wkt: wkt(u.id), attrs: u.attrs,
    });
  }
  for (const s of slEls) {
    usagePoints.push({
      mrid: s.id, kind: 'service_location', name: get(s, 'IdentifiedObject.name') || null, serviceLocation: s.id,
      feeder: slFeeder.get(s.id), phaseCode: get(s, 'ServiceLocation.phases') ?? null, consumerType: null, wkt: wkt(s.id), attrs: s.attrs,
    });
  }

  // ---- protection assets: not in this file; counted so a future file is noticed ----
  const protection = Object.keys(PROTECTION_TAGS).reduce((n, t) => n + byTag(elements, t).length, 0);
  if (protection) warn(`${protection} protection asset(s) in the file are not imported by this importer`);

  // ---- report numbers ----
  const byClass = {};
  for (const e of equipment) { const k = e.assetClass ?? `unclassified:${e.cls}`; byClass[k] = (byClass[k] || 0) + 1; }
  const equipmentNoFeeder = equipment.filter((e) => !e.feeder).map((e) => ({ mrid: e.mrid, cls: e.cls, name: e.name }));
  const counts = {
    substations: substations.length, feeders: feeders.length, connectivityNodes: nodes.length, terminals: terminals.length,
    equipment: equipment.length, usagePointRows: usagePoints.length,
    equipmentByClass: byClass,
    withGeometry: {
      substations: substations.filter((s) => s.wkt).length, equipment: equipment.filter((e) => e.wkt).length,
      equipmentPath: equipment.filter((e) => e.pathWkt).length, connectivityNodes: nodes.filter((n) => n.wkt).length,
      usagePoints: usagePoints.filter((u) => u.wkt).length,
    },
    equipmentWithoutGeometry: equipment.filter((e) => !e.wkt).length,
    equipmentWithoutFeeder: equipmentNoFeeder.length,
    equipmentSubstationDerived: equipment.filter((e) => e.substation).length,
    guards,
  };
  return { crs, crsOverridden: overridden, bbox, substations, feeders, nodes, equipment, terminals, usagePoints, equipmentNoFeeder, counts, warnings };
}

// ---------- database ----------
const TABLES_OF_REGION = ['substations', 'feeders', 'connectivity_nodes', 'terminals', 'conducting_equipment', 'usage_points'];

async function assertSchema(cx) {
  const r = await cx.one(`SELECT to_regclass('network.import_runs') IS NOT NULL AS runs, to_regclass('network.conducting_equipment') IS NOT NULL AS ce,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='network' AND table_name='conducting_equipment' AND column_name='region') AS region,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='network' AND table_name='conducting_equipment' AND column_name='import_scope') AS scope,
    to_regclass('network.source_designations') IS NOT NULL AS designations`);
  if (!r.ce) throw new CimImportError('network.* schema not found: apply db/migrations/network_topology_schema.sql first');
  if (!r.runs || !r.region) throw new CimImportError('apply db/migrations/network_cim_import.sql first (region columns, usage_points, import_runs)');
  if (!r.scope || !r.designations) throw new CimImportError('apply db/migrations/network_haridwar_cim.sql first (is_superseded, import_scope, source_designations)');
}

// Regions that are imported file by file: each file owns only its own substation(s), so another file adds to the
// region and a re-import replaces only that file's rows. A new file never deletes another file's data.
export const SCOPED_REGIONS = ['haridwar', 'dehradun'];
export const scopeOf = (model) => [...new Set(model.substations.map((s) => s.mrid))].sort().join('|') || null;

const J = (rows) => JSON.stringify(rows);
const GEOG = (c) => `CASE WHEN r.${c} IS NULL THEN NULL ELSE ST_GeogFromText(r.${c}) END`;

/** Writes a built model for `region` in one transaction. */
export async function writeModel(model, { fileName, sha256, region = REGION } = {}) {
  return db.tx(async (t) => {
    await assertSchema(t);
    const scoped = SCOPED_REGIONS.includes(region);
    const scope = scoped ? scopeOf(model) : null;
    if (scoped && !scope) throw new ImportRefused('this file has no Substation, so it cannot be placed in the region; nothing was written');
    if (scoped) { // rows written by the old whole-region import have no scope; they must be handed over first, or they could never be replaced
      const legacy = await t.one(`SELECT (SELECT count(*) FROM network.conducting_equipment WHERE region = $1 AND import_scope IS NULL AND NOT is_superseded)::int AS n`, [region]);
      if (legacy.n) throw new ImportRefused(`${region} has ${legacy.n} live rows without an import scope (written by the old whole-region import). Apply db/migrations/network_dehradun_scoped.sql first; nothing was written`);
    }
    // A connectivity node can be a point shared by two substations (a tie). The first file that wrote it keeps it; this file's
    // terminals attach to it, but it is neither rewritten nor taken over.
    const sharedNodes = new Set();
    if (scoped && model.nodes.length) {
      const rows = await t.any(`SELECT cim_mrid FROM network.connectivity_nodes WHERE cim_mrid = ANY($1) AND region = $2 AND import_scope IS DISTINCT FROM $3 AND NOT is_superseded`, [model.nodes.map((r) => r.mrid), region, scope]);
      for (const r of rows) sharedNodes.add(r.cim_mrid);
    }
    const ownNodes = model.nodes.filter((r) => !sharedNodes.has(r.mrid));
    const ids = {
      substations: model.substations.map((r) => r.mrid), feeders: model.feeders.map((r) => r.mrid),
      connectivity_nodes: ownNodes.map((r) => r.mrid), terminals: model.terminals.map((r) => r.mrid),
      conducting_equipment: model.equipment.map((r) => r.mrid), usage_points: model.usagePoints.map((r) => r.mrid),
    };
    // a file mRID that already belongs to another region is never taken over
    for (const tb of TABLES_OF_REGION) {
      const clash = await t.any(`SELECT cim_mrid, region FROM network.${tb} WHERE cim_mrid = ANY($1) AND region <> $2 LIMIT 5`, [ids[tb], region]);
      if (clash.length) throw new ImportRefused(`network.${tb}: mRID(s) of this file already belong to another region (e.g. ${clash.map((c) => `${c.cim_mrid}=${c.region}`).join(', ')}); refusing to take them over`);
    }
    if (scoped) { // rows of another file in this region are never taken over (the other substation keeps its rows)
      for (const tb of TABLES_OF_REGION) {
        const clash = await t.any(`SELECT cim_mrid FROM network.${tb} WHERE cim_mrid = ANY($1) AND region = $2 AND import_scope IS DISTINCT FROM $3 AND NOT is_superseded LIMIT 5`, [ids[tb], region, scope]);
        if (clash.length) throw new ImportRefused(`network.${tb}: mRID(s) of this file already belong to another substation file of ${region} (e.g. ${clash.map((c) => c.cim_mrid).join(', ')}); refusing to take them over`);
      }
    }
    const inserted = {}, deleted = {};
    const upsert = async (tb, sql, rows) => {
      const res = await t.any(`${sql} RETURNING (xmax = 0) AS ins`, [J(rows)]);
      inserted[tb] = res.filter((x) => x.ins).length;
    };

    await upsert('substations', `
      INSERT INTO network.substations (cim_mrid, name, code, geog, raw_attrs, region)
      SELECT r.mrid, r.name, r.code, ${GEOG('wkt')}, r.attrs, '${region}'
      FROM jsonb_to_recordset($1::jsonb) AS r(mrid text, name text, code text, wkt text, attrs jsonb)
      ON CONFLICT (cim_mrid) DO UPDATE SET name=EXCLUDED.name, code=EXCLUDED.code, geog=EXCLUDED.geog, raw_attrs=EXCLUDED.raw_attrs, region=EXCLUDED.region`, model.substations);
    await upsert('feeders', `
      INSERT INTO network.feeders (cim_mrid, name, code, substation_id, raw_attrs, region)
      SELECT r.mrid, r.name, r.code, s.id, r.attrs, '${region}'
      FROM jsonb_to_recordset($1::jsonb) AS r(mrid text, name text, code text, substation text, attrs jsonb)
      LEFT JOIN network.substations s ON s.cim_mrid = r.substation
      ON CONFLICT (cim_mrid) DO UPDATE SET name=EXCLUDED.name, code=EXCLUDED.code, substation_id=EXCLUDED.substation_id, raw_attrs=EXCLUDED.raw_attrs, region=EXCLUDED.region`, model.feeders);
    await upsert('connectivity_nodes', `
      INSERT INTO network.connectivity_nodes (cim_mrid, feeder_id, geog, region)
      SELECT r.mrid, f.id, ${GEOG('wkt')}, '${region}'
      FROM jsonb_to_recordset($1::jsonb) AS r(mrid text, feeder text, wkt text)
      LEFT JOIN network.feeders f ON f.cim_mrid = r.feeder
      ON CONFLICT (cim_mrid) DO UPDATE SET feeder_id=EXCLUDED.feeder_id, geog=EXCLUDED.geog, region=EXCLUDED.region`, ownNodes);
    await upsert('conducting_equipment', `
      INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, feeder_id, geog, path_geog, raw_attrs, region,
        asset_class, rated_voltage_v, rated_s, secondary_voltage_v, length_m, underground, normal_open, substation_id)
      SELECT r.mrid, r.cls, r.name, f.id, ${GEOG('wkt')}, ${GEOG('"pathWkt"')}, r.attrs, '${region}',
        r."assetClass", r."ratedVoltageV", r."ratedS", r."secondaryVoltageV", r."lengthM", r.underground, r."normalOpen", su.id
      FROM jsonb_to_recordset($1::jsonb) AS r(mrid text, cls text, name text, feeder text, wkt text, "pathWkt" text, attrs jsonb,
        "assetClass" text, "ratedVoltageV" numeric, "ratedS" numeric, "secondaryVoltageV" numeric, "lengthM" numeric, underground boolean, "normalOpen" boolean, substation text)
      LEFT JOIN network.feeders f ON f.cim_mrid = r.feeder
      LEFT JOIN network.substations su ON su.cim_mrid = r.substation
      ON CONFLICT (cim_mrid) DO UPDATE SET cim_class=EXCLUDED.cim_class, name=EXCLUDED.name, feeder_id=EXCLUDED.feeder_id, geog=EXCLUDED.geog,
        path_geog=EXCLUDED.path_geog, raw_attrs=EXCLUDED.raw_attrs, region=EXCLUDED.region, asset_class=EXCLUDED.asset_class,
        rated_voltage_v=EXCLUDED.rated_voltage_v, rated_s=EXCLUDED.rated_s, secondary_voltage_v=EXCLUDED.secondary_voltage_v,
        length_m=EXCLUDED.length_m, underground=EXCLUDED.underground, normal_open=EXCLUDED.normal_open, substation_id=EXCLUDED.substation_id`, model.equipment);
    await upsert('terminals', `
      INSERT INTO network.terminals (cim_mrid, equipment_id, connectivity_node_id, sequence_number, region)
      SELECT r.mrid, e.id, n.id, r.seq, '${region}'
      FROM jsonb_to_recordset($1::jsonb) AS r(mrid text, equipment text, node text, seq int)
      LEFT JOIN network.conducting_equipment e ON e.cim_mrid = r.equipment
      LEFT JOIN network.connectivity_nodes n ON n.cim_mrid = r.node
      ON CONFLICT (cim_mrid) DO UPDATE SET equipment_id=EXCLUDED.equipment_id, connectivity_node_id=EXCLUDED.connectivity_node_id,
        sequence_number=EXCLUDED.sequence_number, region=EXCLUDED.region`, model.terminals);
    await upsert('usage_points', `
      INSERT INTO network.usage_points (cim_mrid, region, kind, name, service_location_mrid, feeder_id, phase_code, consumer_type, geog, raw_attrs)
      SELECT r.mrid, '${region}', r.kind, r.name, r."serviceLocation", f.id, r."phaseCode", r."consumerType", ${GEOG('wkt')}, r.attrs
      FROM jsonb_to_recordset($1::jsonb) AS r(mrid text, kind text, name text, "serviceLocation" text, feeder text, "phaseCode" text, "consumerType" text, wkt text, attrs jsonb)
      LEFT JOIN network.feeders f ON f.cim_mrid = r.feeder
      ON CONFLICT (cim_mrid) DO UPDATE SET region=EXCLUDED.region, kind=EXCLUDED.kind, name=EXCLUDED.name, service_location_mrid=EXCLUDED.service_location_mrid,
        feeder_id=EXCLUDED.feeder_id, phase_code=EXCLUDED.phase_code, consumer_type=EXCLUDED.consumer_type, geog=EXCLUDED.geog, raw_attrs=EXCLUDED.raw_attrs`, model.usagePoints);

    // mark every row of this file: live (not superseded) and owned by this file's scope (NULL for a region that is final per file)
    for (const tb of TABLES_OF_REGION) await t.none(`UPDATE network.${tb} SET is_superseded = false, import_scope = $2 WHERE cim_mrid = ANY($1)`, [ids[tb], scope]);

    // Stale equipment that something still points at by foreign key would make the delete fail half way: say so first,
    // with names, and write nothing (the whole transaction is rolled back).
    const refs = await t.any(`
      SELECT 'incidents ' || i.id AS dependent, e.cim_mrid AS equipment
        FROM network.conducting_equipment e JOIN incidents i ON i.tripped_equipment_id = e.id
        WHERE to_regclass('public.incidents') IS NOT NULL AND e.region = $1 AND ($3::text IS NULL OR e.import_scope = $3) AND NOT (e.cim_mrid = ANY($2))
      UNION ALL
      SELECT 'protection_asset ' || p.cim_mrid, e.cim_mrid
        FROM network.protection_assets p JOIN network.conducting_equipment e ON e.id = p.equipment_id
        WHERE e.region = $1 AND ($3::text IS NULL OR e.import_scope = $3) AND NOT (e.cim_mrid = ANY($2))
      UNION ALL
      SELECT 'protection_asset ' || p.cim_mrid, e.cim_mrid
        FROM network.protection_assets p JOIN network.terminals x ON x.id = p.terminal_id
        JOIN network.conducting_equipment e ON e.id = x.equipment_id
        WHERE x.region = $1 AND ($3::text IS NULL OR e.import_scope = $3) AND NOT (e.cim_mrid = ANY($2))
      ORDER BY 1 LIMIT 20`, [region, ids.conducting_equipment, scope]).catch((e) => { if (e.code === '42P01') return []; throw e; });
    if (refs.length) throw new ImportRefused(`refused: equipment that is not in this file is still referenced (${refs.map((r) => `${r.dependent} -> ${r.equipment}`).join('; ')}); nothing was written`);

    // the file is final: rows of THIS region (for a file-by-file region: of THIS file's substation only) that are not in it go, children first; superseded survey rows have no scope and are never matched
    for (const tb of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) {
      deleted[tb] = (await t.result(`DELETE FROM network.${tb} WHERE region = $1 AND ($3::text IS NULL OR import_scope = $3) AND NOT (cim_mrid = ANY($2))`, [region, ids[tb], scope])).rowCount;
    }

    // the source busbar of each substation this file loaded: auto-default (nearest), flagged for operator confirmation
    const sources = await designateDefaultSources(t, region, { scope });
    const counts = { ...model.counts, inserted, deleted, sources, sharedNodes: [...sharedNodes] };
    const run = await t.one(
      `INSERT INTO network.import_runs (region, file_name, sha256, declared_crs, crs_overridden, bbox, counts, warnings, scope)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, imported_at`,
      [region, fileName, sha256, model.crs, model.crsOverridden, model.bbox, counts, J(model.warnings), scope]);
    return { runId: run.id, importedAt: run.imported_at, counts, inserted, deleted, sources };
  });
}

export function requireExplicitDatabase() {
  const u = process.env.DATABASE_URL;
  if (!u) throw new CimImportError('DATABASE_URL is not set. Set it explicitly to the target database; there is no default.');
  try { const p = new URL(u); return `${p.hostname}:${p.port || '5432'}${p.pathname}`; } catch { throw new CimImportError('DATABASE_URL is not a valid URL'); }
}

/** Feeders of the region stored with their original (unqualified) id, as '<substation mRID>|<id>'. */
async function existingBareFeeders(region) {
  const rows = await db.any(`SELECT f.cim_mrid, s.cim_mrid AS sub FROM network.feeders f LEFT JOIN network.substations s ON s.id = f.substation_id
    WHERE f.region = $1 AND NOT f.is_superseded AND f.cim_mrid NOT LIKE '%:%'`, [region]).catch(() => []);
  return new Set(rows.map((r) => `${r.sub ?? ''}|${r.cim_mrid}`));
}

export async function importCim(path, { epsgOverride = null, region = REGION } = {}) {
  const target = requireExplicitDatabase();
  const buf = readFileSync(path);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const keepBare = SCOPED_REGIONS.includes(region) ? await existingBareFeeders(region) : null;
  const model = buildModel(parseCimText(buf.toString('utf8')), { epsgOverride, qualifyFeeders: SCOPED_REGIONS.includes(region), keepBare });
  const res = await writeModel(model, { fileName: basename(path), sha256, region });
  // feeder_identity / substation_identity are a cache of the network names (SCADA tags, complaints and incidents are
  // resolved through them). They were only rebuilt at the next app start, so after an import an alias such as the
  // feeder's code still pointed at the old feeder name and no substation. Rebuild them now, from the imported rows
  // (data only, its own transaction; skipped on a database that has no identity tables).
  const hasIdentity = (await db.one("SELECT to_regclass('public.feeder_identity') IS NOT NULL AS ok")).ok;
  const identity = hasIdentity ? await refreshNetworkIdentity() : null;
  return { target, sha256, crs: model.crs, bbox: model.bbox, warnings: model.warnings, equipmentNoFeeder: model.equipmentNoFeeder, identity, ...res };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--epsg');
  const epsgOverride = i >= 0 ? Number(args.splice(i, 2)[1]) : null;
  const ri = args.indexOf('--region');
  const region = ri >= 0 ? args.splice(ri, 2)[1] : REGION;
  const path = args[0];
  if (!path || (i >= 0 && !Number.isInteger(epsgOverride))) {
    console.error('usage: DATABASE_URL=<db> node src/infra/importCimNetwork.js <path-to-cim.xml> [--epsg <code>] [--region dehradun|haridwar]');
    process.exit(1);
  }
  try {
    const r = await importCim(path, { epsgOverride, region });
    console.log(`[importCimNetwork] target ${r.target}`);
    console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  } catch (e) {
    console.error(`[importCimNetwork] ${e.message}`);
    process.exit(e instanceof CimImportError || e instanceof ImportRefused ? 2 : 1);
  }
}
