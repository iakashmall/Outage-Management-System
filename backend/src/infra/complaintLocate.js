// Where a customer complaint is, on the network: complaint (lat, lon) -> distribution transformer -> feeder -> substation.
//
// Haridwar is CIM-only now (db/migrations/network_haridwar_cim.sql): its old survey rows are superseded. So a complaint
// inside the Haridwar division (map-regions.json, id 'haridwar') is matched first to the nearest LIVE CIM distribution
// transformer of a loaded substation file (network.conducting_equipment, region 'haridwar', not superseded, import_scope
// set) within COMPLAINT_CIM_MAX_M (default 1000 m). If there is none within the limit, it falls back to the survey
// match (infra/geo.js, network.json) and says so: source 'survey (unverified)' with the reason, never silently.
// Outside the Haridwar division (Dehradun and everything else) nothing changes: the survey match, source null.
//
// Returns the shape infra/geo.js resolve() always returned, plus
//   source:            'cim' | 'survey (unverified)' | null (not a Haridwar complaint: unchanged behaviour)
//   unverifiedReason:  why the CIM match was not used (only with 'survey (unverified)')
import { resolve as resolveSurvey, hav } from './geo.js';
import { readJson } from './mapRegions.js';

export const SURVEY_UNVERIFIED = 'survey (unverified)';
export const cimMaxM = () => {
  const m = Number(process.env.COMPLAINT_CIM_MAX_M);
  return Number.isFinite(m) && m > 0 ? m : 1000;
};
const HARIDWAR = (readJson('map-regions.json', {}).regions || []).find((r) => r.id === 'haridwar') || null;
export const inHaridwar = (lat, lon) => !!HARIDWAR && typeof lat === 'number' && typeof lon === 'number'
  && hav(lat, lon, HARIDWAR.lat, HARIDWAR.lon) <= HARIDWAR.radiusKm;

let installed = false; // once the CIM columns exist they stay; until then it is checked each time
async function cimInstalled(cx) {
  if (installed) return true;
  const r = await cx.one(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'network'
    AND table_name = 'conducting_equipment' AND column_name = 'import_scope') AS ok`);
  installed = !!r.ok;
  return installed;
}

/** The nearest live Haridwar CIM distribution transformer to (lat, lon), with its feeder and substation, or null. */
export async function nearestCimTransformer(lat, lon, cx) {
  if (!(await cimInstalled(cx))) return null;
  return cx.oneOrNone(`
    SELECT ce.cim_mrid, ce.name, f.code AS feeder, s.name AS substation, s.cim_mrid AS substation_mrid, ST_Distance(ce.geog, p.g) AS d
    FROM (SELECT ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography AS g) p
    CROSS JOIN network.conducting_equipment ce
    LEFT JOIN network.feeders f ON f.id = ce.feeder_id
    LEFT JOIN network.substations s ON s.id = COALESCE(f.substation_id, ce.substation_id)
    WHERE ce.region = 'haridwar' AND NOT ce.is_superseded AND ce.import_scope IS NOT NULL
      AND ce.asset_class = 'distribution_transformer' AND ce.geog IS NOT NULL
    ORDER BY ce.geog <-> p.g
    LIMIT 1`, [lat, lon]);
}

export async function locateComplaint(lat, lon, cx) {
  const survey = resolveSurvey(lat, lon);
  if (!inHaridwar(lat, lon)) return { ...survey, source: null };
  const max = cimMaxM();
  const near = await nearestCimTransformer(lat, lon, cx);
  if (near && Number(near.d) <= max) {
    return {
      dt_id: near.cim_mrid, dt_name: near.name, feeder: near.feeder, substation: near.substation, substation_code: near.substation_mrid,
      distance_km: Number((Number(near.d) / 1000).toFixed(3)), source: 'cim',
    };
  }
  const why = near
    ? `the nearest CIM transformer (${near.cim_mrid}, ${near.substation || 'no substation'}) is ${Math.round(Number(near.d))} m away, over the ${max} m limit`
    : 'no CIM substation file is loaded near it';
  return { ...survey, source: SURVEY_UNVERIFIED, unverifiedReason: why };
}
