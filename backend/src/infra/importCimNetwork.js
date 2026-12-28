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
import { XMLParser, XMLValidator } from 'fast-xml-parser';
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
const MB = 1024 * 1024;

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
  'md:FullModel', // the header of a CIM file: who made it and when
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
export function resolveCrs(elements, rawPoints, { epsgOverride = null, bounds = REGION_BOUNDS, fallbackEpsg = null, allowNoPoints = false } = {}) {
  const declared = declaredCrs(elements);
  // A survey part file may leave the declaration out: the region's earlier files declared it (fallbackEpsg). It is still
  // proven by the bounding-box check below, exactly like a declared one.
  const epsg = epsgOverride ?? declared?.epsg ?? fallbackEpsg ?? null;
  if (epsg == null) throw new CimImportError('the file declares no coordinate system (no Diagram "CoordinateSystem_EPSG_<code>") and no earlier file of this region did; pass --epsg <code> to set one explicitly');
  const convert = converterFor(epsg);
  const inherited = epsgOverride == null && declared == null;
  if (!rawPoints.length) {
    if (allowNoPoints) return { crs: `EPSG:${epsg}${inherited ? ' (from earlier files)' : ''}`, overridden: epsgOverride != null && epsgOverride !== declared?.epsg, bbox: null, convert, inherited };
    throw new CimImportError('the file has no diagram points, so the coordinate system cannot be proven');
  }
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
    crs: `EPSG:${epsg}${declared && declared.epsg === epsg && declared.name ? ` (${declared.name})` : inherited ? ' (from earlier files)' : ''}`,
    overridden: epsgOverride != null && epsgOverride !== declared?.epsg,
    bbox: { minLon: round(box.minLon), maxLon: round(box.maxLon), minLat: round(box.minLat), maxLat: round(box.maxLat) },
    convert, inherited,
  };
}

// ---------- model ----------
/**
 * Pure: elements -> rows ready to write. No database. Throws CimImportError when
 * the coordinate system cannot be proven.
 */
// external: what a survey part file may point at without defining it, because an earlier file of the same substation
// loaded it (see resolvePart): { feeders: Map(id in the file -> { mrid as stored, substation }), substations: Set,
// scopeSubstation: the one substation of the part's scope, or null }. Empty for a whole file.
// partial: the file is a delta; what it points at is mostly in the live network, so the warnings that look only inside the
// file (dead-end switches, unconnected sources, terminals of equipment it lacks) would be false and are left out.
const NO_EXTERNAL = { feeders: new Map(), substations: new Set(), scopeSubstation: null };
export function buildModel(elements, { epsgOverride = null, bounds = REGION_BOUNDS, qualifyFeeders = false, keepBare = null, fallbackEpsg = null, allowNoPoints = false, external = NO_EXTERNAL, partial = false } = {}) {
  const ext = { ...NO_EXTERNAL, ...external };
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
  const { crs, overridden, bbox, convert } = resolveCrs(elements, raw, { epsgOverride, bounds, fallbackEpsg, allowNoPoints });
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
  const isSub = (sb) => !!sb && (subIds.has(sb) || ext.substations.has(sb)); // in this file, or loaded by an earlier part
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
  const feederSub = new Map(feederEls.map((f) => { const sb = refOf(f, 'EquipmentContainer.BelongsToEquipmentContainer'); return [f.id, isSub(sb) ? sb : null]; }));
  // keepBare: '<substation>|<id>' pairs already stored unqualified for that same substation (Dehradun, imported before files were
  // added one by one): they keep their id, so SCADA tags, aliases and incidents that point at them stay valid.
  const needsQualifier = (id) => qualifyFeeders && !!feederSub.get(id) && !String(id).startsWith(`${feederSub.get(id)}-`) && !(keepBare?.has(`${feederSub.get(id)}|${id}`) || keepBare?.has(`|${id}`));
  const fq = (id) => (id && needsQualifier(id) ? `${feederSub.get(id)}:${id}` : id);
  const feeders = feederEls.map((f) => {
    const sub = refOf(f, 'EquipmentContainer.BelongsToEquipmentContainer');
    if (!isSub(sub)) warn(`feeder ${f.id} has no substation (BelongsToEquipmentContainer ${sub ?? 'missing'})`);
    return {
      mrid: fq(f.id), name: get(f, 'IdentifiedObject.name') || null,
      code: get(f, 'IdentifiedObject.localName') || get(f, 'IdentifiedObject.aliasName') || fq(f.id),
      substation: isSub(sub) ? sub : null, attrs: fq(f.id) !== f.id ? { ...f.attrs, 'oms:originalMrid': f.id } : f.attrs,
    };
  });
  // a feeder of this file, else one an earlier part of the same substation loaded (stored id), else none
  const feederRef = (id) => (!id ? null : feederIds.has(id) ? fq(id) : ext.feeders.get(id)?.mrid ?? null);
  const feederOf = (e) => feederRef(refOf(e, 'Equipment.Feeder')) || feederRef(refOf(e, 'Equipment.EquipmentContainer'));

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
    return { mrid: n.id, feeder: feederRef(c), wkt: wkt(n.id) };
  });
  const terminals = byTag(elements, 'cim:Terminal').map((t) => ({
    mrid: t.id, equipment: refOf(t, 'Terminal.ConductingEquipment') ?? null,
    node: refOf(t, 'Terminal.ConnectivityNode') ?? null, seq: num(get(t, 'ACDCTerminal.sequenceNumber')),
  }));
  const orphanT = terminals.filter((t) => !t.equipment || !equipmentIds.has(t.equipment)).length;
  if (orphanT && !partial) warn(`${orphanT} terminal(s) point at something that is not imported equipment`);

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
  const subOfFeeder = new Map([...[...ext.feeders.values()].map((f) => [f.mrid, f.substation]), ...feeders.map((f) => [f.mrid, f.substation])]);
  const feederOfNode = new Map(nodes.map((n) => [n.mrid, n.feeder]));
  // Worked out once per node and once per mRID, however many items share it. The item itself adds nothing: it has no feeder.
  const once = (fn) => { const known = new Map(); return (k) => { if (!known.has(k)) known.set(k, fn(k)); return known.get(k); }; };
  const feedersAt = once((n) => [...new Set([feederOfNode.get(n), ...[...eqAtNode.get(n)].map((o) => eqById.get(o).feeder)].filter(Boolean))]);
  const subsAt = once((n) => [...new Set(feedersAt(n).map((f) => subOfFeeder.get(f)).filter(Boolean))]);
  const reach = once((mrid) => {
    const ns = [...(nodesOfEq.get(mrid) || [])];
    return { sides: ns.map(feedersAt).filter((fs) => fs.length), subs: new Set(ns.flatMap(subsAt)) };
  });
  for (const e of equipment) {
    if (e.feeder || e.assetClass === 'energy_source') continue;
    const { sides, subs } = reach(e.mrid);
    if (sides.length >= 2 && subs.size === 1) {
      e.substation = [...subs][0];
      e.attrs.derived = { ...(e.attrs.derived || {}), substation: { mrid: e.substation, method: 'connectivity', feedersOnSides: sides } };
    } else if (qualifyFeeders && (subIds.size === 1 || (subIds.size === 0 && ext.scopeSubstation))) {
      // A file imported per substation (Haridwar) holds one substation: equipment without a feeder (the 33/11 kV power
      // transformers, capacitor banks) belongs to it by the file it came from (import scope), never by a guess from
      // connectivity. Recorded as method 'import-scope'. A survey part without a Substation of its own belongs to the
      // substation its part was resolved to (resolvePart).
      e.substation = subIds.size === 1 ? [...subIds][0] : ext.scopeSubstation;
      e.attrs.derived = { ...(e.attrs.derived || {}), substation: { mrid: e.substation, method: 'import-scope', feedersOnSides: sides } };
    } else if (e.assetClass) {
      warn(`${e.cls} ${e.mrid} has no feeder and its substation could not be derived from connectivity (${sides.length} side(s) with feeders, ${subs.size} substation(s))`);
    }
  }

  // ---- import checks: reported (counts, warnings, import_runs.counts.guards), never refused ----
  // A switch with a dead-end node: one of its sides is a node with nothing else on it (or it has fewer than two
  // distinct nodes), so it switches nothing in the graph. An EnergySource with no other equipment on any of its nodes
  // is not connected. A transformer with no feeder is linked to its substation through connectivity when it can be.
  const SWITCH_CLASSES = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse', 'DMSSectionalizer', 'Disconnector', 'Switch', 'Recloser', 'Sectionaliser', 'Jumper']);
  const containerSub = (e) => { const c = e.attrs['cim:Equipment.EquipmentContainer']?.resource; return isSub(c) ? c : null; };
  // for the per-substation report only: a file with one substation reports every unlinked row under it (no data is changed)
  const onlySub = subIds.size === 1 ? [...subIds][0] : subIds.size === 0 ? ext.scopeSubstation : null;
  const subOfEq = (e) => (e.feeder ? subOfFeeder.get(e.feeder) : null) || e.substation || containerSub(e) || onlySub || '(none)';
  const alone = (n) => eqAtNode.get(n).size === 1; // nothing on the node but the item it was found through
  const deadEnd = once((mrid) => { const ns = [...(nodesOfEq.get(mrid) || [])]; return ns.length < 2 || ns.some(alone); });
  const connected = once((mrid) => [...(nodesOfEq.get(mrid) || [])].some((n) => !alone(n)));
  const group = (list, extra = () => ({})) => {
    const bySubstation = {}, byClass = {};
    for (const e of list) { const k = subOfEq(e); bySubstation[k] = (bySubstation[k] || 0) + 1; byClass[e.cls] = (byClass[e.cls] || 0) + 1; }
    return { total: list.length, bySubstation, byClass, items: list.slice(0, 50).map((e) => ({ mrid: e.mrid, cls: e.cls, substation: subOfEq(e), ...extra(e) })), truncated: list.length > 50 };
  };
  const deadEndSwitches = equipment.filter((e) => SWITCH_CLASSES.has(e.cls) && deadEnd(e.mrid));
  const sourcesNotConnected = equipment.filter((e) => e.cls === 'EnergySource' && !connected(e.mrid));
  const txNoFeeder = equipment.filter((e) => e.cls === 'PowerTransformer' && !e.feeder);
  const guards = {
    switchesWithDeadEndNode: group(deadEndSwitches),
    energySourcesNotConnected: group(sourcesNotConnected),
    transformersWithoutFeeder: { ...group(txNoFeeder, (e) => ({ substationDerived: !!e.substation })), substationDerived: txNoFeeder.filter((e) => e.substation).length },
  };
  if (deadEndSwitches.length && !partial) warn(`check: ${deadEndSwitches.length} switch(es) have a dead-end node (${Object.entries(guards.switchesWithDeadEndNode.byClass).map(([k, v]) => `${v} ${k}`).join(', ')}); they switch nothing in the graph`);
  if (sourcesNotConnected.length && !partial) warn(`check: ${sourcesNotConnected.length} EnergySource(s) not connected to any other equipment (${sourcesNotConnected.map((e) => e.mrid).join(', ')})`);
  if (txNoFeeder.length) warn(`check: ${txNoFeeder.length} transformer(s) without a feeder, ${guards.transformersWithoutFeeder.substationDerived} linked to their substation (connectivity, or the file's own substation by import scope)`);

  // ---- usage points and service locations ----
  const slEls = byTag(elements, 'cim:ServiceLocation');
  const slFeeder = new Map(slEls.map((s) => [s.id, feederRef(refOf(s, 'ServiceLocation.EquipmentContainer'))]));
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

// Every writer of the network tables (this importer, removeNetworkRows, an approved upload, the identity refresh) takes this
// lock first in its transaction, so two of them never interleave. It is held until commit or rollback.
export const lockNetwork = (cx) => cx.any('SELECT pg_advisory_xact_lock(41020, 1)');

export async function assertSchema(cx) {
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
/**
 * Rows as JSON texts, one per statement. Postgres unpacks each from one value and needs about 6 KB per row and ten times
 * the text, so a batch ends at `max` rows or at 8 MB of text (a single larger row goes alone).
 */
export function* jsonBatches(rows, max = 5000) {
  let batch = [], bytes = 0;
  for (const r of rows) {
    const s = JSON.stringify(r), n = Buffer.byteLength(s);
    if (batch.length && (batch.length === max || bytes + n > 8 * MB)) { yield `[${batch.join(',')}]`; batch = []; bytes = 0; }
    batch.push(s); bytes += n;
  }
  if (batch.length) yield `[${batch.join(',')}]`;
}
export const GEOG = (c) => `CASE WHEN r.${c} IS NULL THEN NULL ELSE ST_GeogFromText(r.${c}) END`;
// The model rows as records, one definition for writing them and for comparing them (cimCompare.js).
export const RECORD = {
  substations: 'mrid text, name text, code text, wkt text, attrs jsonb',
  feeders: 'mrid text, name text, code text, substation text, attrs jsonb',
  connectivity_nodes: 'mrid text, feeder text, wkt text',
  conducting_equipment: `mrid text, cls text, name text, feeder text, wkt text, "pathWkt" text, attrs jsonb,
        "assetClass" text, "ratedVoltageV" numeric, "ratedS" numeric, "secondaryVoltageV" numeric, "lengthM" numeric, underground boolean, "normalOpen" boolean, substation text`,
  terminals: 'mrid text, equipment text, node text, seq int',
  usage_points: 'mrid text, kind text, name text, "serviceLocation" text, feeder text, "phaseCode" text, "consumerType" text, wkt text, attrs jsonb',
};

/** Rows written by the old whole-region import have no scope; they must be handed over first, or they could never be replaced. */
export async function assertScopedRegion(cx, region) {
  const legacy = await cx.one(`SELECT (SELECT count(*) FROM network.conducting_equipment WHERE region = $1 AND import_scope IS NULL AND NOT is_superseded)::int AS n`, [region]);
  if (legacy.n) throw new ImportRefused(`${region} has ${legacy.n} live rows without an import scope (written by the old whole-region import). Apply db/migrations/network_dehradun_scoped.sql first; nothing was written`);
}

/**
 * Which rows of the model this import may write, checked against what other files and regions own. Shared by writeModel and
 * the comparison (cimCompare.js), so both refuse exactly the same files. Reads only. Returns { sharedNodes, ownNodes, ids }
 * (ids: the mRIDs to write, per table); throws ImportRefused on a clash.
 */
export async function modelOwnership(cx, model, { region, scope }) {
  const scoped = SCOPED_REGIONS.includes(region);
  // A connectivity node can be a point shared by two substations (a tie). The first file that wrote it keeps it; this file's
  // terminals attach to it, but it is neither rewritten nor taken over.
  const sharedNodes = new Set();
  if (scoped && model.nodes.length) {
    const rows = await cx.any(`SELECT cim_mrid FROM network.connectivity_nodes WHERE cim_mrid = ANY($1) AND region = $2 AND import_scope IS DISTINCT FROM $3 AND NOT is_superseded`, [model.nodes.map((r) => r.mrid), region, scope]);
    for (const r of rows) sharedNodes.add(r.cim_mrid);
  }
  const ownNodes = model.nodes.filter((r) => !sharedNodes.has(r.mrid));
  const ids = {
    substations: model.substations.map((r) => r.mrid), feeders: model.feeders.map((r) => r.mrid),
    connectivity_nodes: ownNodes.map((r) => r.mrid), terminals: model.terminals.map((r) => r.mrid),
    conducting_equipment: model.equipment.map((r) => r.mrid), usage_points: model.usagePoints.map((r) => r.mrid),
  };
  // One row per mRID: an upsert cannot write the same row twice (Postgres stops with an unreadable error), and nobody can say
  // which of the two the file means.
  for (const tb of TABLES_OF_REGION) {
    const what = tb.replace(/_/g, ' ');
    const noId = ids[tb].filter((m) => !m).length;
    if (noId) throw new ImportRefused(`${noId} of this file's ${what} have no rdf:ID; nothing was written`);
    const seen = new Set(), twice = new Set();
    for (const m of ids[tb]) { if (seen.has(m)) twice.add(m); seen.add(m); }
    if (twice.size) throw new ImportRefused(`the file defines ${twice.size} mRID(s) more than once among its ${what} (e.g. ${[...twice].slice(0, 5).join(', ')}); nothing was written`);
  }
  // a file mRID that already belongs to another region is never taken over
  for (const tb of TABLES_OF_REGION) {
    const clash = await cx.any(`SELECT cim_mrid, region FROM network.${tb} WHERE cim_mrid = ANY($1) AND region <> $2 LIMIT 5`, [ids[tb], region]);
    if (clash.length) throw new ImportRefused(`network.${tb}: mRID(s) of this file already belong to another region (e.g. ${clash.map((c) => `${c.cim_mrid}=${c.region}`).join(', ')}); refusing to take them over`);
  }
  if (scoped) { // rows of another file in this region are never taken over (the other substation keeps its rows)
    for (const tb of TABLES_OF_REGION) {
      const clash = await cx.any(`SELECT cim_mrid FROM network.${tb} WHERE cim_mrid = ANY($1) AND region = $2 AND import_scope IS DISTINCT FROM $3 AND NOT is_superseded LIMIT 5`, [ids[tb], region, scope]);
      if (clash.length) throw new ImportRefused(`network.${tb}: mRID(s) of this file already belong to another substation file of ${region} (e.g. ${clash.map((c) => c.cim_mrid).join(', ')}); refusing to take them over`);
    }
  }
  return { sharedNodes, ownNodes, ids };
}

/**
 * What still points at these equipment rows (ids) from outside the network data and so blocks their removal: incidents and
 * protection assets (on the equipment or on one of its terminals). Shared by the importer, the removal and the comparison.
 * Returns [{ kind: 'incident' | 'protection_asset', ref, equipment: mRID }], sorted.
 */
export async function equipmentReferences(cx, equipmentIds, { limit = 20 } = {}) {
  if (!equipmentIds.length) return [];
  const incidents = (await cx.one("SELECT to_regclass('public.incidents') IS NOT NULL AS ok")).ok;
  return cx.any(`${incidents ? `
    SELECT 'incident' AS kind, i.id AS ref, e.cim_mrid AS equipment
      FROM incidents i JOIN network.conducting_equipment e ON e.id = i.tripped_equipment_id WHERE e.id = ANY($1::bigint[])
    UNION ALL` : ''}
    SELECT 'protection_asset', p.cim_mrid, e.cim_mrid
      FROM network.protection_assets p JOIN network.conducting_equipment e ON e.id = p.equipment_id WHERE e.id = ANY($1::bigint[])
    UNION ALL
    SELECT 'protection_asset', p.cim_mrid, e.cim_mrid
      FROM network.protection_assets p JOIN network.terminals x ON x.id = p.terminal_id
      JOIN network.conducting_equipment e ON e.id = x.equipment_id WHERE e.id = ANY($1::bigint[])
    ORDER BY 1, 2 LIMIT $2`, [equipmentIds, limit]);
}

export const MODES = ['merge', 'replace'];
// Thrown inside the transaction to roll a dry run back; carries the result that would have been written.
class DryRun extends Error { constructor(result) { super('dry run'); this.result = result; } }

/**
 * Writes a built model for `region` in one transaction.
 *   mode 'replace': the file is final for its substation(s): rows of that scope that are not in it are deleted.
 *   mode 'merge':   a survey part: rows are added or updated, nothing is deleted (removals: removeNetworkRows).
 *   scope:          the import scope to write under (resolvePart); default: the file's own substations.
 *   dryRun:         everything is checked and counted, then rolled back.
 *   cx:             run inside the caller's transaction (as a savepoint) instead of an own one.
 */
export async function writeModel(model, { fileName, sha256, region = REGION, mode = 'replace', scope: scopeOverride = null, dryRun = false, cx = db } = {}) {
  if (!MODES.includes(mode)) throw new CimImportError(`mode must be one of ${MODES.join(', ')}`);
  const merge = mode === 'merge';
  return cx.tx(async (t) => {
    await lockNetwork(t);
    await assertSchema(t);
    const scoped = SCOPED_REGIONS.includes(region);
    const scope = scoped ? (scopeOverride ?? scopeOf(model)) : null;
    if (scoped && !scope) throw new ImportRefused('this file has no Substation, so it cannot be placed in the region; nothing was written (a survey part: import it with mode merge, or name its substation with --substation)');
    if (scoped) await assertScopedRegion(t, region);
    const { sharedNodes, ownNodes, ids } = await modelOwnership(t, model, { region, scope });
    const inserted = {}, deleted = {};
    const upsert = async (tb, sql, rows) => {
      // In batches: every mRID is in the list once (modelOwnership) and rows link only to tables written before theirs, so
      // no batch sees or rewrites a row of another one.
      inserted[tb] = 0;
      for (const batch of jsonBatches(rows)) {
        const res = await t.any(`${sql} RETURNING (xmax = 0) AS ins`, [batch]);
        inserted[tb] += res.filter((x) => x.ins).length;
      }
    };

    await upsert('substations', `
      INSERT INTO network.substations (cim_mrid, name, code, geog, raw_attrs, region)
      SELECT r.mrid, r.name, r.code, ${GEOG('wkt')}, r.attrs, '${region}'
      FROM jsonb_to_recordset($1::jsonb) AS r(${RECORD.substations})
      ON CONFLICT (cim_mrid) DO UPDATE SET name=EXCLUDED.name, code=EXCLUDED.code, geog=EXCLUDED.geog, raw_attrs=EXCLUDED.raw_attrs, region=EXCLUDED.region`, model.substations);
    await upsert('feeders', `
      INSERT INTO network.feeders (cim_mrid, name, code, substation_id, raw_attrs, region)
      SELECT r.mrid, r.name, r.code, s.id, r.attrs, '${region}'
      FROM jsonb_to_recordset($1::jsonb) AS r(${RECORD.feeders})
      LEFT JOIN network.substations s ON s.cim_mrid = r.substation
      ON CONFLICT (cim_mrid) DO UPDATE SET name=EXCLUDED.name, code=EXCLUDED.code, substation_id=EXCLUDED.substation_id, raw_attrs=EXCLUDED.raw_attrs, region=EXCLUDED.region`, model.feeders);
    await upsert('connectivity_nodes', `
      INSERT INTO network.connectivity_nodes (cim_mrid, feeder_id, geog, region)
      SELECT r.mrid, f.id, ${GEOG('wkt')}, '${region}'
      FROM jsonb_to_recordset($1::jsonb) AS r(${RECORD.connectivity_nodes})
      LEFT JOIN network.feeders f ON f.cim_mrid = r.feeder
      ON CONFLICT (cim_mrid) DO UPDATE SET feeder_id=EXCLUDED.feeder_id, geog=EXCLUDED.geog, region=EXCLUDED.region`, ownNodes);
    await upsert('conducting_equipment', `
      INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, feeder_id, geog, path_geog, raw_attrs, region,
        asset_class, rated_voltage_v, rated_s, secondary_voltage_v, length_m, underground, normal_open, substation_id)
      SELECT r.mrid, r.cls, r.name, f.id, ${GEOG('wkt')}, ${GEOG('"pathWkt"')}, r.attrs, '${region}',
        r."assetClass", r."ratedVoltageV", r."ratedS", r."secondaryVoltageV", r."lengthM", r.underground, r."normalOpen", su.id
      FROM jsonb_to_recordset($1::jsonb) AS r(${RECORD.conducting_equipment})
      LEFT JOIN network.feeders f ON f.cim_mrid = r.feeder
      LEFT JOIN network.substations su ON su.cim_mrid = r.substation
      ON CONFLICT (cim_mrid) DO UPDATE SET cim_class=EXCLUDED.cim_class, name=EXCLUDED.name, feeder_id=EXCLUDED.feeder_id, geog=EXCLUDED.geog,
        path_geog=EXCLUDED.path_geog, raw_attrs=EXCLUDED.raw_attrs, region=EXCLUDED.region, asset_class=EXCLUDED.asset_class,
        rated_voltage_v=EXCLUDED.rated_voltage_v, rated_s=EXCLUDED.rated_s, secondary_voltage_v=EXCLUDED.secondary_voltage_v,
        length_m=EXCLUDED.length_m, underground=EXCLUDED.underground, normal_open=EXCLUDED.normal_open, substation_id=EXCLUDED.substation_id`, model.equipment);
    // With network_nca_parts.sql applied a terminal also keeps the mRIDs it points at, so one whose node (or equipment)
    // only a later survey part defines is linked when that part arrives (below).
    const refCols = (await t.one(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='network' AND table_name='terminals'
      AND column_name='connectivity_node_mrid') AS ok`)).ok;
    if (merge && !refCols) throw new CimImportError('apply db/migrations/network_nca_parts.sql first (survey parts need network.terminals.connectivity_node_mrid)');
    await upsert('terminals', `
      INSERT INTO network.terminals (cim_mrid, equipment_id, connectivity_node_id, sequence_number, region${refCols ? ', connectivity_node_mrid, equipment_mrid' : ''})
      SELECT r.mrid, e.id, n.id, r.seq, '${region}'${refCols ? ', r.node, r.equipment' : ''}
      FROM jsonb_to_recordset($1::jsonb) AS r(${RECORD.terminals})
      LEFT JOIN network.conducting_equipment e ON e.cim_mrid = r.equipment
      LEFT JOIN network.connectivity_nodes n ON n.cim_mrid = r.node
      ON CONFLICT (cim_mrid) DO UPDATE SET equipment_id=EXCLUDED.equipment_id, connectivity_node_id=EXCLUDED.connectivity_node_id,
        sequence_number=EXCLUDED.sequence_number, region=EXCLUDED.region${refCols ? ', connectivity_node_mrid=EXCLUDED.connectivity_node_mrid, equipment_mrid=EXCLUDED.equipment_mrid' : ''}`, model.terminals);
    await upsert('usage_points', `
      INSERT INTO network.usage_points (cim_mrid, region, kind, name, service_location_mrid, feeder_id, phase_code, consumer_type, geog, raw_attrs)
      SELECT r.mrid, '${region}', r.kind, r.name, r."serviceLocation", f.id, r."phaseCode", r."consumerType", ${GEOG('wkt')}, r.attrs
      FROM jsonb_to_recordset($1::jsonb) AS r(${RECORD.usage_points})
      LEFT JOIN network.feeders f ON f.cim_mrid = r.feeder
      ON CONFLICT (cim_mrid) DO UPDATE SET region=EXCLUDED.region, kind=EXCLUDED.kind, name=EXCLUDED.name, service_location_mrid=EXCLUDED.service_location_mrid,
        feeder_id=EXCLUDED.feeder_id, phase_code=EXCLUDED.phase_code, consumer_type=EXCLUDED.consumer_type, geog=EXCLUDED.geog, raw_attrs=EXCLUDED.raw_attrs`, model.usagePoints);

    // mark every row of this file: live (not superseded) and owned by this file's scope (NULL for a region that is final per file)
    for (const tb of TABLES_OF_REGION) await t.none(`UPDATE network.${tb} SET is_superseded = false, import_scope = $2 WHERE cim_mrid = ANY($1)`, [ids[tb], scope]);

    // terminals of this region (any part, any order) still waiting for a node or equipment that now exists
    const linked = refCols ? {
      nodes: (await t.result(`UPDATE network.terminals x SET connectivity_node_id = n.id FROM network.connectivity_nodes n
        WHERE x.region = $1 AND x.connectivity_node_id IS NULL AND x.connectivity_node_mrid = n.cim_mrid AND n.region = $1`, [region])).rowCount,
      equipment: (await t.result(`UPDATE network.terminals x SET equipment_id = e.id FROM network.conducting_equipment e
        WHERE x.region = $1 AND x.equipment_id IS NULL AND x.equipment_mrid = e.cim_mrid AND e.region = $1`, [region])).rowCount,
    } : { nodes: 0, equipment: 0 };
    const waiting = refCols ? await t.one(`SELECT count(*) FILTER (WHERE connectivity_node_id IS NULL AND connectivity_node_mrid IS NOT NULL)::int AS nodes,
        count(*) FILTER (WHERE equipment_id IS NULL AND equipment_mrid IS NOT NULL)::int AS equipment
      FROM network.terminals WHERE region = $1 AND NOT is_superseded`, [region]) : null;
    if (waiting && (waiting.nodes || waiting.equipment)) {
      model.warnings.push(`${waiting.nodes} terminal(s) of ${region} point at a connectivity node and ${waiting.equipment} at equipment that no imported file has defined yet; they are linked when the part that defines them is imported`);
    }

    // Stale equipment that something still points at by foreign key would make the delete fail half way: say so first,
    // with names, and write nothing (the whole transaction is rolled back).
    const stale = merge ? [] : await t.any(`SELECT id FROM network.conducting_equipment WHERE region = $1 AND ($3::text IS NULL OR import_scope = $3) AND NOT (cim_mrid = ANY($2))`, [region, ids.conducting_equipment, scope]);
    const refs = await equipmentReferences(t, stale.map((r) => r.id));
    if (refs.length) throw new ImportRefused(`refused: equipment that is not in this file is still referenced (${refs.map((r) => `${r.kind === 'incident' ? 'incidents' : r.kind} ${r.ref} -> ${r.equipment}`).join('; ')}); nothing was written`);

    // the file is final: rows of THIS region (for a file-by-file region: of THIS file's substation only) that are not in it go, children first; superseded survey rows have no scope and are never matched
    // a survey part (merge) never deletes: what earlier parts loaded stays
    for (const tb of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) {
      deleted[tb] = merge ? 0 : (await t.result(`DELETE FROM network.${tb} WHERE region = $1 AND ($3::text IS NULL OR import_scope = $3) AND NOT (cim_mrid = ANY($2))`, [region, ids[tb], scope])).rowCount;
    }
    const existing = Object.fromEntries(Object.entries(ids).map(([tb, list]) => [tb, list.length - (inserted[tb] || 0)]));

    // the source busbar of each substation this file loaded: auto-default (nearest), flagged for operator confirmation
    const sources = await designateDefaultSources(t, region, { scope });
    const counts = { ...model.counts, mode, inserted, existing, deleted, sources, sharedNodes: [...sharedNodes], linkedLater: linked, waitingForLaterParts: waiting };
    // clock_timestamp(), not the default now(): now() is the start of the transaction, so a run that waited for the lock would
    // carry an older time than the run it waited for, and "the newest run" (the caches' key) would be the wrong one.
    const run = await t.one(
      `INSERT INTO network.import_runs (region, file_name, sha256, declared_crs, crs_overridden, bbox, counts, warnings, scope, imported_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()) RETURNING id, imported_at`,
      [region, fileName, sha256, model.crs, model.crsOverridden, model.bbox, counts, J(model.warnings), scope]);
    const out = { runId: run.id, importedAt: run.imported_at, scope, mode, counts, inserted, existing, deleted, sources, linkedLater: linked, waitingForLaterParts: waiting };
    if (dryRun) throw new DryRun({ ...out, runId: null, dryRun: true });
    return out;
  }).catch((e) => { if (e instanceof DryRun) return e.result; throw e; });
}

// ---------- survey parts: which substation a file belongs to ----------
const REF_KEYS = ['Equipment.EquipmentContainer', 'Equipment.Feeder', 'ConnectivityNode.ConnectivityNodeContainer', 'ServiceLocation.EquipmentContainer',
  'EquipmentContainer.BelongsToEquipmentContainer'];
const refsIn = (e) => REF_KEYS.map((k) => refOf(e, k)).filter(Boolean);

/**
 * Works out the import scope of a file before it is written, and what it may point at that earlier files loaded.
 * In order: --substation (when given), else the file's own Substation elements (a substation already loaded keeps the
 * scope it was loaded under, so a part never splits it), else the loaded rows the file points at or repeats (its
 * terminals' nodes, its equipment, the feeders and substations it names). Exactly one scope must come out; anything
 * else stops the import with the choices spelled out, so a part is never filed under a guessed substation.
 * Returns { scope, how, external, substations } (substations: the live substations of that scope).
 */
export async function resolvePart(elements, region, { substation = null, cx = db } = {}) {
  const live = await cx.any('SELECT cim_mrid, name, import_scope FROM network.substations WHERE region = $1 AND NOT is_superseded ORDER BY cim_mrid', [region]);
  const scopeOfSub = new Map(live.map((r) => [r.cim_mrid, r.import_scope]));
  const loadedList = live.map((r) => `${r.cim_mrid} (${r.name || 'no name'})`).join(', ') || 'none';
  const fileSubs = byTag(elements, 'cim:Substation').map((x) => x.id).filter(Boolean);
  const fileFeeders = new Set(byTag(elements, 'cim:Feeder').map((x) => x.id));
  let scope = null; let how = null;

  if (substation) {
    if (!scopeOfSub.has(substation) && !fileSubs.includes(substation)) {
      throw new ImportRefused(`--substation ${substation} is neither a loaded substation of ${region} nor in this file. Loaded: ${loadedList}`);
    }
    scope = scopeOfSub.get(substation) ?? null; how = `--substation ${substation}`;
  }
  if (fileSubs.length) {
    const known = [...new Set(fileSubs.filter((x) => scopeOfSub.has(x)).map((x) => scopeOfSub.get(x)))];
    if (known.length > 1) throw new ImportRefused(`this file holds substations that were loaded from different files (${known.join(' and ')}); split it per substation. Nothing was written`);
    if (scope && known.length && known[0] !== scope) throw new ImportRefused(`--substation ${substation} is loaded under ${scope}, but this file's substations are loaded under ${known[0]}. Nothing was written`);
    scope = scope ?? known[0] ?? [...new Set(fileSubs)].sort().join('|');
    how = how ?? (known.length ? `its substation ${fileSubs.join(', ')} (already loaded)` : `its substation ${fileSubs.join(', ')} (new)`);
  }

  // the region's live feeders: id as stored, the id in the files ('oms:originalMrid' for a qualified one), substation, scope
  const feeders = await cx.any(`SELECT f.cim_mrid, COALESCE(f.raw_attrs->>'oms:originalMrid', f.cim_mrid) AS original, s.cim_mrid AS substation, f.import_scope
      FROM network.feeders f LEFT JOIN network.substations s ON s.id = f.substation_id WHERE f.region = $1 AND NOT f.is_superseded`, [region]);
  const byOriginal = new Map();
  for (const f of feeders) for (const k of new Set([f.original, f.cim_mrid])) { if (!byOriginal.has(k)) byOriginal.set(k, []); byOriginal.get(k).push(f); }
  const refIds = new Set(elements.flatMap(refsIn));
  const feederRefs = [...refIds].filter((id) => !fileFeeders.has(id) && byOriginal.has(id));

  if (!scope) {
    // a part with no Substation: the scope of what it connects to or repeats
    const votes = new Map(); const vote = (sc, why) => { if (!sc) return; if (!votes.has(sc)) votes.set(sc, new Set()); votes.get(sc).add(why); };
    const nodeRefs = [...new Set(byTag(elements, 'cim:Terminal').map((x) => refOf(x, 'Terminal.ConnectivityNode')).filter(Boolean))];
    const ownIds = elements.map((x) => x.id).filter(Boolean);
    for (const r of nodeRefs.length ? await cx.any('SELECT import_scope FROM network.connectivity_nodes WHERE region = $1 AND NOT is_superseded AND cim_mrid = ANY($2) GROUP BY 1', [region, nodeRefs]) : []) vote(r.import_scope, 'connects to loaded nodes');
    for (const r of ownIds.length ? await cx.any('SELECT import_scope FROM network.conducting_equipment WHERE region = $1 AND NOT is_superseded AND cim_mrid = ANY($2) GROUP BY 1', [region, ownIds]) : []) vote(r.import_scope, 'repeats loaded equipment');
    // nodes this part defines that terminals of an earlier part are waiting for (network_nca_parts.sql)
    const fileNodes = byTag(elements, 'cim:ConnectivityNode').map((x) => x.id).filter(Boolean);
    const waitCol = (await cx.one(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='network' AND table_name='terminals'
      AND column_name='connectivity_node_mrid') AS ok`)).ok;
    for (const r of waitCol && fileNodes.length ? await cx.any(`SELECT import_scope FROM network.terminals WHERE region = $1 AND NOT is_superseded
        AND connectivity_node_id IS NULL AND connectivity_node_mrid = ANY($2) GROUP BY 1`, [region, fileNodes]) : []) vote(r.import_scope, 'completes terminals loaded earlier');
    for (const id of refIds) if (scopeOfSub.has(id)) vote(scopeOfSub.get(id), `names substation ${id}`);
    for (const id of feederRefs) { const sc = [...new Set(byOriginal.get(id).map((f) => f.import_scope))]; if (sc.length === 1) vote(sc[0], `names feeder ${id}`); }
    if (votes.size === 1) { [scope] = votes.keys(); how = [...votes.get(scope)].join('; '); }
    else if (votes.size > 1) {
      throw new ImportRefused(`this part connects to more than one loaded substation file (${[...votes].map(([sc, w]) => `${sc}: ${[...w].join(', ')}`).join(' | ')}); re-run with --substation <mRID> to say which one it belongs to. Nothing was written`);
    } else {
      throw Object.assign(new ImportRefused(`cannot tell which substation this file belongs to: it has no Substation element and nothing in it is already loaded. Re-run with --substation <mRID>. Loaded substations of ${region}: ${loadedList}. Nothing was written`), { code: 'no_scope' });
    }
  }

  const scopeSubs = live.filter((r) => r.import_scope === scope).map((r) => r.cim_mrid);
  const mine = new Set([...scopeSubs, ...fileSubs]);
  const external = { feeders: new Map(), substations: new Set(scopeSubs), scopeSubstation: mine.size === 1 ? [...mine][0] : null };
  for (const id of feederRefs) {
    const cands = byOriginal.get(id).filter((f) => f.import_scope === scope || mine.has(f.substation));
    if (cands.length === 1) external.feeders.set(id, { mrid: cands[0].cim_mrid, substation: cands[0].substation });
    else if (cands.length > 1) throw new ImportRefused(`feeder ${id} matches ${cands.length} loaded feeders of ${scope} (${cands.map((f) => f.cim_mrid).join(', ')}); nothing was written`);
  }
  return { scope, how, external, substations: [...mine].sort() };
}

export function requireExplicitDatabase() {
  const u = process.env.DATABASE_URL;
  if (!u) throw new CimImportError('DATABASE_URL is not set. Set it explicitly to the target database; there is no default.');
  try { const p = new URL(u); return `${p.hostname}:${p.port || '5432'}${p.pathname}`; } catch { throw new CimImportError('DATABASE_URL is not a valid URL'); }
}

/** Feeders of the region stored with their original (unqualified) id, as '<substation mRID>|<id>'. */
async function existingBareFeeders(region, cx) {
  const rows = await cx.any(`SELECT f.cim_mrid, s.cim_mrid AS sub FROM network.feeders f LEFT JOIN network.substations s ON s.id = f.substation_id
    WHERE f.region = $1 AND NOT f.is_superseded AND f.cim_mrid NOT LIKE '%:%'`, [region]);
  return new Set(rows.map((r) => `${r.sub ?? ''}|${r.cim_mrid}`));
}

/** The EPSG code the region's earlier imports declared (newest first), for a survey part that leaves it out. */
async function regionEpsg(region, cx) {
  const r = await cx.oneOrNone(`SELECT declared_crs FROM network.import_runs WHERE region = $1 AND declared_crs ~ '^EPSG:[0-9]+' ORDER BY imported_at DESC, id DESC LIMIT 1`, [region]);
  const m = /^EPSG:(\d+)/.exec(r?.declared_crs || '');
  return m ? Number(m[1]) : null;
}

/** The newest import run of this exact file content in the region, if any. */
export async function previousImport(region, sha256) {
  return db.oneOrNone('SELECT id, file_name, imported_at, scope FROM network.import_runs WHERE region = $1 AND sha256 = $2 ORDER BY imported_at DESC, id DESC LIMIT 1', [region, sha256]);
}

// ---------- rules for an uploaded file (checkXml): its texts end up in messages, lists and index entries ----------
export const MAX_ELEMENTS = 150000; // the largest real file has 28,152
const MRID = /^[\w.|:-]{1,128}$/; // the API's own rule for the mRIDs in remove and replace (routes/cimUpload.js)
const MAX_WARNINGS = 100, MAX_WARNING = 300, MAX_KEY_TEXT = 200;
const MAX_ROWS_MB = 64; // as JSON; the largest real file (14 MB) makes 5 MB
// toWellFormed: a cut through a surrogate pair leaves half a character, which jsonb refuses
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 3).toWellFormed()}...` : text);

function checkUploadedElements(elements) {
  const refuse = (message) => { throw new ImportRefused(`${message}; nothing was written`); };
  if (elements.length > MAX_ELEMENTS) refuse(`the file has ${elements.length} elements, more than the ${MAX_ELEMENTS} that one file may have`);
  // its changes are nested inside it and would be left out without a word
  if (elements.some((e) => /(^|:)DifferenceModel$/.test(e.tag))) refuse('a DifferenceModel is not supported; send a file that holds only the new and changed items, as a delta');
  // First, because every later message may name an ID, and feeder ids are still to be qualified with their substation.
  const bad = elements.filter((e) => e.id && !MRID.test(e.id));
  if (bad.length) refuse(`${bad.length} rdf:ID(s) cannot be used, the first one starts with ${JSON.stringify(bad[0].id.slice(0, 60))}; an ID has at most 128 characters: letters, digits and . _ | : -`);
  // class, name and code are index keys (network.*, feeder_identity): a very long one passes the comparison and fails the apply
  for (const e of elements) {
    if (e.tag.length > MAX_KEY_TEXT) refuse(`an element name is longer than ${MAX_KEY_TEXT} characters`);
    if (e.tag !== 'cim:Substation' && e.tag !== 'cim:Feeder') continue;
    for (const k of ['name', 'localName', 'aliasName']) if (get(e, `IdentifiedObject.${k}`)?.length > MAX_KEY_TEXT) refuse(`the ${k} of ${e.tag.slice(4)} ${e.id} is longer than ${MAX_KEY_TEXT} characters`);
  }
  // buildModel skips equipment without an ID, and the file could then look equal to the live network. Other rows without one
  // are refused by modelOwnership.
  const noId = new Map();
  for (const e of elements) if (!e.id && !NON_EQUIPMENT_TAGS.has(e.tag) && !PROTECTION_TAGS[e.tag]) noId.set(e.tag, (noId.get(e.tag) || 0) + 1);
  if (noId.size) refuse(`${[...noId].slice(0, 5).map(([tag, n]) => `${n} ${cut(tag.replace(/^[a-z]+:/, ''), 60)}`).join(', ')}${noId.size > 5 ? ` and ${noId.size - 5} more classes of` : ''} element(s) have no rdf:ID; rdf:about is not supported`);
}

/** buildModel copies what items share (an impedance, the feeders at a node) into every one of them: 1 MB can become gigabytes. */
function checkUnfoldedSize(model) {
  let left = MAX_ROWS_MB * MB;
  for (const rows of [model.substations, model.feeders, model.nodes, model.equipment, model.terminals, model.usagePoints]) {
    for (const r of rows) if ((left -= Buffer.byteLength(JSON.stringify(r))) < 0) throw new ImportRefused(`the items of this file take more than ${MAX_ROWS_MB} MB together, because a long text or list belongs to many of them; nothing was written`);
  }
}

/**
 * Everything before writeModel: parse the file, work out its import scope, build the rows. Reads only; `cx` = the
 * transaction to read in. checkXml: the file comes from outside (upload API): refuse XML that is not well-formed (the
 * parser itself is lenient) and whatever breaks the rules above, and keep the warnings short.
 * Returns { sha256, model, part } (part: see resolvePart; null for a region that is not imported file by file).
 */
export async function prepareCim(buf, { region = REGION, mode = 'replace', substation = null, epsgOverride = null, checkXml = false, cx = db } = {}) {
  if (!MODES.includes(mode)) throw new CimImportError(`mode must be one of ${MODES.join(', ')}`);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const text = buf.toString('utf8');
  if (checkXml) {
    const v = XMLValidator.validate(text);
    if (v !== true) throw new CimImportError(`the file is not well-formed XML (line ${v.err.line}: ${cut(v.err.msg, 200)}); nothing was written`);
    if (!/<rdf:RDF[\s>]/.test(text)) throw new CimImportError('the file has no rdf:RDF root element, so it is not CIM RDF/XML; nothing was written');
  }
  await assertSchema(cx);
  const scoped = SCOPED_REGIONS.includes(region);
  let elements;
  try { elements = parseCimText(text); } catch (e) {
    if (!checkXml) throw e;
    throw new CimImportError(`the file cannot be read as CIM XML: ${cut(e.message, 200)}; nothing was written`);
  }
  if (checkXml) checkUploadedElements(elements);
  // replace deletes whatever of the scope the file lacks: only ever for a whole substation file, never for a part
  if (scoped && mode === 'replace' && !byTag(elements, 'cim:Substation').length) {
    throw new ImportRefused('this file has no Substation element, so it is a survey part: import it with --mode merge (the default of npm run import:cim:*), which adds and updates and never deletes. Nothing was written');
  }
  const part = scoped ? await resolvePart(elements, region, { substation, cx }) : null;
  const keepBare = scoped ? await existingBareFeeders(region, cx) : null;
  const model = buildModel(elements, {
    epsgOverride, qualifyFeeders: scoped, keepBare, external: part?.external,
    fallbackEpsg: await regionEpsg(region, cx), allowNoPoints: mode === 'merge', partial: checkXml && mode === 'merge',
  });
  if (checkXml) {
    checkUnfoldedSize(model);
    // the importer's own remarks are about the file: the prefix tells them from what the comparison finds (cimReview.js)
    model.warnings = model.warnings.map((w) => (w.startsWith('check:') ? w : `check: ${w}`));
    const noId = {};
    for (const e of elements) if (!e.id) noId[e.tag] = (noId[e.tag] || 0) + 1;
    if (Object.keys(noId).length) model.warnings.unshift(`check: element(s) without an rdf:ID are ignored: ${Object.entries(noId).map(([k, n]) => `${n} ${k}`).join(', ')}`);
    const more = model.warnings.length - MAX_WARNINGS;
    model.warnings = model.warnings.slice(0, MAX_WARNINGS).map((w) => cut(w, MAX_WARNING));
    if (more > 0) model.warnings.push(`check: ${more} more warnings`);
  }
  return { sha256, model, part };
}

/** Rebuilds the identity tables from the committed network rows, behind the lock: a rebuild never overwrites a newer one. */
export const refreshIdentityAfterImport = () => db.tx('network-identity-refresh', async (t) => { await lockNetwork(t); return refreshNetworkIdentity(t); });

/**
 * Imports one CIM file. Options:
 *   region     'dehradun' | 'haridwar'
 *   mode       'replace' (default here, the file is final for its substation) | 'merge' (a survey part: add and update only)
 *   substation the substation a part belongs to, when the file cannot tell (see resolvePart)
 *   dryRun     check and count everything, write nothing
 *   force      import even when this exact file was imported before (otherwise it is skipped: nothing to do)
 */
export async function importCim(path, { epsgOverride = null, region = REGION, mode = 'replace', substation = null, dryRun = false, force = false } = {}) {
  const target = requireExplicitDatabase();
  if (!MODES.includes(mode)) throw new CimImportError(`mode must be one of ${MODES.join(', ')}`);
  const buf = readFileSync(path);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  if (!force) {
    const prev = await previousImport(region, sha256);
    if (prev) return { target, sha256, skipped: true, previous: prev, fileName: basename(path) };
  }
  // read and write in one transaction, behind the lock: another import cannot change what this file was resolved against
  const { model, part, res } = await db.tx(async (t) => {
    await lockNetwork(t);
    const p = await prepareCim(buf, { region, mode, substation, epsgOverride, cx: t });
    return { ...p, res: await writeModel(p.model, { fileName: basename(path), sha256, region, mode, scope: p.part?.scope ?? null, dryRun, cx: t }) };
  });
  if (dryRun) return { target, sha256, crs: model.crs, bbox: model.bbox, warnings: model.warnings, scopeHow: part?.how ?? null, substations: part?.substations ?? [], ...res };
  // feeder_identity / substation_identity are a cache of the network names (SCADA tags, complaints and incidents are
  // resolved through them). They were only rebuilt at the next app start, so after an import an alias such as the
  // feeder's code still pointed at the old feeder name and no substation. Rebuild them now, from the imported rows
  // (data only, its own transaction; skipped on a database that has no identity tables).
  const hasIdentity = (await db.one("SELECT to_regclass('public.feeder_identity') IS NOT NULL AS ok")).ok;
  const identity = hasIdentity ? await refreshIdentityAfterImport() : null;
  return { target, sha256, crs: model.crs, bbox: model.bbox, warnings: model.warnings, equipmentNoFeeder: model.equipmentNoFeeder, identity,
    scopeHow: part?.how ?? null, substations: part?.substations ?? [], ...res };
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
