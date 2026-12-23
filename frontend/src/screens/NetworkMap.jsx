import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'maplibre-gl/dist/maplibre-gl.css';
import '@maplibre/maplibre-gl-leaflet'; // adds L.maplibreGL (vector basemap inside the existing Leaflet map)
import { api, socket } from '../lib/api.js';
import { quiet } from '../lib/errorReport.js';
import { useLiveIncidents } from '../lib/liveIncidents.js';
import { authHeader, currentUser } from '../lib/auth.js';

import { TRAIL_WINDOWS, DEFAULT_WINDOW, MAX_POINTS, windowMs, normalizeTrack, dropGpsNoise, splitTrail, summarize, thinDots, fmtClock, fmtDur, fmtAgo } from '../lib/trail.js';
import { Icon, SevBadge, StatusBadge, useLiveRefresh } from '../lib/ui.jsx';
import { useT, t as tt, tOr } from '../lib/i18n.js';
import { NcaTraceTools, NcaResultCard, NcaPanel, SwitchDecision, MapTour, NetworkKey, TRACE_COLOR, DECISION_COLOR, LINE_COLORS, isSwitchClass } from '../components/NcaTools.jsx';

// VITE_BASEMAP_FALLBACK=osm: if the in-house basemap cannot load, show OpenStreetMap instead (loaded from the public
// internet). Default: no fallback, just a notice; the OMS layers are drawn either way.
const OSM_FALLBACK = String(import.meta.env.VITE_BASEMAP_FALLBACK || '').toLowerCase() === 'osm';

const SEVC = { critical: '#e23b2e', high: '#ef9021', medium: '#3b82f6', low: '#22b06b' };
// Severity and crew status are also shown by a letter / mark, not by colour alone (WCAG 1.4.1).
const SEVL = { critical: 'C', high: 'H', medium: 'M', low: 'L' };
const SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1 };
const crewCls = (status) => `mk-crew s-${status || 'unknown'}`;
const CREWC = { available: '#0fb39d', in_service: '#3b82f6', in_transit: '#ef9021', on_break: '#9fb0c4', off_shift: '#9fb0c4' };
const PALETTE = ['#3b82f6', '#0fb39d', '#e0742b', '#8b5cf6', '#22b06b', '#e0447a', '#d1a017', '#2fa3a3', '#7a9e2e', '#c2622a', '#5b6ee0', '#c94f9a'];
const feederColor = (name) => { if (!name) return '#9fb0c4'; let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffff; return PALETTE[h % PALETTE.length]; };
const hav = (a, b) => { const R = 6371, dLat = (b[0] - a[0]) * Math.PI / 180, dLon = (b[1] - a[1]) * Math.PI / 180; const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180) * Math.sin(dLon / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(s)); };
// compass bearing a→b in degrees (0 = north), for pointing the crew arrow
const bearing = (a, b) => { const r = Math.PI / 180, y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r), x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r); return (Math.atan2(y, x) / r + 360) % 360; };
const clean = (n) => (n || '').replace(/33\/11 kV/i, '').replace(/S\/s/i, '').trim();
// placeholder names in the source data ("0", "1", blank) count as no name, in search and on the map
const realName = (n) => (n == null || ['', '0', '1'].includes(String(n).trim()) ? null : n);


// ---- Network layers: from the network.* tables only, per region (GET /api/network/regions, /layers) ----
// The Maps tab opens on Dehradun every time. Each toggle loads its own layer the first time it is switched on.
const REGION_DEFAULT = 'dehradun';
const PANEL = [
  ['net.ss', 'Substations & transformers', ['substations', 'power_transformers', 'distribution_transformers']],
  ['net.sw', 'Switches', ['fuses', 'load_break_switches', 'breakers', 'sectionalizers', 'other_switches']],
  ['net.prot', 'Protection & measurement', ['surge_arresters', 'current_transformers', 'potential_transformers', 'capacitor_banks']],
  ['net.bus', 'Busbars', ['busbars']],
  ['net.lines', 'Lines', ['overhead_lines', 'underground_lines', 'other_lines', 'lines_33kv', 'lines_11kv']],
  ['net.cust', 'Usage points & nodes', ['usage_points', 'nodes']],
];
const NET_LABEL = {
  substations: 'Substations', power_transformers: 'Power transformers', distribution_transformers: 'Distribution transformers',
  fuses: 'Fuses', load_break_switches: 'Load break switches', breakers: 'Breakers', sectionalizers: 'Sectionalizers', other_switches: 'Switches (type unknown)',
  surge_arresters: 'Surge arresters', current_transformers: 'Current transformers', potential_transformers: 'Potential transformers', capacitor_banks: 'Capacitor banks',
  busbars: 'Busbars', overhead_lines: 'Overhead lines', underground_lines: 'Underground lines', other_lines: 'Lines (type unknown)',
  lines_33kv: '33 kV lines', lines_11kv: '11 kV lines', usage_points: 'Usage points', nodes: 'Connectivity nodes',
};
// shown only when the region has some (Haridwar's switches and lines carry no type)
const ONLY_IF_ANY = new Set(['other_switches', 'other_lines', 'capacitor_banks']);
const NET_STYLE = {
  substations: { color: '#12294a', ss: true }, power_transformers: { color: '#2563eb', r: 7 }, distribution_transformers: { color: '#3b82f6', r: 3.5 },
  fuses: { color: '#ea8a12', r: 3 }, load_break_switches: { color: '#8b5cf6', r: 4 }, breakers: { color: '#7c3aed', r: 5.5 }, sectionalizers: { color: '#db2777', r: 4.5 },
  other_switches: { color: '#8b5cf6', r: 3 }, surge_arresters: { color: '#b45309', r: 3.5 }, current_transformers: { color: '#0d9488', r: 4 },
  potential_transformers: { color: '#0891b2', r: 4 }, capacitor_banks: { color: '#c026d3', r: 4.5 }, busbars: { color: '#111827', w: 5 }, overhead_lines: { color: '#3f5a86', w: 2 },
  underground_lines: { color: '#8b5cf6', w: 2.5, dash: '6 4' }, other_lines: { color: '#64748b', w: 2 }, lines_33kv: { color: '#c2410c', w: 3 },
  lines_11kv: { color: '#0e7490', w: 2.5 }, usage_points: { color: '#16a34a', r: 3.5 }, nodes: { color: '#94a3b8', r: 2 },
};
const NET_GROUPS = Object.keys(NET_STYLE);
// Every line is ONE layer ('lines', drawn once). A line is shown when its type toggle, its voltage toggle and its
// feeder checkbox are all on; the five toggles below are those type / voltage switches.
const LINE_TOGGLES = ['overhead_lines', 'underground_lines', 'other_lines', 'lines_33kv', 'lines_11kv'];
const fetchGroup = (g) => (LINE_TOGGLES.includes(g) ? 'lines' : g);
// drawn bottom to top: lines first, then the devices on them
const NET_ORDER = ['lines', 'busbars', ...NET_GROUPS.filter((g) => !LINE_TOGGLES.includes(g) && g !== 'busbars')];
const DEFAULT_NET = Object.fromEntries(NET_GROUPS.map((g) => [g, g === 'substations' || LINE_TOGGLES.includes(g)]));
const lineShown = (p, on, off) => {
  const typeOn = p.assetClass === 'overhead_line' ? on.overhead_lines : p.assetClass === 'underground_line' ? on.underground_lines : on.other_lines;
  const kvOn = p.kv == null ? (on.lines_33kv || on.lines_11kv) : p.kv >= 33 ? on.lines_33kv : on.lines_11kv;
  return !!typeOn && !!kvOn && !off.has(p.feeder || '—');
};
const GREY = '#9ca3af';
// Side-panel accordion sections (map tab layout modelled on Google Maps: docked panel, chips over the map).
const SECTIONS = [
  ['nca', 'Network tracing'],
  ['source', 'Source & energisation'],
  ['lines', 'Lines'],
  ['equipment', 'Equipment', ['substations', 'power_transformers', 'distribution_transformers', 'busbars', 'usage_points', 'nodes']],
  ['switches', 'Switches', ['fuses', 'load_break_switches', 'breakers', 'sectionalizers', 'other_switches']],
  ['protection', 'Protection', ['surge_arresters', 'current_transformers', 'potential_transformers', 'capacitor_banks']],
  ['ops', 'Operations'],
  ['dq', 'Data quality'],
];
const SECTIONS_DEFAULT = { nca: true, source: false, lines: true, equipment: true, switches: false, protection: false, ops: false, dq: false };
// Quick-filter chips over the map; each drives the same state as the panel.
const NET_PILLS = [
  ['lines', 'Lines', ['overhead_lines', 'underground_lines', 'other_lines', 'lines_33kv', 'lines_11kv']],
  ['substations', 'Substations', ['substations']],
  ['transformers', 'Transformers', ['power_transformers', 'distribution_transformers']],
  ['switches', 'Switches', ['fuses', 'load_break_switches', 'breakers', 'sectionalizers', 'other_switches']],
];
const ENERGY_PILLS = [['energised', 'Energised'], ['deEnergised', 'De-energised'], ['notConnected', 'Not connected']];
const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked */ } }; // not energised / not connected, while a source is on
const DEFAULT_OPS = { incidents: true, crews: true, trails: false, routes: true, scans: true };
const OPS = [['incidents', 'Incidents'], ['crews', 'Crews'], ['trails', 'Crew trails'], ['routes', 'Crew routes (to job)'], ['scans', 'Asset scans (crew QR, 7 days)']];
const storeKey = (r) => `oms.map.toggles.v1.${r}`;
function loadToggles(region) {
  const none = { on: false, mrid: null };
  try {
    const v = JSON.parse(localStorage.getItem(storeKey(region)) || 'null');
    if (v && typeof v === 'object') {
      return { net: { ...DEFAULT_NET, ...(v.net || {}) }, ops: { ...DEFAULT_OPS, ...(v.ops || {}) }, feedersOff: Array.isArray(v.feedersOff) ? v.feedersOff : [],
        source: v.source && typeof v.source === 'object' ? { on: !!v.source.on, mrid: v.source.mrid || null } : none };
    }
  } catch { /* storage blocked or bad JSON: defaults */ }
  return { net: { ...DEFAULT_NET }, ops: { ...DEFAULT_OPS }, feedersOff: [], source: none };
}
function saveToggles(region, v) { try { localStorage.setItem(storeKey(region), JSON.stringify(v)); } catch { /* storage blocked */ } }
const fmtDay = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const ASSET_LABEL = { substation: 'Substation', usage_point: 'Usage point', node: 'Connectivity node' };
const isTraceable = (p) => p && p.cls !== 'Substation' && p.cls !== 'Feeder' && !['substation', 'usage_point', 'node'].includes(p.assetClass);
const feederSwatch = (mrid) => feederColor(mrid || '—');

// One toggle group as Leaflet layers (canvas renderer, set on the map). The 'lines' group keeps every line in
// items[] so the type / voltage / feeder toggles can show or hide each one without reloading.
// Distribution transformers are drawn as count clusters below this zoom when a region has many of them (Haridwar).
const CLUSTER_BELOW_ZOOM = 15, CLUSTER_MIN_POINTS = 300, CLUSTER_CELL_PX = 56;
function clusterLayer(map, pts, zoom) {
  const cells = new Map();
  for (const ll of pts) {
    const p = map.project(ll, zoom), k = `${Math.floor(p.x / CLUSTER_CELL_PX)}:${Math.floor(p.y / CLUSTER_CELL_PX)}`;
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(ll);
  }
  const lg = L.layerGroup();
  for (const members of cells.values()) {
    const n = members.length, b = L.latLngBounds(members), size = n < 10 ? 22 : n < 100 ? 28 : 34;
    L.marker(b.getCenter(), { icon: L.divIcon({ className: '', html: `<div class="mk-cluster" style="width:${size}px;height:${size}px;line-height:${size - 4}px">${n}</div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] }), zIndexOffset: 400, title: `${n} distribution transformer(s): click to zoom in` })
      .on('click', () => (n > 1 ? map.flyToBounds(b.pad(0.3), { maxZoom: CLUSTER_BELOW_ZOOM + 1, duration: 0.5 }) : map.flyTo(members[0], CLUSTER_BELOW_ZOOM + 1, { duration: 0.5 })))
      .addTo(lg);
  }
  return lg;
}

function buildGroup(group, fc, { idx, onPick }) {
  const st = NET_STYLE[group] || {};
  const lg = L.layerGroup();
  const items = [];
  for (const f of fc.features || []) {
    const p = f.properties, g = f.geometry;
    if (!g) continue;
    const isLine = g.type !== 'Point';
    let layer, base = null, latlng;
    const tip = p.cls === 'Substation' ? (clean(p.name) || p.mrid) : `${p.cls} · ${realName(p.name) || p.mrid}${!p.feeder && p.substationName ? ` · ${clean(p.substationName)}` : ''}`;
    if (!isLine) {
      const [lo, la] = g.coordinates; latlng = [la, lo];
      if (st.ss) {
        layer = L.marker(latlng, { icon: L.divIcon({ className: '', html: `<div class="mk-ss"><span class="mk-ss-d"></span><span class="mk-ss-l">${clean(p.name) || p.mrid}</span></div>`, iconSize: [14, 14], iconAnchor: [7, 7] }), zIndexOffset: 500, title: tip });
      } else {
        base = { radius: st.r || 3.5, color: '#ffffff', weight: 1, fillColor: st.color, fillOpacity: 0.95, opacity: 1 };
        layer = L.circleMarker(latlng, base).bindTooltip(tip);
      }
    } else {
      const ll = (g.type === 'MultiLineString' ? g.coordinates.flat() : g.coordinates).map(([lo, la]) => [la, lo]);
      latlng = ll[0];
      base = group === 'lines'
        ? { color: feederSwatch(p.feeder), weight: p.kv >= 33 ? 3.2 : 2.4, opacity: 0.9, dashArray: p.assetClass === 'underground_line' ? '6 4' : null }
        : { color: st.color, weight: st.w || 2.5, opacity: 0.9, dashArray: st.dash || null };
      layer = L.polyline(ll, base).bindTooltip(tip, { sticky: true });
    }
    layer.omsP = p; // the feature behind the layer (browser checks count drawn features through box.__omsMap)
    layer.on('click', () => onPick(p, latlng, isLine));
    if (group === 'lines') items.push({ layer, p }); else layer.addTo(lg);
    (idx[p.mrid] ||= []).push({ layer, isLine, base, orig: base, latlng, p });
  }
  const pts = group === 'distribution_transformers' ? (fc.features || []).filter((f) => f.geometry?.type === 'Point').map((f) => [f.geometry.coordinates[1], f.geometry.coordinates[0]]) : null;
  return { lg, items: group === 'lines' ? items : null, pts };
}
const frontAll = (lg) => lg.eachLayer((l) => (l.eachLayer ? frontAll(l) : l.bringToFront && l.bringToFront()));

const TRACE_MAX_ZOOM = 17;     // fly-to-fit cap for any trace
const SWITCH_MARKS_MAX = 400;  // switch markers drawn for one trace (the list in the card has them all)
const DECIDE_ROLES = ['system_admin', 'dms_operator', 'configuration_engineer'];
const TOUR_KEY = 'oms.map.tour.v1', TIP_KEY = 'oms.map.tip.v1';
const TOUR_STEPS = [
  [null], ['[data-tour="region"]'], ['[data-tour="search"]'], ['[data-tour="layers"]'], ['[data-tour="map"]'], ['[data-tour="nca"]'], ['[data-tour="key"]'],
];
// first point of a GeoJSON geometry, as [lat, lon]
const firstLatLng = (g) => {
  if (!g) return null;
  const c = g.type === 'Point' ? g.coordinates : g.type === 'LineString' ? g.coordinates[0] : g.type === 'MultiLineString' ? g.coordinates[0]?.[0] : null;
  return c ? [c[1], c[0]] : null;
};
// the middle of a line (or the point), for a marker placed on it
const midLatLng = (g) => {
  if (!g) return null;
  const cs = g.type === 'Point' ? [g.coordinates] : g.type === 'LineString' ? g.coordinates : g.type === 'MultiLineString' ? g.coordinates.flat() : [];
  const c = cs[Math.floor(cs.length / 2)];
  return c ? [c[1], c[0]] : null;
};
const TWIN_SAME_SPOT_M = 25;   // search: a flat asset this close to its topology twin is the same marker on screen
const STACK_M = 2;             // topology devices closer than this are drawn over each other: a click offers them all
// One stable colour per crew (it keeps its colour as its status changes). The only source of a crew's
// colour: its marker ring, its trail and its route all use it, so they can never disagree.
const CREW_COLORS = ['#e11d48', '#7c3aed', '#0891b2', '#ca8a04', '#16a34a', '#db2777', '#2563eb', '#ea580c'];
const crewColor = (id) => { let h = 0; for (let i = 0; i < String(id).length; i++) h = (h * 31 + String(id).charCodeAt(i)) >>> 0; return CREW_COLORS[h % CREW_COLORS.length]; };
// Crew routes: why a crew with a job has no line to draw (GET /api/crew-routes states).
const ROUTE_STATE_TEXT = {
  at_site: 'at the incident', no_position: 'no GPS position yet', no_incident_location: 'incident has no location',
  off_network: 'crew is over 3 km from any mapped road', incident_off_network: 'incident is over 3 km from any mapped road',
  no_route: 'no road route found', no_graph: 'road graph not generated on the server',
};
const fmtKm = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);
const fmtEta = (s) => { const min = Math.max(1, Math.round(s / 60)); return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`; };
const routeText = (r) => (r.state === 'ok' ? `${fmtKm(r.meters)} · ${fmtEta(r.seconds)}` : ROUTE_STATE_TEXT[r.state] || r.state);
// The cached route starts where the crew was when it was computed (it is redone only every 75 m): draw it
// from the crew's current position instead, joining the route at the nearest point on it.
function routeAhead(coords, here) {
  if (!here || coords.length < 2) return coords;
  const kx = Math.cos(here[0] * Math.PI / 180);
  let best = { d: Infinity, i: 0, p: coords[0] };
  for (let i = 0; i < coords.length - 1; i++) {
    const [aLat, aLon] = coords[i], [bLat, bLon] = coords[i + 1];
    const dx = (bLon - aLon) * kx, dy = bLat - aLat, len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, (((here[1] - aLon) * kx) * dx + (here[0] - aLat) * dy) / len2)) : 0;
    const p = [aLat + dy * t, aLon + (bLon - aLon) * t];
    const d = ((here[1] - p[1]) * kx) ** 2 + (here[0] - p[0]) ** 2;
    if (d < best.d) best = { d, i, p };
  }
  return [here, best.p, ...coords.slice(best.i + 1)];
}
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const routeIcon = (text, col) => L.divIcon({ className: '', html: `<span class="mk-route" style="--r:${col}">${esc(text)}</span>`, iconSize: [0, 0], iconAnchor: [0, 0] });

// A crew QR asset scan: a small purple diamond.
const SCAN_ICON = () => L.divIcon({ className: '', html: '<div style="width:11px;height:11px;background:#6b3fa0;border:2px solid #fff;transform:rotate(45deg);box-shadow:0 1px 4px rgba(15,27,45,.45)"></div>', iconSize: [14, 14], iconAnchor: [7, 7] });

// mapFocus: { kind: 'scan', id, lat, lon, at } from another screen (Incidents' asset scans).
export default function NetworkMap({ mapFocus, clearMapFocus } = {}) {
  const { t, lang } = useT();
  const [regionList, setRegionList] = useState(null); // GET /network/regions (null = loading)
  const [regionId, setRegionId] = useState(REGION_DEFAULT);
  const regionRef = useRef(REGION_DEFAULT);
  const [feederList, setFeederList] = useState([]);   // feeders of the region, with equipment counts
  const [netOn, setNetOn] = useState(() => loadToggles(REGION_DEFAULT).net);
  const [feedersOff, setFeedersOff] = useState(() => new Set(loadToggles(REGION_DEFAULT).feedersOff));
  const [layers, setLayers] = useState(() => loadToggles(REGION_DEFAULT).ops); // operations overlays
  const [srcOn, setSrcOn] = useState(() => loadToggles(REGION_DEFAULT).source.on);       // "Use nearest busbar as source"
  const [srcErr, setSrcErr] = useState(null);           // a failed confirm / pick (e.g. 403 for a viewer)
  const [subsOpen, setSubsOpen] = useState(false);     // the loaded-substations list at the top of the panel, collapsed by default
  const [srcPick, setSrcPick] = useState({});         // substation mRID -> busbar chosen in the list, applied with the button
  const [srcReason, setSrcReason] = useState({});       // substation mRID -> reason typed for a busbar change
  const [whatIfOff, setWhatIfOff] = useState(() => new Set()); // substations switched off in THIS browser only (what-if, never saved)
  const [srcBusy, setSrcBusy] = useState(null);         // substation mRID being saved
  const [sourceInfo, setSourceInfo] = useState(null);  // GET /network/source
  const [energy, setEnergy] = useState(null);          // GET /network/energised, as sets
  const [dq, setDq] = useState(null);                  // GET /network/data-quality
  const [dqOpen, setDqOpen] = useState(false);
  const [areas, setAreas] = useState([]);              // offline-map areas (api.mapRegions), for "Jump to area"
  const srcMarker = useRef([]);
  const [panelCollapsed, setPanelCollapsed] = useState(() => !!lsGet('oms.map.panelCollapsed', false));
  const [secOpen, setSecOpen] = useState(() => ({ ...SECTIONS_DEFAULT, ...lsGet('oms.map.sections', {}) }));
  const [legendOpen, setLegendOpen] = useState(false);
  const [energyShow, setEnergyShow] = useState({ energised: true, deEnergised: true, notConnected: true });
  const [floatOpen, setFloatOpen] = useState(false); // the small card over the map for a device clicked there
  const shellRef = useRef(null), listRef = useRef(null);
  const [layerState, setLayerState] = useState({}); // `${region}|${group}` -> 'loading' | 'error'
  const [zoom, setZoom] = useState(null);           // map zoom, for transformer clustering
  const clusterRef = useRef(null);
  const [version, setVersion] = useState(0);         // bumped when a layer finished loading
  const inc = useLiveIncidents(); // shared live list, updated in place from socket events
  const [crews, setCrews] = useState([]);
  const [sel, setSel] = useState(null);
  const [ready, setReady] = useState(false);
  const [query, setQuery] = useState('');
  const [netHits, setNetHits] = useState([]);
  const [openResults, setOpenResults] = useState(false);
  // NCA trace: { kind, for (the device whose card shows it), from, to, data } or { kind, for, from, to, error }
  const [trace, setTrace] = useState(null);
  const [basemapDown, setBasemapDown] = useState(false); // in-house basemap could not load; OMS layers still shown
  const [traceBusy, setTraceBusy] = useState(false);   // the trace kind running, or false
  const [picking, setPicking] = useState(null);        // "path to another device": { from, label } while waiting for the 2nd click
  const [whatIf, setWhatIf] = useState([]);            // switches assumed open (this browser only, never switched)
  const [swData, setSwData] = useState(null);          // GET /network/nca/switches (null = loading, { error } = failed)
  const [swTick, setSwTick] = useState(0);             // bumped after a decision to reload the list
  const [tourOpen, setTourOpen] = useState(() => !lsGet(TOUR_KEY, false));
  const [tipOpen, setTipOpen] = useState(() => !lsGet(TIP_KEY, false));
  const [trailWin, setTrailWin] = useState(DEFAULT_WINDOW); // how far back trails reach
  const [trailCrew, setTrailCrew] = useState(null);         // null = every crew, else one crew id
  const [trails, setTrails] = useState({});                 // crew id -> normalised GPS fixes
  const [trailBusy, setTrailBusy] = useState(false);
  const [trailFailed, setTrailFailed] = useState(false);
  const [scans, setScans] = useState([]);                   // crew QR asset scans (last 7 days)
  const [routes, setRoutes] = useState([]);                 // GET /api/crew-routes: one per crew with a job
  const [routesErr, setRoutesErr] = useState(null);         // last crew-routes request failed: why
  const [regionsFailed, setRegionsFailed] = useState(false);

  const boxRef = useRef();
  const mapRef = useRef(null);
  const groups = useRef({});        // operations overlays: incidents, crews, trails, scans
  const cache = useRef({});         // `${region}|${group}` -> { lg, sub }
  const inflight = useRef(new Set());
  const crewMarkers = useRef(new Map()); // crew id -> { m, crew, at, heading, raf }
  const hiRef = useRef(null);
  const topoIdx = useRef({});       // mrid -> [{ layer, isLine, base, latlng, p }] for every loaded network feature
  const traceLayer = useRef(null);  // the active trace drawn over the network (own pane), with its markers
  const decideLayer = useRef(null); // "?" markers of switches needing a decision
  const selRef = useRef(null); selRef.current = sel;
  const pickingRef = useRef(null); pickingRef.current = picking;
  const runTraceRef = useRef(null); // the latest runTrace, for handlers bound when a layer was built
  const trailsOnRef = useRef(false), trailCrewRef = useRef(null), trailWinRef = useRef(DEFAULT_WINDOW);
  const trailTimers = useRef({}), trailFit = useRef(null);
  const routeLines = useRef(new Map()); // crew id -> { casing, line, label, text }
  const routesOnRef = useRef(false), routesTimer = useRef(null);

  useEffect(() => { api.networkRegions().then((r) => setRegionList(r.regions || [])).catch(() => { setRegionList([]); setRegionsFailed(true); }); }, []);
  useEffect(() => { setFeederList([]); api.networkLayerCounts(regionId).then((r) => setFeederList(r.feeders || [])).catch(quiet('map.layer-counts')); }, [regionId]);
  // each region remembers its own toggles in this browser
  useEffect(() => { saveToggles(regionRef.current, { net: netOn, ops: layers, feedersOff: [...feedersOff], source: { on: srcOn, mrid: null } }); }, [netOn, layers, feedersOff, srcOn]);
  useEffect(() => { setSourceInfo(null); setEnergy(null); setDq(null); api.networkSource(regionId).then(setSourceInfo).catch(() => setSourceInfo({ supported: false, reason: 'could not load the source', candidates: [] })); }, [regionId]);
  useEffect(() => { if (dqOpen && !dq) api.networkDataQuality(regionId).then(setDq).catch(quiet('map.data-quality')); }, [dqOpen, dq, regionId]);
  useEffect(() => { api.mapRegions().then((r) => setAreas(r.regions || [])).catch(quiet('map.regions')); }, []);
  // The source of each loaded substation: its persisted designation (GET /network/source -> designation; the importer
  // writes the nearest busbar as 'auto-default', flagged until an operator confirms it or picks another), else the nearest
  // busbar when the database has no designation table. Energisation runs from all of them at once.
  // Each source is used only while it is in service for everyone (enabled, stored on the server) and not switched off
  // in this browser's what-if.
  const srcRows = (sourceInfo?.supported ? sourceInfo.substations || [] : []).map((sub) => {
    const d = sub.designation || null;
    const mrid = d ? d.busbar : sub.default?.mrid ?? null;
    const bar = mrid ? (sub.candidates || []).find((c) => c.mrid === mrid) || null : null;
    const enabled = d ? d.enabled !== false : true;
    return { sub, d, mrid, bar, enabled, inUse: !!mrid && enabled && !whatIfOff.has(sub.mrid) };
  });
  const sourceMrids = [...new Set(srcRows.filter((r) => r.inUse).map((r) => r.mrid))].sort();
  const myRoles = currentUser().roles || [];
  const canDesignate = ['system_admin', 'dms_operator'].some((r) => myRoles.includes(r));
  const canToggle = ['oms_operator', 'dms_operator', 'system_admin'].some((r) => myRoles.includes(r));
  const canDecide = DECIDE_ROLES.some((r) => myRoles.includes(r));
  const srcKey = sourceMrids.join(',');
  const srcActive = srcOn && sourceMrids.length > 0;
  const whatIfKey = whatIf.join(',');
  // Energised colours come from the same derived topology as the traces (and honour the what-if), so a trace and the
  // colours never disagree. A region the NCA cannot serve falls back to the older energisation endpoint.
  useEffect(() => {
    if (!srcActive) { setEnergy(null); return undefined; }
    let dead = false;
    const keep = (r, nca) => { if (!dead) setEnergy({ nca, source: r.source, counts: r.counts, off: new Set([...r.deEnergised, ...r.notConnected]), de: new Set(r.deEnergised), nc: new Set(r.notConnected) }); };
    api.ncaEnergised(regionId, sourceMrids, whatIf).then((r) => keep(r, true))
      .catch(() => api.networkEnergised(regionId, srcKey).then((r) => keep(r, false)))
      .catch(() => { if (!dead) setEnergy(null); });
    return () => { dead = true; };
  }, [srcActive, srcKey, regionId, whatIfKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // the switches needing an operator's decision (and the decided ones), per region
  useEffect(() => {
    let dead = false;
    setSwData(null);
    api.ncaSwitches(regionId).then((r) => { if (!dead) setSwData(r); })
      .catch((e) => { if (!dead) setSwData({ error: /no live network/.test(e.data?.error || '') ? 'unsupported' : (e.data?.message || e.data?.error || e.message) }); });
    return () => { dead = true; };
  }, [regionId, swTick]);
  const swPending = useMemo(() => new Set((swData?.pending || []).map((s) => s.mrid)), [swData]);
  // Confirm a substation's busbar, or designate another (a reason is required for a change); stored for everyone, with history.
  const srcCall = async (substation, fn) => {
    setSrcErr(null); setSrcBusy(substation);
    try { await fn(); setSourceInfo(await api.networkSource(regionId)); return true; }
    catch (e) { setSrcErr(e.status === 403 ? tOr('map.srcNoRight', 'Your role may not change this source.') : e.data?.message || e.message); return false; }
    finally { setSrcBusy(null); }
  };
  const designate = (substation, busbar, change = false) => {
    const reason = (srcReason[substation] || '').trim();
    if (change && !reason) { setSrcErr(tOr('map.srcReasonNeeded', 'Enter a reason before changing the source busbar.')); return Promise.resolve(false); }
    return srcCall(substation, () => api.networkDesignateSource({ region: regionId, substation, busbar, reason }))
      .then((ok) => { if (ok && change) { setSrcReason((v) => ({ ...v, [substation]: '' })); setSrcPick((v) => ({ ...v, [substation]: '' })); } return ok; });
  };
  const setInService = (substation, enabled) => srcCall(substation, () => api.networkSourceEnabled({ region: regionId, substation, enabled, reason: (srcReason[substation] || '').trim() }));
  const loadLive = () => { api.crews().then(setCrews); }; // incidents: the shared live list (useLiveIncidents)
  useEffect(() => { loadLive(); }, []);
  const loadScans = () => api.recentAssetScans(7).then(setScans).catch(quiet('map.asset-scans'));
  useEffect(() => { loadScans(); }, []);
  useLiveRefresh(['crew.job.updated'], loadScans); // a new scan publishes its job
  // A crew.updated event carries the full crew row; merge it in place rather
  // than refetching everything, so position fixes reach the map immediately.
  useEffect(() => {
    const h = (c) => {
      if (!c || !c.id) return;
      setCrews((list) => (list.some((x) => x.id === c.id) ? list.map((x) => (x.id === c.id ? { ...x, ...c } : x)) : [...list, c]));
      setSel((s) => (s && s.kind === 'crew' && s.id === c.id ? { ...s, ...c } : s));
    };
    socket.on('crew.updated', h);
    return () => socket.off('crew.updated', h);
  }, []);
  useEffect(() => { if (sel && sel.kind === 'incident') setSel((s) => ({ ...s, ...(inc.find((i) => i.id === s.id) || {}) })); }, [inc]); // eslint-disable-line

  const region = regionList?.find((r) => r.id === regionId) || null;
  const counts = region?.counts || {};
  const drawn = region?.drawn || {};
  const regionBounds = region?.bbox?.every(Number.isFinite) ? L.latLngBounds([region.bbox[1], region.bbox[0]], [region.bbox[3], region.bbox[2]]) : null;

  // live search over incidents and crews (network rows are searched in the database, below)
  const liveIndex = useMemo(() => {
    const out = [];
    inc.forEach((i) => i.lat && i.lon && out.push({ type: 'Incident', kind: 'incident', label: i.id, sub: i.zone, lat: i.lat, lon: i.lon, ref: i }));
    crews.forEach((c) => c.lat && c.lon && out.push({ type: 'Crew', kind: 'crew', label: c.name, sub: tOr(`map.cs.${c.status}`, (c.status || '').replace('_', ' ')), lat: c.lat, lon: c.lon, ref: c }));
    return out;
  }, [inc, crews, lang]);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) { setNetHits([]); return undefined; }
    let dead = false;
    const id = setTimeout(() => {
      api.networkSearch(regionId, q).then((r) => { if (!dead) setNetHits(r.results || []); }).catch(() => { if (!dead) setNetHits([]); });
    }, 200);
    return () => { dead = true; clearTimeout(id); };
  }, [query, regionId]);
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const live = liveIndex.filter((it) => it.label.toLowerCase().includes(q))
      .sort((a, b) => (b.label.toLowerCase().startsWith(q) - a.label.toLowerCase().startsWith(q)) || a.label.localeCompare(b.label));
    const net = netHits.map((h) => ({ type: h.type, kind: 'net', label: String(h.label), sub: h.label !== h.mrid ? h.mrid : (h.assetClass || ''), lat: h.lat, lon: h.lon, bbox: h.bbox, group: h.group, ref: h }));
    return [...live, ...net].slice(0, 30);
  }, [query, liveIndex, netHits]);
  const [activeIdx, setActiveIdx] = useState(0);
  // Move focus to the details panel when a feature is chosen (search, or Enter on a marker),
  // so keyboard and screen-reader users land on what they opened.
  const detailRef = useRef(null);
  const selKey = sel ? `${sel.kind}:${sel.id || sel.mrid || sel.label || ''}` : '';
  useEffect(() => { if (selKey) detailRef.current?.focus({ preventScroll: true }); }, [selKey]);

  // create the Leaflet map once
  useEffect(() => {
    if (mapRef.current || !boxRef.current) return undefined;
    // canvas renderer for every network layer; tolerance makes thin lines easy to click
    const map = L.map(boxRef.current, { preferCanvas: true, renderer: L.canvas({ padding: 0.5, tolerance: 6 }), zoomControl: false, attributionControl: true, maxZoom: 19, zoomSnap: 0.25, wheelPxPerZoomLevel: 90 });
    map.setView([30.2955, 78.0735], 14); // Dehradun until the region's box arrives
    // role=application makes NVDA/JAWS switch to focus mode on the map, so the arrow / + / - keys reach
    // Leaflet's keyboard panning and zoom instead of being used for reading (WCAG 2.1.1).
    const box = map.getContainer();
    box.setAttribute('role', 'application');
    box.setAttribute('aria-roledescription', tt('map.ariaRole'));
    box.setAttribute('aria-label', tt('map.ariaMap'));
    // Basemap: vector map from the in-house map server, reached through the OMS backend (/api/map), so the
    // normal login protects it and nothing is loaded from the public internet. A basemap failure must never
    // take the OMS layers down with it: the map shows a notice instead (VITE_BASEMAP_FALLBACK=osm: OpenStreetMap).
    let alive = true, gl = null, glLoaded = false, failed = false;
    const basemapFailed = (why) => {
      if (!alive || failed) return;
      failed = true;
      console.error('[map] basemap unavailable; showing OMS layers without it:', why);
      if (gl) { try { map.removeLayer(gl); } catch { /* already gone */ } }
      if (OSM_FALLBACK) L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap', opacity: 0.92 }).addTo(map);
      setBasemapDown(true);
    };
    try {
      gl = L.maplibreGL({
        style: '/api/map/style.json',
        attributionControl: { customAttribution: 'Spintech' },
        transformRequest: (url) => (new URL(url, location.href).pathname.startsWith('/api/map/') ? { url, headers: authHeader() } : undefined),
      }).addTo(map);
      const glMap = gl.getMaplibreMap();
      let tileErrors = 0;
      glMap.on('load', () => { glLoaded = true; });
      glMap.on('data', (e) => { if (e?.tile) tileErrors = 0; });
      glMap.on('error', (e) => {
        if (!e?.tile) { if (!glLoaded) basemapFailed(e?.error || e); }
        else if (glLoaded && ++tileErrors >= 10) basemapFailed(e?.error || e);
      });
    } catch (e) { basemapFailed(e); }
    map.attributionControl.setPrefix(false);
    map.on('zoomend', () => setZoom(map.getZoom()));
    L.control.zoom({ position: 'bottomright', zoomInTitle: t('map.zoomIn'), zoomOutTitle: t('map.zoomOut') }).addTo(map);
    ['incidents', 'crews', 'trails', 'scans', 'routes'].forEach((k) => (groups.current[k] = L.layerGroup()));
    crewMarkers.current.clear();
    routeLines.current.clear();
    groups.current.built = true;
    mapRef.current = map;
    box.__omsMap = map; // test hook: lets a browser check read the map bounds
    setReady(true);
    // Keep BOTH renderers the size of the box. The box's height is set after the map starts (fit() below,
    // the docked panel, fonts), and L.maplibreGL does not resize its own canvas on Leaflet's invalidateSize:
    // the basemap then stays at its first, shorter size and the bottom of the map is blank while the network
    // lines (Leaflet's canvas) carry on below it.
    let raf = 0;
    const resizeAll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!alive) return;
        map.invalidateSize({ pan: false });
        try { gl?.getMaplibreMap()?.resize(); } catch { /* basemap removed */ }
        try { gl?._update?.(); } catch { /* older plugin */ }
      });
    };
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resizeAll) : null;
    ro?.observe(box);
    map.on('resize', resizeAll);
    resizeAll();
    return () => { alive = false; cancelAnimationFrame(raf); ro?.disconnect(); map.remove(); mapRef.current = null; };
  }, [regionList === null]); // eslint-disable-line -- the map box exists only once the regions have loaded

  // fit the region's box: on open (Dehradun, every time) and on every region switch
  const fittedFor = useRef(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !regionBounds || fittedFor.current === regionId) return;
    fittedFor.current = regionId;
    map.fitBounds(regionBounds.pad(0.05), { animate: false });
  }, [ready, regionList, regionId]); // eslint-disable-line

  // Network layers: load a toggled group once, then show / hide it; only the current region is on the map.
  useEffect(() => {
    const map = mapRef.current; if (!ready || !map) return;
    const want = new Set(NET_GROUPS.filter((g) => netOn[g]).map(fetchGroup));
    for (const fg of want) {
      const key = `${regionId}|${fg}`;
      if (cache.current[key] || inflight.current.has(key) || layerState[key] === 'error') continue;
      inflight.current.add(key);
      setLayerState((s) => ({ ...s, [key]: 'loading' }));
      api.networkLayer(regionId, fg).then((fc) => {
        cache.current[key] = buildGroup(fg, fc, { idx: topoIdx.current, onPick: pickNet });
        setLayerState((s) => { const n = { ...s }; delete n[key]; return n; });
      }).catch(() => setLayerState((s) => ({ ...s, [key]: 'error' })))
        .finally(() => { inflight.current.delete(key); setVersion((v) => v + 1); });
    }
    let added = false;
    for (const [key, e] of Object.entries(cache.current)) {
      const [r, fg] = key.split('|');
      const clustered = fg === 'distribution_transformers' && e.pts && e.pts.length >= CLUSTER_MIN_POINTS && (zoom ?? map.getZoom()) < CLUSTER_BELOW_ZOOM;
      const on = r === regionId && want.has(fg) && !clustered;
      if (e.items) { // lines: each one is shown when its type, voltage and feeder toggles are all on
        for (const it of e.items) {
          const show = on && lineShown(it.p, netOn, feedersOff), has = e.lg.hasLayer(it.layer);
          if (show && !has) { e.lg.addLayer(it.layer); added = true; } else if (!show && has) e.lg.removeLayer(it.layer);
        }
      }
      if (on && !map.hasLayer(e.lg)) { e.lg.addTo(map); added = true; }
      if (!on && map.hasLayer(e.lg)) map.removeLayer(e.lg);
    }
    // canvas draws in add order: keep devices above lines after anything new was added
    if (added) NET_ORDER.slice(1).forEach((fg) => { const e = cache.current[`${regionId}|${fg}`]; if (e && map.hasLayer(e.lg)) frontAll(e.lg); });
  }, [netOn, feedersOff, regionId, ready, version, regionList, layerState, zoom]); // eslint-disable-line

  // the transformer clusters, rebuilt per zoom level while they are in use
  useEffect(() => {
    const map = mapRef.current; if (!ready || !map) return;
    if (clusterRef.current) { map.removeLayer(clusterRef.current); clusterRef.current = null; }
    const e = cache.current[`${regionId}|distribution_transformers`];
    const z = zoom ?? map.getZoom();
    if (!e || !e.pts || !netOn.distribution_transformers || e.pts.length < CLUSTER_MIN_POINTS || z >= CLUSTER_BELOW_ZOOM) return;
    clusterRef.current = clusterLayer(map, e.pts, z).addTo(map);
  }, [zoom, regionId, ready, version, netOn.distribution_transformers]); // eslint-disable-line

  // The source marker, and grey for what the chosen source does not energise (off: topology only, normal colours).
  useEffect(() => {
    const map = mapRef.current; if (!map) return undefined;
    const clear = () => { srcMarker.current.forEach((m) => map.removeLayer(m)); srcMarker.current = []; };
    clear();
    if (!srcActive) return undefined;
    for (const { sub, bar } of srcRows) {
      if (!bar || !Number.isFinite(bar.lat)) continue;
      srcMarker.current.push(L.marker([bar.lat, bar.lon], { icon: L.divIcon({ className: '', html: '<div class="mk-source" data-source="1">⚡</div>', iconSize: [28, 28], iconAnchor: [14, 14] }), zIndexOffset: 2800 })
        .bindTooltip(`Source of ${clean(sub.name) || sub.mrid}: ${bar.name || bar.mrid} · ${bar.mrid} · ${bar.voltageKv ?? '?'} kV`).addTo(map));
    }
    return clear;
  }, [srcActive, srcKey, ready]); // eslint-disable-line
  const energyOff = energy ? energy.off : null;
  // grey for what the source does not energise; the Energised / De-energised / Not connected chips hide a whole class
  useEffect(() => {
    const NON_EQ = new Set(['substation', 'usage_point', 'node']);
    Object.entries(topoIdx.current).forEach(([mrid, list]) => list.forEach((tl) => {
      if (!tl.orig || !tl.layer.setStyle) return;
      const st = !energy || NON_EQ.has(tl.p?.assetClass) ? null : energy.nc.has(mrid) ? 'notConnected' : energy.de.has(mrid) ? 'deEnergised' : 'energised';
      const hidden = !!st && !energyShow[st];
      const next = hidden ? { ...tl.orig, opacity: 0, fillOpacity: 0 }
        : st && st !== 'energised' ? (tl.isLine ? { ...tl.orig, color: GREY, opacity: 0.55 } : { ...tl.orig, fillColor: GREY, fillOpacity: 0.55, opacity: 0.6 }) : tl.orig;
      tl.layer.options.interactive = !hidden;
      if (tl.base !== next) { tl.base = next; tl.layer.setStyle(next); }
    }));
  }, [energyOff, version, energyShow]); // eslint-disable-line

  // operations overlays on / off
  useEffect(() => {
    const map = mapRef.current; if (!map || !groups.current.built) return;
    Object.entries(layers).forEach(([k, on]) => {
      const g = groups.current[k]; if (!g) return;
      if (on && !map.hasLayer(g)) g.addTo(map);
      if (!on && map.hasLayer(g)) map.removeLayer(g);
    });
  }, [layers, ready]);

  // ---- What is drawn over the network: the active trace, or the lines at a switch being decided ----
  // The overlay has its own pane above the network canvas, so a trace is never hidden under a layer that loads later.
  // The pane ignores the mouse: clicks and tooltips still reach the network underneath. Everything not in the overlay is
  // dimmed, so the answer stands out.
  const decSw = sel?.kind === 'switchDecision' ? sel.sw : null;
  const overlay = useMemo(() => {
    if (trace?.data) {
      const d = trace.data;
      const sw = trace.kind === 'section' ? (d.boundary_switches || []) : (d.switches_on_path || []);
      const names = new Map(d.elements.map((e) => [e.mrid, e]));
      return { kind: 'trace', color: TRACE_COLOR[trace.kind], geo: d.geometry, names,
        hit: new Set([...d.elements.map((e) => e.mrid), ...(trace.kind === 'feeder' ? [] : [d.from]), ...(d.to ? [d.to] : [])]),
        origin: trace.kind === 'feeder' ? null : d.from, to: d.to || null,
        marks: sw.filter((m) => m !== d.from && m !== d.to).slice(0, SWITCH_MARKS_MAX) };
    }
    if (decSw && swData?.geometry) {
      const sw = decSw, ids = new Set([sw.mrid, ...sw.lines.map((l) => l.mrid)]);
      return { kind: 'decision', sw, hit: ids, names: new Map(sw.lines.map((l) => [l.mrid, l])),
        geo: { type: 'FeatureCollection', features: swData.geometry.features.filter((f) => ids.has(f.properties.mrid)) } };
    }
    return null;
  }, [trace, decSw, swData]);
  const overlayBounds = useRef(null);
  const ncaRenderer = useRef(null);
  const fitOverlay = (animate = true) => {
    const map = mapRef.current, b = overlayBounds.current;
    if (map && b?.isValid()) map.flyToBounds(b.pad(0.2), { maxZoom: TRACE_MAX_ZOOM, duration: animate ? 0.6 : 0 });
  };
  // dim what is not in the overlay (again whenever a layer loads or the energised colours change)
  useEffect(() => {
    const v = overlay;
    Object.entries(topoIdx.current).forEach(([mrid, list]) => list.forEach((tl) => {
      if (!tl.base || !tl.layer.setStyle) return; // substation markers are not restyled
      if (!v || v.hit.has(mrid)) { tl.layer.setStyle(tl.base); return; }
      tl.layer.setStyle(tl.isLine ? { ...tl.base, opacity: Math.min(tl.base.opacity ?? 0.9, 0.2) }
        : { ...tl.base, fillOpacity: Math.min(tl.base.fillOpacity ?? 0.95, 0.15), opacity: Math.min(tl.base.opacity ?? 1, 0.2) });
    }));
  }, [overlay, ready, version, energyOff, energyShow]); // eslint-disable-line react-hooks/exhaustive-deps
  // draw the overlay and fit the map to it
  useEffect(() => {
    const map = mapRef.current; if (!map) return;
    if (traceLayer.current) { map.removeLayer(traceLayer.current); traceLayer.current = null; }
    overlayBounds.current = null;
    const v = overlay; if (!v) return;
    if (!map.getPane('ncaPane')) { const p = map.createPane('ncaPane'); p.style.zIndex = 450; p.style.pointerEvents = 'none'; }
    if (!ncaRenderer.current || ncaRenderer.current.map !== map) ncaRenderer.current = { map, r: L.canvas({ pane: 'ncaPane', padding: 0.5 }) };
    const renderer = ncaRenderer.current.r;
    const g = L.layerGroup(), b = L.latLngBounds([]);
    const lineIdx = v.kind === 'decision' ? new Map(v.sw.lines.map((l, i) => [l.mrid, i])) : null;
    const colorOf = (m) => (lineIdx ? (lineIdx.has(m) ? LINE_COLORS[lineIdx.get(m) % LINE_COLORS.length] : DECISION_COLOR) : v.color);
    const mk = (cls, size, html = '') => L.divIcon({ className: '', html: `<div class="${cls}">${html}</div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
    const where = new Map();
    const lines = [], points = [];
    for (const f of v.geo?.features || []) {
      const m = f.properties.mrid, geom = f.geometry;
      if (!geom) continue;
      where.set(m, geom);
      if (geom.type === 'Point') points.push(f); else lines.push(f);
    }
    // halo first (white, wide), then the colour: readable on any basemap and over any feeder colour
    for (const f of lines) {
      const ll = (f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates]).map((part) => part.map(([lo, la]) => [la, lo]));
      L.polyline(ll, { renderer, interactive: false, color: '#ffffff', weight: 10, opacity: 0.85, lineCap: 'round', lineJoin: 'round' }).addTo(g);
      L.polyline(ll, { renderer, interactive: false, color: colorOf(f.properties.mrid), weight: 5, opacity: 1, lineCap: 'round', lineJoin: 'round' }).addTo(g);
      ll.flat().forEach((p) => b.extend(p));
    }
    for (const f of points) {
      const ll = [f.geometry.coordinates[1], f.geometry.coordinates[0]], m = f.properties.mrid;
      b.extend(ll);
      if (m === v.origin || m === v.to || (v.kind === 'decision' && m === v.sw.mrid)) continue; // drawn as a marker below
      L.circleMarker(ll, { renderer, interactive: false, radius: isSwitchClass(f.properties.class) ? 6.5 : 5, color: '#ffffff', weight: 2, fillColor: colorOf(m), fillOpacity: 1 }).addTo(g);
    }
    const nameOf = (m) => { const e = v.names.get(m); return e ? `${e.class || ''} ${realName(e.name) || m}`.trim() : m; };
    if (v.kind === 'trace') {
      v.marks.forEach((m) => { const p = midLatLng(where.get(m)); if (p) L.marker(p, { icon: mk('mk-bound', 20), zIndexOffset: 2500 }).bindTooltip(tt('map.ttSwitchOnPath', { cls: v.names.get(m)?.class || '', name: realName(v.names.get(m)?.name) || m })).addTo(g); });
      const o = v.origin && (firstLatLng(where.get(v.origin)) || (topoIdx.current[v.origin]?.[0]?.latlng));
      if (o) L.marker(o, { icon: mk('mk-origin', 22), zIndexOffset: 3000 }).bindTooltip(tt('map.ttOrigin')).addTo(g);
      const to = v.to && (firstLatLng(where.get(v.to)) || topoIdx.current[v.to]?.[0]?.latlng);
      if (to) L.marker(to, { icon: mk('mk-origin mk-to', 22), zIndexOffset: 3000 }).bindTooltip(nameOf(v.to)).addTo(g);
    } else {
      v.sw.lines.forEach((l, i) => { const p = midLatLng(where.get(l.mrid)); if (p) L.marker(p, { icon: mk('nca-num', 22, String(i + 1)), zIndexOffset: 2600, keyboard: false }).bindTooltip(nameOf(l.mrid)).addTo(g); });
      const s = firstLatLng(where.get(v.sw.mrid)) || topoIdx.current[v.sw.mrid]?.[0]?.latlng;
      if (s) { b.extend(s); L.marker(s, { icon: mk('mk-decide on', 26, '?'), zIndexOffset: 3000 }).bindTooltip(`${v.sw.class} ${realName(v.sw.name) || v.sw.mrid}`).addTo(g); }
    }
    g.addTo(map); traceLayer.current = g;
    overlayBounds.current = b;
    fitOverlay();
  }, [overlay, ready]); // eslint-disable-line react-hooks/exhaustive-deps
  // "?" on the map for each switch that needs a decision, while the tracing section is open
  useEffect(() => {
    const map = mapRef.current; if (!map) return undefined;
    if (decideLayer.current) { map.removeLayer(decideLayer.current); decideLayer.current = null; }
    if (!secOpen.nca || !swData?.pending?.length || trace) return undefined;
    const at = new Map((swData.geometry?.features || []).map((f) => [f.properties.mrid, f.geometry]));
    const g = L.layerGroup();
    for (const s of swData.pending) {
      const p = firstLatLng(at.get(s.mrid)); if (!p) continue;
      L.marker(p, { icon: L.divIcon({ className: '', html: `<div class="mk-decide${sel?.sw?.mrid === s.mrid ? ' on' : ''}" data-mrid="${s.mrid}">?</div>`, iconSize: [20, 20], iconAnchor: [10, 10] }), zIndexOffset: 2700,
        title: tt('nca.decMarker', { name: `${s.class} ${realName(s.name) || s.mrid}` }) })
        .on('click', () => openDecisionRef.current?.(s)).addTo(g);
    }
    g.addTo(map); decideLayer.current = g;
    return () => { if (decideLayer.current) { map.removeLayer(decideLayer.current); decideLayer.current = null; } };
  }, [swData, secOpen.nca, ready, trace, sel]); // eslint-disable-line react-hooks/exhaustive-deps

  // rebuild incident markers on live updates
  useEffect(() => {
    const g = groups.current.incidents; if (!g) return;
    g.clearLayers();
    const isActive = (i) => !['resolved', 'closed', 'cancelled'].includes(i.status);
    const ttOf = (i) => tt('map.ttIncident', { id: i.id, sev: tOr(`sev.${i.severity}`, i.severity), status: tOr(`st.${i.status}`, String(i.status).replace('_', ' ')) });
    // Incidents at the same point (SCADA trips at one substation all carry the
    // substation's position) would hide each other: one marker per point, in the
    // worst severity, with a count; clicking it lists them.
    const stacks = new Map();
    inc.filter((i) => i.lat && i.lon).forEach((i) => {
      const k = `${Number(i.lat).toFixed(5)},${Number(i.lon).toFixed(5)}`;
      if (!stacks.has(k)) stacks.set(k, []);
      stacks.get(k).push(i);
    });
    stacks.forEach((list) => {
      list.sort((x, y) => (isActive(y) - isActive(x)) || ((SEV_RANK[y.severity] || 0) - (SEV_RANK[x.severity] || 0)) || String(y.id).localeCompare(String(x.id)));
      const top = list[0], n = list.length, live = list.some(isActive);
      const badge = n > 1 ? `<span class="mk-inc-n">${n}</span>` : '';
      const m = L.marker([top.lat, top.lon], { icon: L.divIcon({ className: '', html: `<div class="mk-inc ${live ? 'live' : ''}" style="--c:${SEVC[top.severity]}">${SEVL[top.severity] || ''}${badge}</div>`, iconSize: [18, 18], iconAnchor: [9, 9] }),
        zIndexOffset: 1000 + n, title: n > 1 ? tOr('map.ttIncidentStack', `${n} incidents here: click to list them`).replace('{n}', n) : ttOf(top) });
      if (n === 1) { m.on('click', () => select('incident', top, top.id)); m.addTo(g); return; }
      const box = document.createElement('div');
      box.className = 'mk-inc-list';
      const head = document.createElement('b'); head.textContent = tOr('map.incidentsHere', `${n} incidents at this point`).replace('{n}', n); box.appendChild(head);
      list.forEach((i) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'mk-inc-row'; b.title = ttOf(i);
        const dot = document.createElement('span'); dot.className = 'mk-inc-dot'; dot.style.background = SEVC[i.severity] || '#888';
        const txt = document.createElement('span'); txt.textContent = `${i.id} · ${i.feeder || i.substation || ''} · ${tOr(`st.${i.status}`, String(i.status).replace('_', ' '))}`;
        b.append(dot, txt);
        b.addEventListener('click', () => { m.closePopup(); select('incident', i, i.id); });
        box.appendChild(b);
      });
      m.bindPopup(box, { maxWidth: 320, autoPanPadding: [40, 40] });
      m.addTo(g);
    });
  }, [inc, ready, lang]);

  // crew QR asset scans: where each asset was scanned (lat/long from the crew's phone)
  useEffect(() => {
    const g = groups.current.scans; if (!g) return;
    g.clearLayers();
    scans.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon)).forEach((s) => {
      L.marker([s.lat, s.lon], { icon: SCAN_ICON(), zIndexOffset: 800 })
        .bindTooltip(tt('map.asset', { id: s.asset_id || s.raw_value }))
        .on('click', () => select('scan', s, tt('map.asset', { id: s.asset_id || s.raw_value })))
        .addTo(g);
    });
  }, [scans, ready, lang]);

  // Opened from another screen on a point: show the scans layer, fly there, mark it.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapFocus || !ready || !map) return;
    setLayers((l) => ({ ...l, scans: true }));
    map.flyTo([mapFocus.lat, mapFocus.lon], 18, { duration: 0.6 });
    highlight(mapFocus.lat, mapFocus.lon);
    const s = scans.find((x) => x.id === mapFocus.id);
    if (s) select('scan', s, tt('map.asset', { id: s.asset_id || s.raw_value }));
    else if (!scans.length) return; // scans still loading: try again when they arrive
    clearMapFocus?.();
  }, [mapFocus, ready, scans]); // eslint-disable-line

  // Crew markers persist per crew id and glide to each new fix (Uber-style)
  // instead of being rebuilt, with the arrow turned to the direction of travel.
  useEffect(() => {
    const g = groups.current.crews; if (!g) return;
    const live = crewMarkers.current;
    const seen = new Set();
    crews.filter((c) => c.lat && c.lon).forEach((c) => {
      seen.add(c.id);
      const color = CREWC[c.status] || '#9fb0c4';
      let e = live.get(c.id);
      if (!e) {
        const m = L.marker([c.lat, c.lon], { icon: L.divIcon({ className: '', html: `<div class="mk-crew-wrap" style="--r:${crewColor(c.id)}"><div class="${crewCls(c.status)}" style="--c:${color}"></div></div>`, iconSize: [16, 16], iconAnchor: [8, 8] }), zIndexOffset: 900, title: tt('map.ttCrew', { name: c.name || c.id }) });
        e = { m, crew: c, at: Date.now(), heading: 0, raf: 0 };
        m.on('click', () => select('crew', e.crew, e.crew.name));
        // Leaflet rebuilds the icon element when the layer is toggled back on
        m.on('add', () => {
          const wrap = m.getElement()?.querySelector('.mk-crew-wrap');
          if (wrap) wrap.style.transform = `rotate(${e.heading}deg)`;
          wrap?.firstChild?.style.setProperty('--c', CREWC[e.crew.status] || '#9fb0c4');
          if (wrap?.firstChild) wrap.firstChild.className = crewCls(e.crew.status);
        });
        m.addTo(g);
        live.set(c.id, e);
        return;
      }
      e.crew = c;
      const el = e.m.getElement()?.querySelector('.mk-crew');
      if (el) { el.style.setProperty('--c', color); el.className = crewCls(c.status); }
      const from = e.m.getLatLng(), to = L.latLng(c.lat, c.lon);
      if (from.distanceTo(to) < 1) return;
      if (from.distanceTo(to) > 3) {
        // turn the short way round (350° → 10° is +20°, not -340°)
        e.heading += ((bearing(from, to) - e.heading) % 360 + 540) % 360 - 180;
        const wrap = e.m.getElement()?.querySelector('.mk-crew-wrap');
        if (wrap) wrap.style.transform = `rotate(${e.heading}deg)`;
      }
      // Spread the glide over the gap since the previous fix so movement looks
      // continuous; cap it so a crew that was offline for a while doesn't crawl.
      const now = Date.now();
      const dur = Math.min(Math.max(now - e.at, 800), 8000);
      e.at = now;
      cancelAnimationFrame(e.raf);
      const t0 = performance.now();
      const step = (t) => {
        const k = Math.min((t - t0) / dur, 1);
        e.m.setLatLng([from.lat + (to.lat - from.lat) * k, from.lng + (to.lng - from.lng) * k]);
        if (k < 1) e.raf = requestAnimationFrame(step);
      };
      e.raf = requestAnimationFrame(step);
    });
    live.forEach((e, id) => { if (!seen.has(id)) { cancelAnimationFrame(e.raf); g.removeLayer(e.m); live.delete(id); } });
  }, [crews, ready]);

  // ---- crew trails ---------------------------------------------------------------
  // The path each crew's phone has reported (GET /mobile/crews/:id/track), drawn from the
  // server's stored fixes -- including ones the phone recorded offline and uploaded later.
  const trailsOn = !!layers.trails;
  trailsOnRef.current = trailsOn; trailCrewRef.current = trailCrew; trailWinRef.current = trailWin;
  const crewIdsKey = crews.map((c) => c.id).join(',');
  const crewNamesKey = crews.map((c) => c.name).join('|');

  async function fetchTrail(id) {
    const now = Date.now();
    const rows = await api.crewTrack(id, new Date(now - windowMs(trailWinRef.current)).toISOString(), new Date(now + 60000).toISOString(), MAX_POINTS);
    return dropGpsNoise(normalizeTrack(rows));
  }
  const trailIds = () => (trailCrewRef.current ? [trailCrewRef.current] : crewIdsKey.split(',').filter(Boolean));

  // load when the layer is switched on, the window or the chosen crew changes, or crews appear
  useEffect(() => {
    if (!trailsOn) return undefined;
    let dead = false;
    setTrailBusy(true);
    Promise.all(trailIds().map((id) => fetchTrail(id).then((p) => [id, p]).catch(() => [id, null]))).then((entries) => {
      if (dead) return;
      setTrails((t) => ({ ...t, ...Object.fromEntries(entries.filter(([, p]) => p)) }));
      setTrailFailed(entries.some(([, p]) => !p));
      setTrailBusy(false);
      const want = trailFit.current, mine = entries.find(([id, p]) => id === want && p && p.length);
      if (mine && mapRef.current) { trailFit.current = null; mapRef.current.flyToBounds(L.latLngBounds(mine[1].map((p) => [p.lat, p.lon])).pad(0.25), { duration: 0.5, maxZoom: 18 }); }
    });
    return () => { dead = true; };
  }, [trailsOn, trailWin, trailCrew, crewIdsKey]); // eslint-disable-line

  // a crew just reported a position: refresh that crew's trail shortly (batched)
  useEffect(() => {
    const h = (c) => {
      if (!trailsOnRef.current || !c || !c.id) return;
      if (trailCrewRef.current && trailCrewRef.current !== c.id) return;
      clearTimeout(trailTimers.current[c.id]);
      trailTimers.current[c.id] = setTimeout(() => { fetchTrail(c.id).then((p) => setTrails((t) => ({ ...t, [c.id]: p }))).catch(quiet('map.trail')); }, 1500);
    };
    socket.on('crew.updated', h);
    return () => { socket.off('crew.updated', h); Object.values(trailTimers.current).forEach(clearTimeout); };
  }, []); // eslint-disable-line

  // keep the time window sliding even when nothing new arrives
  useEffect(() => {
    if (!trailsOn) return undefined;
    const iv = setInterval(() => { trailIds().forEach((id) => fetchTrail(id).then((p) => setTrails((t) => ({ ...t, [id]: p }))).catch(quiet('map.trail-refresh'))); }, 60000);
    return () => clearInterval(iv);
  }, [trailsOn, crewIdsKey]); // eslint-disable-line

  // draw
  useEffect(() => {
    const g = groups.current.trails; if (!g) return;
    g.clearLayers();
    const names = Object.fromEntries(crews.map((c) => [c.id, c.name]));
    (trailCrew ? [trailCrew] : Object.keys(trails)).forEach((id) => {
      const pts = trails[id]; if (!pts || !pts.length) return;
      const col = crewColor(id), nm = names[id] || id;
      const { legs, gaps } = splitTrail(pts);
      legs.forEach((leg) => { if (leg.length > 1) L.polyline(leg.map((p) => [p.lat, p.lon]), { color: col, weight: 4, opacity: 0.85, lineJoin: 'round', interactive: false }).addTo(g); });
      gaps.forEach(([a, b]) => L.polyline([[a.lat, a.lon], [b.lat, b.lon]], { color: col, weight: 2.5, opacity: 0.7, dashArray: '2 8' })
        .bindTooltip(tt('map.ttGap', { name: nm, dur: fmtDur(b.t - a.t), from: fmtClock(a.t), to: fmtClock(b.t) }), { sticky: true }).addTo(g));
      thinDots(pts).forEach((p) => L.circleMarker([p.lat, p.lon], { radius: 3.6, color: col, weight: p.late ? 2 : 1, fillColor: p.late ? '#ffffff' : col, fillOpacity: p.late ? 1 : 0.95 })
        .bindTooltip(`${nm} · ${fmtClock(p.t)}${p.accuracy != null ? ` · ±${Math.round(p.accuracy)} m` : ''}${p.late ? tt('map.ttLate') : ''}`).addTo(g));
      const f = pts[0];
      L.circleMarker([f.lat, f.lon], { radius: 7, color: '#ffffff', weight: 2.5, fillColor: col, fillOpacity: 1 }).bindTooltip(tt('map.ttStart', { name: nm, t: fmtClock(f.t) })).addTo(g);
    });
  }, [trails, trailCrew, crewNamesKey, ready, lang]); // eslint-disable-line

  // ---- crew routes ---------------------------------------------------------------
  // Road path ahead: from each crew to its assigned incident (GET /api/crew-routes; the server reroutes a
  // crew only once it has moved 75 m). crew.updated fires on every GPS tick, so refetches are coalesced
  // exactly as in Dispatch.jsx.
  const routesOn = !!layers.routes;
  routesOnRef.current = routesOn;
  const loadRoutes = () => api.crewRoutes().then((r) => { setRoutes(r.routes || []); setRoutesErr(null); }).catch((e) => setRoutesErr(e.message || 'request failed'));
  const routesSoon = () => { if (!routesOnRef.current) return; clearTimeout(routesTimer.current); routesTimer.current = setTimeout(loadRoutes, 400); };
  useEffect(() => { if (routesOn) loadRoutes(); return () => clearTimeout(routesTimer.current); }, [routesOn]); // eslint-disable-line
  useLiveRefresh(['crew.updated', 'crew.job.updated', 'oms.incident.updated'], routesSoon);

  // draw: a white casing under a dotted line in the crew's colour, plus a distance / ETA label,
  // kept per crew and moved in place on every update (never cleared and rebuilt, which flickers)
  useEffect(() => {
    const g = groups.current.routes; if (!g) return;
    const live = routeLines.current, seen = new Set();
    const byId = Object.fromEntries(crews.map((c) => [c.id, c]));
    routes.forEach((r) => {
      if (r.state !== 'ok' || !r.coords || r.coords.length < 2) return;
      const c = byId[r.crewId];
      const path = routeAhead(r.coords, c && c.lat && c.lon ? [Number(c.lat), Number(c.lon)] : null);
      const col = crewColor(r.crewId), text = `${c?.name || r.crewId} · ${routeText(r)}`;
      const mid = path[Math.floor(path.length / 2)];
      seen.add(r.crewId);
      const e = live.get(r.crewId);
      if (!e) {
        const casing = L.polyline(path, { color: '#ffffff', weight: 8, opacity: 0.85, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(g);
        const line = L.polyline(path, { color: col, weight: 4.5, opacity: 1, dashArray: '1 8', lineCap: 'round', lineJoin: 'round' })
          .bindTooltip(esc(`${text} to ${r.incidentId}`), { sticky: true }).addTo(g); // Leaflet tooltips are HTML: crew names are data
        const label = L.marker(mid, { icon: routeIcon(text, col), interactive: false, zIndexOffset: 700 }).addTo(g);
        live.set(r.crewId, { casing, line, label, text });
        return;
      }
      e.casing.setLatLngs(path); e.line.setLatLngs(path); e.label.setLatLng(mid);
      if (e.text !== text) { e.text = text; e.label.setIcon(routeIcon(text, col)); e.line.setTooltipContent(esc(`${text} to ${r.incidentId}`)); }
    });
    live.forEach((e, id) => { if (!seen.has(id)) { g.removeLayer(e.casing); g.removeLayer(e.line); g.removeLayer(e.label); live.delete(id); } });
  }, [routes, crews, ready]);

  function focusRoute(r) {
    const e = routeLines.current.get(r.crewId), c = crews.find((x) => x.id === r.crewId);
    if (e && mapRef.current) mapRef.current.flyToBounds(e.line.getBounds().pad(0.2), { duration: 0.5, maxZoom: 17 });
    if (c) select('crew', c, c.name);
  }
  // "no job assigned" only from the crew's own job_id: the routes list is empty while the layer is off, loading or failed
  const routeOf = (c) => {
    if (!c.job_id) return 'no job assigned';
    const r = routesOn && !routesErr ? routes.find((x) => x.crewId === c.id) : null;
    return r ? `${routeText(r)} → ${r.incidentId}` : c.job_id;
  };

  function focusTrail(id) {
    setLayers((l) => ({ ...l, trails: true }));
    setTrailCrew(id);
    const pts = trails[id];
    if (pts && pts.length && mapRef.current) mapRef.current.flyToBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lon])).pad(0.25), { duration: 0.5, maxZoom: 18 });
    else trailFit.current = id;
  }

  function select(kind, obj, label) { setTrace(null); setPicking(null); setSel({ kind, label, ...obj }); }
  function selectNet(p, latlng, fromMap = false) { setFloatOpen(!!fromMap); if (latlng) highlight(latlng[0], latlng[1], 'sel'); setTrace(null); setSel({ kind: 'net', label: p.cls === 'Substation' ? (clean(p.name) || p.mrid) : (realName(p.name) || p.mrid), ...p, lat: latlng?.[0], lon: latlng?.[1] }); }
  // A click on a device that shares its spot with others: list every visible device there and let the
  // user pick, instead of guessing which one was meant. While "path to another device" waits for its second
  // device, the click ends the pick instead.
  function pickNet(p, latlng, isLine) {
    const map = mapRef.current;
    const pk = pickingRef.current;
    if (pk && isTraceable(p)) {
      if (p.mrid === pk.from) return undefined;
      return runTraceRef.current?.('between', pk.from, p.mrid, pk.from);
    }
    if (isLine || !map) return selectNet(p, latlng, true);
    const here = L.latLng(latlng);
    const seen = new Set();
    const stacked = Object.values(topoIdx.current).flat()
      .filter((x) => !x.isLine && map.hasLayer(x.layer) && here.distanceTo(x.latlng) <= STACK_M && !seen.has(x.p.mrid) && seen.add(x.p.mrid))
      .map((x) => x.p)
      .sort((a, b) => a.cls.localeCompare(b.cls) || a.mrid.localeCompare(b.mrid));
    if (stacked.length < 2) return selectNet(p, latlng, true);
    setTrace(null);
    setSel({ kind: 'topoStack', label: tt('map.stackTitle', { n: stacked.length }), items: stacked, lat: latlng[0], lon: latlng[1] });
    return undefined;
  }
  // Network tracing (NCA, GET /network/nca/trace) on the region's derived topology, with the what-if's open switches.
  // kind: upstream | downstream | section | between | feeder. 'between' without a second device starts the pick
  // (the next device clicked or searched ends it). forMrid: the device whose card shows the result.
  async function runTrace(kind, from, to = null, forMrid = from) {
    if (kind === 'between' && !to) {
      setTrace(null);
      setPicking((p) => (p && p.from === from ? null : { from, label: selRef.current?.label || from }));
      return;
    }
    setPicking(null); setTraceBusy(kind);
    try {
      const data = await api.ncaTrace({ region: regionId, type: kind, from, to, open: whatIf });
      setTrace({ kind, for: forMrid, from, to, data });
    } catch (e) {
      setTrace({ kind, for: forMrid, from, to, error: e.data?.error || e.data?.message || e.message || tt('map.traceFailed') });
    } finally { setTraceBusy(false); }
  }
  runTraceRef.current = runTrace;
  // the what-if changed: run the trace on screen again, so it always matches the switches assumed open
  const traceRef = useRef(null); traceRef.current = trace;
  useEffect(() => {
    const tr = traceRef.current;
    if (tr && !tr.error) runTrace(tr.kind, tr.from, tr.to, tr.for);
  }, [whatIfKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleWhatIf = (mrid) => setWhatIf((w) => (w.includes(mrid) ? w.filter((m) => m !== mrid) : [...w, mrid].sort()));
  // Esc cancels the pick of a second device
  useEffect(() => {
    if (!picking) return undefined;
    const k = (e) => { if (e.key === 'Escape') setPicking(null); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [picking]);
  // open one switch's decision (from the list or a "?" on the map)
  function openDecision(s) {
    setTrace(null); setPicking(null); setFloatOpen(false);
    setSel({ kind: 'switchDecision', label: `${s.class || ''} ${realName(s.name) || s.mrid}`.trim(), sw: s });
  }
  const openDecisionRef = useRef(null); openDecisionRef.current = openDecision;
  // the list reloaded (after a decision, or an import changed the network): show the fresh row of the open switch
  useEffect(() => {
    const s = selRef.current;
    if (s?.kind !== 'switchDecision' || !swData || swData.error) return;
    const fresh = [...swData.pending, ...swData.decided, ...swData.obsolete].find((x) => x.mrid === s.sw.mrid);
    if (fresh) setSel((cur) => (cur?.kind === 'switchDecision' && cur.sw.mrid === fresh.mrid ? { ...cur, sw: fresh } : cur));
  }, [swData]);
  // fly to one element of the trace (from the lists in the result card)
  function flyToElement(m) {
    const map = mapRef.current; if (!map) return;
    const f = trace?.data?.geometry?.features?.find((x) => x.properties.mrid === m);
    const p = midLatLng(f?.geometry) || topoIdx.current[m]?.[0]?.latlng;
    if (!p) return;
    map.flyTo(p, Math.max(map.getZoom(), 18), { duration: 0.5 });
    highlight(p[0], p[1]);
  }

  function highlight(lat, lon, kind = 'find') {
    const map = mapRef.current; if (!map) return;
    if (hiRef.current) { map.removeLayer(hiRef.current); hiRef.current = null; }
    if (lat == null) return;
    const cls = kind === 'sel' ? 'mk-selring' : 'mk-find';
    hiRef.current = L.marker([lat, lon], { icon: L.divIcon({ className: '', html: `<div class="${cls}" data-testid="sel-ring"></div>`, iconSize: [34, 34], iconAnchor: [17, 17] }), zIndexOffset: 2000, interactive: false }).addTo(map);
  }
  const closeDetail = () => { setSel(null); setTrace(null); setPicking(null); setFloatOpen(false); highlight(null); };
  const toggleSection = (k) => setSecOpen((o) => { const n = { ...o, [k]: !o[k] }; lsSet('oms.map.sections', n); return n; });
  const setGroups = (gs, on) => setNetOn((n) => ({ ...n, ...Object.fromEntries(gs.map((g) => [g, on])) }));
  const openLayers = () => { setPanelCollapsed(false); lsSet('oms.map.panelCollapsed', false); closeDetail(); setSecOpen((o) => ({ ...o, lines: true, equipment: true })); setTimeout(() => listRef.current?.scrollTo({ top: 0, behavior: 'smooth' }), 50); };

  // the map fills the viewport under the app header
  useEffect(() => {
    const fit = () => { const el = shellRef.current; if (!el) return; el.style.height = `${Math.max(420, window.innerHeight - (el.getBoundingClientRect().top + window.scrollY) - 52)}px`; /* 52: page footer + gap */ mapRef.current?.invalidateSize(); };
    fit(); window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [regionList === null]); // eslint-disable-line
  useEffect(() => {
    lsSet('oms.map.panelCollapsed', panelCollapsed);
    const m = mapRef.current; if (!m) return undefined;
    m.invalidateSize(); const id = setTimeout(() => m.invalidateSize(), 260);
    return () => clearTimeout(id);
  }, [panelCollapsed]);
  useEffect(() => { setDqOpen(!!secOpen.dq); }, [secOpen.dq]);

  function switchRegion(id) {
    if (id === regionId) return;
    const v = loadToggles(id);
    regionRef.current = id;
    setRegionId(id);
    setNetOn(v.net); setLayers(v.ops); setFeedersOff(new Set(v.feedersOff)); setSrcOn(v.source.on); setSrcErr(null); setWhatIfOff(new Set()); setWhatIf([]); setPicking(null);
    setSel(null); setTrace(null); setQuery(''); setFloatOpen(false); highlight(null);
  }
  // offline-map areas (the same catalogue crew phones download from) that overlap the region on screen
  const areaOptions = region?.bbox ? areas.filter((r) => Array.isArray(r.bbox) && r.bbox[0] <= region.bbox[2] && r.bbox[2] >= region.bbox[0] && r.bbox[1] <= region.bbox[3] && r.bbox[3] >= region.bbox[1]) : [];
  const jumpArea = (id) => { const r = areas.find((x) => x.id === id), m = mapRef.current; if (r && m) m.flyToBounds(L.latLngBounds([r.bbox[1], r.bbox[0]], [r.bbox[3], r.bbox[2]]), { duration: 0.6 }); };
  const fitAll = () => { const m = mapRef.current; if (m && regionBounds) m.flyToBounds(regionBounds.pad(0.05), { duration: 0.5 }); };
  const toggleNet = (g) => {
    const key = `${regionId}|${fetchGroup(g)}`;
    if (layerState[key] === 'error') setLayerState((s) => { const n = { ...s }; delete n[key]; return n; }); // retry
    setNetOn((n) => ({ ...n, [g]: !n[g] }));
  };
  const allNet = (on) => { setNetOn(Object.fromEntries(NET_GROUPS.map((g) => [g, on]))); setFeedersOff(new Set()); setLayerState({}); };
  const toggleFeeder = (mrid) => setFeedersOff((s) => { const n = new Set(s); if (n.has(mrid)) n.delete(mrid); else n.add(mrid); return n; });

  // fly the map to a searched item, switch its layer on and open it
  function goTo(item) {
    const map = mapRef.current; if (!map) return;
    setQuery(''); setOpenResults(false);
    if (item.kind === 'net') {
      const pk = pickingRef.current;
      if (pk && item.type !== 'Feeder' && item.type !== 'Substation' && item.ref.mrid !== pk.from) {
        map.flyTo([item.lat, item.lon], Math.max(map.getZoom(), 16), { duration: 0.6 });
        runTrace('between', pk.from, item.ref.mrid, pk.from);
        return;
      }
      if (item.group && item.group !== 'lines' && !netOn[item.group]) setNetOn((n) => ({ ...n, [item.group]: true }));
      if (item.type === 'Feeder') {
        setFeedersOff((s) => { const n = new Set(s); n.delete(item.ref.mrid); return n; });
        if (item.bbox?.every(Number.isFinite)) map.flyToBounds(L.latLngBounds([item.bbox[1], item.bbox[0]], [item.bbox[3], item.bbox[2]]).pad(0.2), { maxZoom: 17, duration: 0.6 });
        highlight(null);
        setTrace(null); setSel({ kind: 'net', label: item.label, mrid: item.ref.mrid, name: item.label, cls: 'Feeder', assetClass: 'feeder', feeder: item.ref.mrid });
        return;
      }
      map.flyTo([item.lat, item.lon], Math.max(map.getZoom(), 17), { duration: 0.6 });
      highlight(item.lat, item.lon);
      selectNet({ mrid: item.ref.mrid, name: item.ref.label, cls: item.ref.type, feeder: item.ref.feeder, feederName: item.ref.feederName, kv: item.ref.kv, assetClass: item.ref.assetClass || (item.ref.type === 'Substation' ? 'substation' : null) }, [item.lat, item.lon]);
      return;
    }
    if (item.kind === 'incident' && !layers.incidents) setLayers((l) => ({ ...l, incidents: true }));
    if (item.kind === 'crew' && !layers.crews) setLayers((l) => ({ ...l, crews: true }));
    if (item.lat && item.lon) {
      map.flyTo([item.lat, item.lon], Math.max(map.getZoom(), 16), { duration: 0.6 });
      highlight(item.lat, item.lon);
    }
    select(item.kind, item.ref, item.label);
  }

  if (!regionList) return <div className="empty"><span className="disp">{t('map.loading')}</span>{t('map.loadingSub')}</div>;
  if (regionsFailed) return <div className="screen-error"><h2>{t('map.unavail')}</h2><p>{t('map.unavailSub')}</p></div>;
  const plottedInc = inc.filter((i) => i.lat && i.lon);
  const opsCount = { incidents: plottedInc.length, crews: crews.length, trails: Object.values(trails).filter((p) => p && p.length).length, routes: routes.filter((r) => r.state === 'ok').length, scans: scans.length };
  // A region built file by file (Haridwar): "N substations loaded from CIM", each listed with its file and import time. Only CIM
  // data is ever shown; with nothing loaded the map shows an empty state, never older survey data.
  const loadedSubs = region?.byFile ? (region.substations || []) : null;
  const regionEmpty = !!region?.byFile && loadedSubs.length === 0;
  const dataLine = !region ? '' : region.byFile
    ? (loadedSubs.length
        ? tOr(loadedSubs.length === 1 ? 'map.subsLoaded1' : 'map.subsLoaded', '{n} substations loaded from CIM: {names}').replace('{n}', loadedSubs.length).replace('{names}', loadedSubs.map((s) => s.name).join(', '))
        : tOr('map.subsNone', 'No CIM substation file imported for {name} yet').replace('{name}', region.name))
    : region.sourceKind === 'cim_xml'
    ? (region.data.fileName ?tOr('map.dataCim', 'Data: {file}, imported {at}').replace('{file}', region.data.fileName).replace('{at}', fmtDay(region.data.importedAt)) : tOr('map.dataNone', 'No CIM file imported for this region yet'))
    : tOr('map.dataSurvey', '{name}: survey data, graph inferred from GIS, CIM export pending').replace('{name}', region.name);
  const netRow = (g) => {
    const key = `${regionId}|${fetchGroup(g)}`, st = layerState[key], n = counts[g] || 0, on = !!netOn[g];
    if (ONLY_IF_ANY.has(g) && !n) return null;
    return (
      <label key={g} className={`lp-row ${on ? 'on' : ''} ${n ? '' : 'lp-empty'}`} data-group={g}
        title={drawn[g] !== undefined && drawn[g] !== n ? tOr('map.drawnOf', '{d} of {n} have a position on the map').replace('{d}', drawn[g]).replace('{n}', n) : undefined}>
        <input type="checkbox" checked={on} disabled={!n} onChange={() => toggleNet(g)} aria-label={tOr(`map.net.${g}`, NET_LABEL[g])} />
        <span className="lp-swatch" style={{ background: NET_STYLE[g].color }} />
        <span className="lp-label">{tOr(`map.net.${g}`, NET_LABEL[g])}
          {st === 'loading' && <span className="lp-hidden">{t('map.loadingSm')}</span>}
          {st === 'error' && <span className="lp-hidden lp-err">{tOr('map.layerFailed', 'could not load, switch on again to retry')}</span>}
        </span>
        <span className="lp-count" data-count={n}>{n.toLocaleString()}</span>
      </label>);
  };

  const secCount = {
    nca: swData && !swData.error ? swData.counts.pending : null,
    source: srcActive && energy ? energy.counts.energised : null,
    lines: counts.lines || 0,
    ops: (opsCount.incidents || 0) + (opsCount.crews || 0),
    dq: dq ? dq.notInMainPiece.count : null,
  };
  for (const [k, , gs] of SECTIONS) if (gs) secCount[k] = gs.reduce((n, g) => n + (counts[g] || 0), 0);
  const secAll = (k, on) => {
    const def = SECTIONS.find(([x]) => x === k);
    if (def[2]) setGroups(def[2], on);
    else if (k === 'lines') { setGroups(LINE_TOGGLES, on); if (on) setFeedersOff(new Set()); }
    else if (k === 'ops') setLayers((l) => ({ ...l, incidents: on, crews: on, trails: on ? l.trails : false, routes: on, scans: on }));
    else if (k === 'source') { if (sourceInfo?.supported) setSrcOn(on); setEnergyShow({ energised: true, deEnergised: true, notConnected: true }); }
  };
  const secCtx = { secOpen, secCount, toggleSection, secAll };
  const netSel = sel && sel.kind === 'net' ? sel : null;
  const pillOn = (gs) => gs.some((g) => netOn[g]);

  return (
    <div className={`nm-shell ${panelCollapsed ? 'collapsed' : ''}`} ref={shellRef}>
      <aside className="nm-panel" aria-label={tOr('map.panel', 'Map layers and details')}>
        <div className="nm-top">
          <div className="nm-search" data-tour="search">
            <Icon name="search" size={16} />
            {/* Keyboard route to every map feature (markers on the canvas can't take focus):
                a combobox - arrows move through results, Enter opens the active one. */}
            <input value={query} placeholder={t('map.searchPh')}
              aria-label={t('map.searchAria')} role="combobox" aria-autocomplete="list"
              aria-expanded={!!(openResults && query)} aria-controls="map-search-results"
              aria-activedescendant={openResults && query && results[activeIdx] ? `map-result-${activeIdx}` : undefined}
              onChange={(e) => { setQuery(e.target.value); setOpenResults(true); setActiveIdx(0); }}
              onFocus={() => setOpenResults(true)}
              onBlur={() => setTimeout(() => setOpenResults(false), 150)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && results.length) { e.preventDefault(); setOpenResults(true); setActiveIdx((i) => Math.min(i + 1, results.length - 1)); }
                else if (e.key === 'ArrowUp' && results.length) { e.preventDefault(); setActiveIdx((i) => Math.max(i - 1, 0)); }
                else if (e.key === 'Enter' && results[activeIdx]) goTo(results[activeIdx]);
                else if (e.key === 'Escape') { setQuery(''); setOpenResults(false); }
              }} />
            {query && <button className="nm-iconbtn" aria-label={t('map.clearSearch')} onMouseDown={(e) => e.preventDefault()} onClick={() => setQuery('')}><Icon name="x" size={14} /></button>}
            {openResults && query && (
              <div className="ms-results nm-results" id="map-search-results" role="listbox" aria-label={t('map.results')}>
                {results.length === 0 && <div className="ms-empty" role="status">{t('map.noMatch', { q: query })}</div>}
                {results.map((r, i) => (
                  <button key={r.kind + r.label + i} id={`map-result-${i}`} role="option" aria-selected={i === activeIdx} tabIndex={-1}
                    className={`ms-item${i === activeIdx ? ' active' : ''}`} onMouseEnter={() => setActiveIdx(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => goTo(r)}>
                    <span className={`ms-tag tag-${r.kind}`}>{tOr(`map.type.${r.type}`, r.type)}</span>
                    <span className="ms-label">{r.label}</span>
                    {r.sub && <span className="ms-sub">{r.sub}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          {areaOptions.length > 0 && (
            <select className="nm-select" aria-label={tOr('map.goArea', 'Jump to area')} data-testid="jump-area" value="" onChange={(e) => jumpArea(e.target.value)}>
              <option value="">{tOr('map.goAreaOpt', 'Jump to area…')}</option>
              {['division', 'zone', 'substation', 'corridor', 'network'].map((kind) => {
                const list = areaOptions.filter((r) => r.kind === kind);
                return list.length ? <optgroup key={kind} label={tOr(`map.rg.${kind}`, kind)}>{list.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</optgroup> : null;
              })}
            </select>)}
          <div className="nm-region" data-tour="region">
            <div className="rg-switch" role="group" aria-label={tOr('map.regionSwitch', 'Region')}>
              {regionList.map((r) => (
                <button key={r.id} className={`rg-btn ${r.id === regionId ? 'on' : ''}`} aria-pressed={r.id === regionId} onClick={() => switchRegion(r.id)}>{r.name}</button>))}
            </div>
            {loadedSubs?.length > 0 ? (<>
              <button type="button" className={`map-subs-toggle ${subsOpen ? 'open' : ''}`} aria-expanded={subsOpen} aria-controls="map-subs-list" data-testid="subs-toggle" onClick={() => setSubsOpen((v) => !v)}>
                <span className="map-subs-chev" aria-hidden="true" />
                <span className="map-subs-title" data-testid="data-line">{tOr(loadedSubs.length === 1 ? 'map.subsLoadedShort1' : 'map.subsLoadedShort', '{n} substations loaded from CIM').replace('{n}', loadedSubs.length)}</span>
                <span className="map-subs-hint">{subsOpen ? tOr('map.hide', 'Hide') : tOr('map.show', 'Show')}</span>
              </button>
              {subsOpen && (
                <ul className="map-subs" id="map-subs-list" data-testid="loaded-substations">
                  {loadedSubs.map((s) => (
                    <li key={s.mrid} data-mrid={s.mrid}><b>{clean(s.name) || s.mrid}</b><span className="map-subs-file mono">{s.fileName || '—'} · {fmtDay(s.importedAt)}</span></li>))}
                </ul>)}
            </>) : <p className="map-dataline" data-testid="data-line">{dataLine}</p>}
            {regionEmpty && <p className="map-dataline lp-sub" data-testid="region-empty">{tOr('map.subsNoneSub', 'Import a CIM substation file to see this region. Older survey data is not shown.')}</p>}
          </div>
        </div>

        <div className="nm-body">
          <div className="nm-list" ref={listRef} aria-hidden={!!sel} inert={sel ? '' : undefined} data-tour="layers">
            <NmSection ctx={secCtx} id="nca" title={t('nca.grp')}>
              {swData?.error ? <div className="lp-sub" data-testid="nca-panel">{swData.error === 'unsupported' ? t('nca.unsupported') : t('nca.failed', { why: swData.error })}</div>
                : <NcaPanel data={swData} onOpen={openDecision} openMrid={sel?.kind === 'switchDecision' ? sel.sw.mrid : null} />}
              {whatIf.length > 0 && (
                <div className="nca-warn sim" data-testid="nca-whatif-panel">{t('nca.whatIfBar', { n: whatIf.length })}
                  <button type="button" className="nm-mini" onClick={() => setWhatIf([])}>{t('nca.whatIfClear')}</button></div>)}
            </NmSection>
            <NmSection ctx={secCtx} id="source" title={tOr('map.grp.source', 'Source & energisation')}>
              <div data-testid="source-panel">
                {!sourceInfo && <div className="lp-sub">{t('map.loadingSm')}</div>}
                {sourceInfo && !sourceInfo.supported && (
                  <label className="lp-row lp-empty"><input type="checkbox" disabled checked={false} readOnly aria-label={tOr('map.useSource', 'Use nearest busbar as source')} data-testid="source-switch" />
                    <span className="lp-label">{tOr('map.useSource', 'Use nearest busbar as source')}<span className="lp-hidden">{sourceInfo.reason}</span></span></label>)}
                {sourceInfo?.supported && (<>
                  <label className="src-sw src-master"><span className="src-sw-text"><b>{tOr('map.useSource', 'Colour by energisation')}</b><small>{tOr('map.useSourceSub', 'view only, this browser')}</small></span>
                    <input type="checkbox" role="switch" className="sw" checked={srcOn} onChange={() => setSrcOn((v) => !v)} aria-label={tOr('map.useSource', 'Colour by energisation')} data-testid="source-switch" /><span className="sw-ui" aria-hidden="true" /></label>
                  {srcRows.length > 0 && (!canDesignate || !canToggle) && (
                    <div className="lp-lock" role="note" data-testid="source-lock-note">
                      <span aria-hidden="true">🔒</span>
                      <span>{(!canToggle ? tOr('map.lockAll', 'View only: changing a source needs the DMS operator or system admin role; switching it in or out of service needs the OMS operator role or higher.')
                        : tOr('map.lockDesignate', 'Confirming or changing a source busbar needs the DMS operator or system admin role. You can still switch a source in or out of service and use the what-if and display options.'))}
                        {' '}{tOr('map.lockYou', 'Your roles: {roles}.').replace('{roles}', myRoles.filter((r) => !r.startsWith('default-roles')).join(', ') || '—')}</span>
                    </div>)}
                  {srcRows.map(({ sub, d, mrid, bar, enabled }) => {
                    const state = !mrid ? 'none' : !d ? 'nearest' : d.needsConfirmation ? 'review' : 'ok';
                    const badge = { none: tOr('map.badgeNone', 'No source'), nearest: tOr('map.badgeNearest', 'Nearest'), review: tOr('map.badgeReview', 'Needs confirmation'), ok: tOr('map.badgeOk', 'Confirmed') }[state];
                    const locked = !canDesignate;
                    return (
                    <section key={sub.mrid} className={`src-card is-${state} ${mrid && enabled ? '' : 'is-off'}`} data-testid="source-info" data-substation={sub.mrid} data-origin={d?.origin || (mrid ? 'nearest' : 'none')}
                      data-needs-confirmation={d?.needsConfirmation ? '1' : '0'} data-enabled={enabled ? '1' : '0'} data-busbar={mrid || ''}>
                      <header className="src-head">
                        <span className="src-name">{clean(sub.name) || sub.mrid}</span>
                        <span className={`src-badge b-${state}`}>{badge}</span>
                      </header>
                      {bar ? (
                        <div className="src-bus">
                          <span className="src-bus-name">{bar.name || bar.mrid}</span>
                          <span className="src-chip mono">{bar.mrid}</span>
                          <span className="src-chip">{bar.voltageKv ?? '?'} kV</span>
                          {bar.distanceM != null && <span className="src-chip">{bar.distanceM} m away</span>}
                        </div>)
                        : <div className="src-bus"><span className="src-bus-name" data-testid="source-none">{tOr('map.srcNone', 'No source designated')}</span></div>}
                      <p className="src-why" data-testid="source-state">
                        {!d ? (sub.default ? `nearest: ${sub.default.reason}` : sub.noSourceReason || '')
                          : d.origin === 'operator' ? tOr('map.srcConfirmed', 'Confirmed by {who}, {at}').replace('{who}', d.confirmedBy || '?').replace('{at}', fmtDay(d.confirmedAt))
                          : mrid ? `${tOr('map.srcAuto', 'Auto-default, needs operator confirmation')}: ${d.reason}` : (sub.noSourceReason || d.reason)}
                      </p>
                      {mrid && (
                        <div className="src-switches">
                          {d && (
                            <label className="src-sw" title={canToggle ? undefined : tOr('map.srcToggleRole', 'Needs oms_operator, dms_operator or system_admin')}>
                              <span className="src-sw-text"><b>{tOr('map.srcInServiceShort', 'In service')}</b><small>{canToggle ? tOr('map.srcInServiceSub', 'Saved for all users') : `🔒 ${tOr('map.lockTag', 'role needed')}`}</small></span>
                              <input type="checkbox" role="switch" className="sw" checked={enabled} disabled={!canToggle || srcBusy === sub.mrid} data-testid="source-enabled" onChange={() => setInService(sub.mrid, !enabled)} />
                              <span className="sw-ui" aria-hidden="true" />
                            </label>)}
                          <label className="src-sw">
                            <span className="src-sw-text"><b>{tOr('map.srcWhatIfShort', 'What-if: off')}</b><small>{tOr('map.srcWhatIfSub', 'Preview only, not saved')}</small></span>
                            <input type="checkbox" role="switch" className="sw sw-amber" checked={whatIfOff.has(sub.mrid)} data-testid="source-whatif"
                              onChange={() => setWhatIfOff((v) => { const n = new Set(v); if (n.has(sub.mrid)) n.delete(sub.mrid); else n.add(sub.mrid); return n; })} />
                            <span className="sw-ui" aria-hidden="true" />
                          </label>
                        </div>)}
                      {d?.needsConfirmation && mrid && (
                        <button type="button" className="src-btn primary" data-testid="source-confirm" disabled={locked || srcBusy === sub.mrid}
                          title={locked ? tOr('map.srcDesignateRole', 'Needs system_admin or dms_operator') : undefined} onClick={() => designate(sub.mrid, mrid)}>{locked && '🔒 '}{tOr('map.srcConfirm', 'Confirm this source')}</button>)}
                      {(sub.candidates || []).length > 0 && (
                        <details className="src-change">
                          <summary>{tOr('map.srcChangeTitle', 'Change source busbar')}</summary>
                          <div className="src-change-body">
                            <select className="src-field" aria-label={tOr('map.pickBusbar', 'Pick another busbar')} data-testid="source-select" value={srcPick[sub.mrid] || mrid || ''} disabled={locked || srcBusy === sub.mrid}
                              title={locked ? tOr('map.srcDesignateRole', 'Needs system_admin or dms_operator') : undefined}
                              onChange={(e) => { setSrcErr(null); setSrcPick((v) => ({ ...v, [sub.mrid]: e.target.value })); }}>
                              {!mrid && <option value="">{tOr('map.srcPick', '— pick a busbar —')}</option>}
                              {sub.candidates.map((c) => <option key={c.mrid} value={c.mrid}>{c.mrid} · {c.voltageKv ?? '?'} kV{c.distanceM != null ? ` · ${c.distanceM} m` : ''}{c.mrid === sub.default?.mrid ? ' · nearest' : ''}</option>)}
                            </select>
                            <input className="src-field" type="text" data-testid="source-reason" placeholder={locked ? `🔒 ${tOr('map.srcReasonLocked', 'Needs DMS operator or system admin')}` : tOr('map.srcReason', 'Reason (required to change the busbar)')}
                              title={locked ? tOr('map.srcDesignateRole', 'Needs system_admin or dms_operator') : undefined}
                              value={srcReason[sub.mrid] || ''} disabled={locked} onChange={(e) => setSrcReason((v) => ({ ...v, [sub.mrid]: e.target.value }))} />
                            <button type="button" className="src-btn" data-testid="source-change" disabled={locked || srcBusy === sub.mrid || !srcPick[sub.mrid] || srcPick[sub.mrid] === mrid}
                              onClick={() => designate(sub.mrid, srcPick[sub.mrid], true)}>{tOr('map.srcChange', 'Change source busbar')}</button>
                          </div>
                        </details>)}
                    </section>);
                  })}
                  {srcErr && <div className="lp-sub lp-err" role="alert" data-testid="source-error">{srcErr}</div>}
                  {srcActive && energy && (<>
                    <div className="lp-src-counts" data-testid="energy-counts">
                      {tOr('map.energised', 'Energised')} {energy.counts.energised.toLocaleString()} · {tOr('map.deEnergised', 'de-energised')} {energy.counts.deEnergised.toLocaleString()} · {tOr('map.notConnected', 'not connected')} {energy.counts.notConnected.toLocaleString()}
                    </div>
                    {ENERGY_PILLS.map(([k, label]) => (
                      <label key={k} className={`lp-row ${energyShow[k] ? 'on' : ''}`} data-energy={k}>
                        <input type="checkbox" checked={energyShow[k]} onChange={() => setEnergyShow((v) => ({ ...v, [k]: !v[k] }))} aria-label={`Show ${label.toLowerCase()} equipment`} />
                        <span className="lp-swatch" style={{ background: k === 'energised' ? '#0fb39d' : GREY }} /><span className="lp-label">{label}</span>
                        <span className="lp-count">{(energy.counts[k] || 0).toLocaleString()}</span>
                      </label>))}
                  </>)}
                  {!srcOn && <div className="lp-sub">{tOr('map.srcOffNote', 'Off: topology only, no energised colouring.')}</div>}
                </>)}
              </div>
            </NmSection>
            <NmSection ctx={secCtx} id="lines" title={tOr('map.grp.lines', 'Lines')}>
              {LINE_TOGGLES.map(netRow)}
              <div className="lp-sub">{tOr('map.linesHint', 'A line is shown when its type, its voltage and its feeder are all ticked.')}</div>
              <div className="nm-subh">{tOr('map.grp.net.feeders', 'Feeders')}</div>
              <div className="lp-feeders">
                {feederList.map((f) => (
                  <label key={f.mrid} className={`lp-row lp-feeder ${!feedersOff.has(f.mrid) ? 'on' : ''}`} data-feeder={f.mrid} title={`${f.mrid}${f.kv ? ` · ${f.kv} kV` : ''} · ${f.lines} lines`}>
                    <input type="checkbox" checked={!feedersOff.has(f.mrid)} onChange={() => toggleFeeder(f.mrid)} aria-label={f.name || f.mrid} />
                    <span className="lp-swatch" style={{ background: feederSwatch(f.mrid) }} />
                    <span className="lp-label">{f.name || f.mrid}</span>
                    <span className="lp-count">{f.equipment.toLocaleString()}</span>
                  </label>))}
              </div>
            </NmSection>
            {SECTIONS.filter(([, , gs]) => gs).map(([id, title, gs]) => (
              <NmSection ctx={secCtx} key={id} id={id} title={tOr(`map.grp.${id}`, title)}>{gs.map(netRow)}</NmSection>))}
            <NmSection ctx={secCtx} id="ops" title={t('map.grp.Operations')}>
              {OPS.map(([k, label]) => (
                <label key={k} className={`lp-row ${layers[k] ? 'on' : ''}`} data-ops={k}>
                  <input type="checkbox" checked={!!layers[k]} onChange={() => setLayers((l) => ({ ...l, [k]: !l[k] }))} aria-label={tOr(`map.ly.${k}`, label)} />
                  <span className={`lp-swatch sw-${k}`} /><span className="lp-label">{tOr(`map.ly.${k}`, label)}</span>
                  <span className="lp-count">{(opsCount[k] || 0).toLocaleString()}</span>
                </label>))}
              {trailsOn && (
                <TrailPanel crews={crews} trails={trails} trailCrew={trailCrew} trailWin={trailWin} setTrailWin={setTrailWin}
                  busy={trailBusy} failed={trailFailed} onFocus={focusTrail} onAll={() => setTrailCrew(null)} />)}
              {routesOn && <RoutePanel routes={routes} crews={crews} error={routesErr} onFocus={focusRoute} />}
            </NmSection>
            <NmSection ctx={secCtx} id="dq" title={tOr('map.grp.dq', 'Data quality')}>
              <div data-testid="data-quality">
                {!dq && <div className="lp-sub">{t('map.loadingSm')}</div>}
                {dq && <DataQuality dq={dq} survey={region?.sourceKind === 'survey_inferred'} />}
              </div>
            </NmSection>
          </div>

          {sel && (
            <div className="nm-detail" ref={detailRef} tabIndex={-1} role="region" data-testid="detail" aria-label={t('map.selected', { x: sel.kind === 'incident' ? sel.id : sel.label || sel.kind })}>
              <div className="nm-detail-h">
                <button className="nm-iconbtn" aria-label={tOr('map.back', 'Back to layers')} title={tOr('map.back', 'Back to layers')} data-testid="detail-back" onClick={closeDetail}><Icon name="arrowLeft" size={18} /></button>
                <h3>{sel.kind === 'incident' ? sel.id : sel.label}</h3>
              </div>
              <div className="nm-detail-b">
                {sel.kind === 'incident' && <><div style={{ display: 'flex', gap: 7, marginBottom: 12 }}><SevBadge sev={sel.severity} /><StatusBadge status={sel.status} /></div>
                  <KV k={t('map.k.substation')} v={sel.substation} /><KV k={t('map.k.zone')} v={sel.zone} /><KV k={t('map.k.feeder')} v={sel.feeder} mono /><KV k={t('map.k.customers')} v={(sel.customers || 0).toLocaleString()} mono /><KV k={t('map.k.cause')} v={sel.cause} /><KV k={t('map.k.crew')} v={sel.crew_id || t('map.unassigned')} /></>}
                {netSel && <>
                  <span className="chip chip-soft">{ASSET_LABEL[netSel.assetClass] || String(netSel.assetClass || netSel.cls).replace(/_/g, ' ')}{region?.sourceKind === 'cim_xml' ? ' · CIM' : ''}</span>
                  <KV k={t('map.k.name')} v={realName(netSel.name)} />
                  <KV k={tOr('map.k.type', 'Type')} v={netSel.cls} />
                  {netSel.cls !== 'Feeder' && <KV k={t('map.k.feeder')} v={netSel.feederName || netSel.feeder} />}
                  {netSel.substationName && <KV k={tOr('map.k.substation', 'Substation')} v={clean(netSel.substationName)} />}
                  <KV k={t('map.k.ratedV')} v={netSel.kv ? `${netSel.kv} kV` : null} />
                  <KV k="mRID" v={netSel.mrid} mono />
                  {netSel.lengthM != null && <KV k={tOr('map.k.length', 'Length')} v={`${Number(netSel.lengthM).toFixed(1)} m`} mono />}
                  {netSel.normalOpen != null && <KV k={tOr('map.k.normal', 'Normal state')} v={netSel.normalOpen ? tOr('map.normOpen', 'open') : tOr('map.normClosed', 'closed')} />}
                  {swPending.has(netSel.mrid) && (
                    <div className="nca-warn" data-testid="nca-pending-here">{t('nca.pendingHere')}
                      <button type="button" className="nm-mini" onClick={() => openDecision(swData.pending.find((x) => x.mrid === netSel.mrid))}>{t('nca.pendingOpen')}</button></div>)}
                  {(isTraceable(netSel) || netSel.cls === 'Feeder') && (
                    <NcaTraceTools sel={netSel} isFeeder={netSel.cls === 'Feeder'} busy={traceBusy} picking={!!picking && picking.from === netSel.mrid}
                      onRun={(k) => runTrace(k, k === 'feeder' ? (netSel.cls === 'Feeder' ? netSel.mrid : netSel.feeder) : netSel.mrid, null, netSel.mrid)}
                      whatIfOpen={whatIf.includes(netSel.mrid)} onToggleWhatIf={() => toggleWhatIf(netSel.mrid)} />)}
                  {picking && picking.from === netSel.mrid && <div className="nca-note" role="status">{t('nca.pickBanner')}</div>}
                  {trace && trace.for === netSel.mrid && (
                    <NcaResultCard trace={trace} pending={swPending} whatIfCount={whatIf.length} onZoom={() => fitOverlay()} onClear={() => setTrace(null)} onFly={flyToElement} />)}
                </>}
                {sel.kind === 'switchDecision' && (
                  <SwitchDecision sw={sel.sw} region={regionId} canDecide={canDecide} onDone={() => setSwTick((x) => x + 1)} onShow={() => fitOverlay()} />)}
                {sel.kind === 'topoStack' && <>
                  <div className="trace-note" style={{ marginTop: 0 }}>{t('map.stackNote', { m: STACK_M })}</div>
                  {sel.items.map((it) => (
                    <button key={it.mrid} className="trace-btn ghost" style={{ textAlign: 'left' }}
                      onClick={() => selectNet(it, topoIdx.current[it.mrid]?.[0]?.latlng || [sel.lat, sel.lon])}>
                      {it.cls}{realName(it.name) && it.name !== it.mrid ? ` · ${it.name}` : ''}<br /><span className="mono" style={{ fontWeight: 400, fontSize: 11 }}>{it.mrid}</span>
                    </button>))}
                </>}
                {sel.kind === 'scan' && <><span className="chip chip-soft">{t('map.scanChip')}</span><KV k={t('map.k.asset')} v={sel.asset_id || sel.raw_value} mono /><KV k={t('map.k.crew')} v={sel.crew_id} mono /><KV k={t('map.k.job')} v={sel.job_id} mono /><KV k={t('map.k.incident')} v={sel.incident_id} mono />
                  <KV k={t('map.k.scanned')} v={sel.scanned_at ? new Date(sel.scanned_at).toLocaleString() : '—'} /><KV k={t('map.k.latlon')} v={`${Number(sel.lat).toFixed(6)}, ${Number(sel.lon).toFixed(6)}`} mono /></>}
                {sel.kind === 'crew' && <><span className="chip chip-soft">{t('map.fieldCrew')}</span><KV k={t('map.k.lead')} v={sel.lead} /><KV k={t('map.k.status')} v={sel.status ? tOr(`map.cs.${sel.status}`, sel.status.replace('_', ' ')) : ''} /><KV k={t('map.k.location')} v={sel.location} /><KV k={t('map.k.skills')} v={sel.skills} /><KV k={tOr('map.k.routeToJob', 'Route to job')} v={routeOf(sel)} />
                  <CrewTrailInfo pts={trails[sel.id]} win={trailWin} lastFix={sel.location_updated_at} onShow={() => focusTrail(sel.id)} /></>}
              </div>
            </div>
          )}
        </div>
        <button className="nm-collapse" data-testid="panel-toggle" onClick={() => setPanelCollapsed((v) => !v)}
          aria-label={panelCollapsed ? tOr('map.expandPanel', 'Expand side panel') : tOr('map.collapsePanel', 'Collapse side panel')}
          title={panelCollapsed ? tOr('map.expandPanel', 'Expand side panel') : tOr('map.collapsePanel', 'Collapse side panel')}
          aria-expanded={!panelCollapsed}>{panelCollapsed ? '›' : '‹'}</button>
      </aside>

      <div className="nm-map">
        <div ref={boxRef} className="leaflet-host" data-tour="map" />
        <div className="nm-banners">
          {picking && (
            <div className="nm-banner pick" role="status" data-testid="nca-pick-banner">
              <span className="nca-act-i" style={{ '--c': TRACE_COLOR.between }}>{'⇢'}</span>
              <span>{t('nca.pickBanner')}</span>
              <button type="button" className="nm-mini" onClick={() => setPicking(null)}>{t('nca.pickCancel')}</button>
            </div>)}
          {whatIf.length > 0 && (
            <div className="nm-banner sim" role="status" data-testid="nca-whatif-bar" title={t('nca.whatIfHint')}>
              <span>{t('nca.whatIfBar', { n: whatIf.length })}</span>
              <button type="button" className="nm-mini" onClick={() => setWhatIf([])}>{t('nca.whatIfClear')}</button>
            </div>)}
          {tipOpen && !tourOpen && !sel && !picking && (
            <div className="nm-banner tip" role="note" data-testid="map-tip">
              <span>{t('tip.click')}</span>
              <button type="button" className="nm-mini" onClick={() => { setTipOpen(false); lsSet(TIP_KEY, true); }}>{t('tip.dismiss')}</button>
            </div>)}
        </div>
        {basemapDown && (
          <div className="map-basemap-note" role="status">
            {t('map.basemapDown')}{OSM_FALLBACK ? t('map.osmFallback') : ''}
          </div>
        )}

        <div className="nm-pills" role="toolbar" aria-label={tOr('map.quick', 'Quick filters')}>
          {NET_PILLS.map(([k, label, gs]) => {
            const on = pillOn(gs);
            return <button key={k} className={`nm-pill ${on ? 'on' : ''}`} aria-pressed={on} data-pill={k} onClick={() => setGroups(gs, !on)}>{label}</button>;
          })}
          {[['incidents', 'Incidents'], ['crews', 'Crews']].map(([k, label]) => (
            <button key={k} className={`nm-pill ${layers[k] ? 'on' : ''}`} aria-pressed={!!layers[k]} data-pill={k} onClick={() => setLayers((l) => ({ ...l, [k]: !l[k] }))}>{label}</button>))}
          <span className="nm-pill-sep" aria-hidden="true" />
          {ENERGY_PILLS.map(([k, label]) => (
            <button key={k} className={`nm-pill nm-pill-e ${srcActive && energyShow[k] ? 'on' : ''}`} aria-pressed={srcActive && energyShow[k]} data-pill={k} disabled={!srcActive}
              title={srcActive ? undefined : tOr('map.needSource', 'Turn on a source (Source & energisation) first')}
              onClick={() => setEnergyShow((v) => ({ ...v, [k]: !v[k] }))}>{label}</button>))}
        </div>

        {netSel && floatOpen && (
          <div className="nm-float" role="dialog" aria-label={netSel.label} data-testid="float-card">
            <div className="nm-float-h"><b>{netSel.label}</b>
              <button className="nm-iconbtn" aria-label={t('map.close')} onClick={() => setFloatOpen(false)}><Icon name="x" size={14} /></button></div>
            <div className="nm-float-sub">{ASSET_LABEL[netSel.assetClass] || String(netSel.assetClass || netSel.cls).replace(/_/g, ' ')}{netSel.feederName || netSel.feeder ? ` · ${netSel.feederName || netSel.feeder}` : ''}{netSel.kv ? ` · ${netSel.kv} kV` : ''}</div>
            {isTraceable(netSel) && (
              <div className="nm-float-b nca-float">
                {['upstream', 'downstream', 'section'].map((k) => (
                  <button key={k} type="button" className="nca-chip" style={{ '--c': TRACE_COLOR[k] }} disabled={!!traceBusy} data-nca-float={k}
                    onClick={() => { setPanelCollapsed(false); runTrace(k, netSel.mrid); }}>{traceBusy === k ? t('nca.running') : t(`nca.short.${k}`)}</button>))}
              </div>)}
          </div>)}

        <div className="nm-bl">
          {legendOpen && (
            <div className="nm-legend" id="nm-legend">
              <div className="lp-kt">{t('map.keySev')}</div>
              <div className="lp-kgrid">
                {['critical', 'high', 'medium', 'low'].map((k) => (
                  <span key={k} className="lp-krow"><span className="mk-inc lg-inc" style={{ '--c': SEVC[k] }} aria-hidden="true">{SEVL[k]}</span> {t(`map.sev.${k}`)}</span>
                ))}
              </div>
              <div className="lp-kt">{t('map.keyCrew')}</div>
              <div className="lp-kgrid">
                {['available', 'in_transit', 'in_service', 'on_break'].map((k) => (
                  <span key={k} className="lp-krow"><span className="lg-crew" aria-hidden="true"><span className={crewCls(k)} style={{ '--c': CREWC[k] }} /></span> {t(`map.key.${k}`)}</span>
                ))}
              </div>
              <NetworkKey />
              <div className="lp-knote">{t('map.keyNote')}</div>
            </div>)}
          <button className="nm-ctrl" aria-expanded={legendOpen} aria-controls="nm-legend" data-tour="key" onClick={() => setLegendOpen((v) => !v)}>{t('map.key')}</button>
          <button className="nm-ctrl nm-help" data-testid="tour-btn" aria-label={t('tour.help')} title={t('tour.help')} onClick={() => { setLegendOpen(false); setTourOpen(true); }}>?</button>
          <button className="nm-ctrl nm-layers" data-testid="layers-btn" onClick={openLayers} aria-label={tOr('map.layersBtn', 'Layers: open the layer sections')}><Icon name="map" size={15} /> {tOr('map.layers', 'Layers')}</button>
        </div>
        <div className="nm-br">
          <button className="nm-ctrl" data-testid="fit-region" onClick={fitAll} title={tOr('map.fitRegionTitle', 'Fit the map to this region')}>{tOr('map.fitRegion', 'Fit to region')}</button>
        </div>
      </div>
      {tourOpen && (
        <MapTour steps={TOUR_STEPS.map(([q], i) => ({ sel: q, title: t(`tour.${i + 1}.t`), body: t(`tour.${i + 1}.b`) }))}
          onClose={() => { setTourOpen(false); lsSet(TOUR_KEY, true); }} />)}
    </div>
  );
}

// One accordion section of the map side panel: header with count and All on / All off, body when open.
function NmSection({ id, title, children, ctx }) {
  const { secOpen, secCount, toggleSection, secAll } = ctx;
    const open = !!secOpen[id], n = secCount[id];
    return (
      <section className={`nm-sec ${open ? 'open' : ''}`} data-section={id} data-tour={id === 'nca' ? 'nca' : undefined}>
        <div className="nm-sec-h">
          <button className="nm-sec-t" aria-expanded={open} aria-controls={`nm-sec-${id}`} onClick={() => toggleSection(id)}>
            <span className="nm-chev" aria-hidden="true">{open ? '▾' : '▸'}</span>{title}
            {n != null && <span className="lp-count">{Number(n).toLocaleString()}</span>}
          </button>
          {id !== 'dq' && id !== 'nca' && (
            <span className="nm-sec-all">
              <button className="nm-mini" onClick={() => secAll(id, true)} aria-label={`${title}: all on`}>All on</button>
              <button className="nm-mini" onClick={() => secAll(id, false)} aria-label={`${title}: all off`}>All off</button>
            </span>)}
        </div>
        {open && <div className="nm-sec-b" id={`nm-sec-${id}`}>{children}</div>}
      </section>);
}

// Side-panel list of crew trails: window picker, one row per crew, and an honest
// "no fixes" line (with the last time the server heard from that crew) when there is nothing to draw.
function TrailPanel({ crews, trails, trailCrew, trailWin, setTrailWin, busy, failed, onFocus, onAll }) {
  const { t } = useT();
  const rows = trailCrew ? crews.filter((c) => c.id === trailCrew) : crews;
  return (
    <div className="trail-ctl">
      <div className="trail-win" role="group" aria-label={t('map.trailWin')}>
        {TRAIL_WINDOWS.map(([k]) => <button key={k} className={`tw ${trailWin === k ? 'on' : ''}`} onClick={() => setTrailWin(k)}>{k}</button>)}
      </div>
      {trailCrew && <button className="lp-clear" onClick={onAll}>{t('map.oneCrew')}</button>}
      {failed && <div className="trail-warn">{t('map.trailFail')}</div>}
      <div className="trail-list">
        {rows.map((c) => {
          const pts = trails[c.id], s = pts ? summarize(pts) : null;
          return (
            <button key={c.id} className="trail-row" onClick={() => onFocus(c.id)}
              title={pts && !s.count ? t('map.noPosTitle', { name: c.name, win: trailWin, ago: c.location_updated_at ? fmtAgo(c.location_updated_at) : t('map.never') }) : t('map.zoomTrail')}>
              <span className="trail-sw" style={{ background: crewColor(c.id) }} />
              <span className="trail-name">{c.name}</span>
              <span className="trail-meta">
                {!pts ? (busy ? t('map.loadingSm') : '—')
                  : s.count ? t('map.fixesKm', { n: s.count, km: (s.distanceM / 1000).toFixed(2) })
                    : c.location_updated_at ? t('map.noFixesAgo', { ago: fmtAgo(c.location_updated_at) }) : t('map.noFixesYet')}
              </span>
            </button>
          );
        })}
      </div>
      <div className="lp-knote" title={t('map.legendTitle')}>{t('map.legend')}</div>
    </div>
  );
}

// Side-panel list of crew routes: one row per crew with a job, distance and ETA, or why there is no line.
function RoutePanel({ routes, crews, error, onFocus }) {
  const names = Object.fromEntries(crews.map((c) => [c.id, c.name]));
  return (
    <div className="trail-ctl">
      {error && <div className="trail-warn">Routes could not be loaded: {error}</div>}
      <div className="trail-list">
        {routes.map((r) => (
          <button key={r.crewId} className="trail-row" onClick={() => onFocus(r)} title={`${names[r.crewId] || r.crewId} → ${r.incidentId}`}>
            <span className="trail-sw" style={{ background: crewColor(r.crewId) }} />
            <span className="trail-name">{names[r.crewId] || r.crewId}</span>
            <span className="trail-meta">{routeText(r)}</span>
          </button>
        ))}
        {!routes.length && <div className="lp-knote">No crew has a job assigned.</div>}
      </div>
      <div className="lp-knote">Road route at road speed limits, no traffic. Rerouted every 75 m.</div>
    </div>
  );
}

// Trail summary + button inside the selected crew's detail card.
function CrewTrailInfo({ pts, win, lastFix, onShow }) {
  const { t } = useT();
  const s = pts ? summarize(pts) : null;
  return (
    <>
      <button className="trace-btn trail-btn" onClick={onShow}>{t('map.showTrail', { win })}</button>
      {s && s.count > 0 && <div className="trail-sum">
        <KV k={t('map.k.fixes')} v={String(s.count)} mono /><KV k={t('map.k.distance')} v={`${(s.distanceM / 1000).toFixed(2)} km`} mono />
        <KV k={t('map.k.firstFix')} v={fmtClock(s.firstT)} mono /><KV k={t('map.k.lastFix')} v={`${fmtClock(s.lastT)} (${fmtAgo(s.lastT)})`} mono />
        {s.lateCount > 0 && <KV k={t('map.k.offline')} v={t('map.nFixes', { n: s.lateCount })} mono />}
        {s.gapCount > 0 && <KV k={t('map.k.gaps')} v={String(s.gapCount)} mono />}
      </div>}
      {s && s.count === 0 && <div className="trace-note">{t('map.noFixes', { win, ago: lastFix ? fmtAgo(lastFix) : t('map.never') })}</div>}
    </>
  );
}

// The data-quality lists for the region on screen (GET /network/data-quality).
function DataQuality({ dq, survey }) {
  const Row = ({ title, list, render }) => (
    <div className="dq-row" data-dq={title}>
      <div className="dq-t">{title} <span className="lp-count">{(list.count ?? list.length).toLocaleString()}</span></div>
      {(list.items || list).slice(0, 12).map((x, i) => <div key={i} className="dq-i">{render(x)}</div>)}
      {(list.count ?? list.length) > 12 && <div className="dq-more">+ {((list.count ?? list.length) - 12).toLocaleString()} more</div>}
    </div>);
  return (
    <div className="dq">
      <div className="dq-i">Main network: {dq.mainNetwork.equipment.toLocaleString()} equipment; {dq.mainNetwork.pieces.toLocaleString()} connected piece(s)</div>
      <Row title="Sources not connected" list={dq.sourcesNotConnected} render={(x) => <><span className="mono">{x.mrid}</span> {realName(x.name) || ''}{x.voltageKv ? ` · ${x.voltageKv} kV` : ''}</>} />
      <Row title="Not in main piece" list={dq.notInMainPiece} render={(x) => <><span className="mono">{x.mrid}</span> {String(x.class).replace(/_/g, ' ')}</>} />
      {survey && dq.pieces && (
        <div className="dq-row" data-dq="Pieces">
          <div className="dq-t">Other pieces <span className="lp-count">{dq.pieces.otherPieces.toLocaleString()}</span></div>
          <div className="dq-i">by size: {Object.entries(dq.pieces.bySize).map(([k, n]) => `${k}: ${n.toLocaleString()}`).join(' · ')}</div>
          <div className="dq-i">with a substation bus node: {dq.pieces.withBusNode.toLocaleString()} · without: {dq.pieces.withoutBusNode.toLocaleString()}</div>
        </div>)}
      <Row title="Equipment without geometry" list={dq.equipmentWithoutGeometry} render={(x) => <><span className="mono">{x.mrid}</span> {String(x.class).replace(/_/g, ' ')}</>} />
      <Row title="Substations without coordinates" list={dq.substationsWithoutCoordinates} render={(x) => <><span className="mono">{x.mrid}</span> {clean(x.name)}</>} />
      <div className="dq-i dq-note">"Not in main piece" means outside the largest connected piece, not necessarily unconnected. Energisation can cross voltage levels through nodes the source file shares between them (e.g. 33 kV and 11 kV lines on one transformer terminal node).</div>
      <Row title="Linked by derivation" list={dq.derivedSubstationLinks} render={(x) => <><span className="mono">{x.mrid}</span> → {x.substation} ({x.method})</>} />
    </div>);
}

function KV({ k, v, mono }) { return <div className="kv-row"><span className="k">{k}</span><span className={`v ${mono ? 'mono' : ''}`}>{v || '—'}</span></div>; }
