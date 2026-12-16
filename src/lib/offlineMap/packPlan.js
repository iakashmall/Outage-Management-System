// src/lib/offlineMap/packPlan.js
// Which offline map packs the phone should hold, worked out without touching the map engine (so it can be tested
// in Node). mapPacks.js carries the plan out with MapLibre's OfflineManager.
//
//  - The region pack: the crew's area from the OMS (GET /map/my-region), downloaded on Wi-Fi.
//  - Job packs: a small square around each open job the region pack does not cover, downloaded as soon as the
//    job reaches the phone (any network: a few MB), so the crew has the map before driving into a dead zone.
//    A job pack goes once its job is finished, cancelled or taken away.

export const JOB_PACK_PREFIX = "job:";
export const JOB_PACK_KM = 6; // half the side of the square around the site: 12 x 12 km
export const MAX_JOB_PACKS = 12;
// A site this close to the region pack's edge still gets its own pack (the road in may lie outside).
const EDGE_KM = 2;

const finite = (n) => typeof n === "number" && Number.isFinite(n);
const RAD = Math.PI / 180;

// [minLon, minLat, maxLon, maxLat] around a point.
export function bboxAround(lat, lon, km) {
  const dLat = km / 110.574;
  const dLon = km / (111.32 * Math.cos(lat * RAD));
  return [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
}

// True when the point lies inside bbox, at least insetKm from its edges.
export function covers(bbox, lat, lon, insetKm = 0) {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(finite) || !finite(lat) || !finite(lon)) return false;
  const dLat = insetKm / 110.574;
  const dLon = insetKm / (111.32 * Math.cos(lat * RAD));
  return lon >= bbox[0] + dLon && lon <= bbox[2] - dLon && lat >= bbox[1] + dLat && lat <= bbox[3] - dLat;
}

export const jobPackName = (jobId) => `${JOB_PACK_PREFIX}${jobId}`;
export const isJobPackName = (name) => typeof name === "string" && name.startsWith(JOB_PACK_PREFIX);

const siteOf = (job) => (finite(job?.coordinates?.lat) && finite(job?.coordinates?.lon) ? job.coordinates : null);

// The open jobs (caller decides "open") that need a pack of their own: they have a site, and the region pack
// does not cover it. regionBbox may be null (no region pack yet): then every job with a site needs one.
export function jobsNeedingPacks(openJobs, regionBbox) {
  return (openJobs || []).filter((job) => {
    const site = siteOf(job);
    return job?.id && site && !covers(regionBbox, site.lat, site.lon, EDGE_KM);
  });
}

// What to do now. existing: names of the job packs already on the phone.
// Returns { create: [{ name, jobId, bounds }], remove: [name] }. At most MAX_JOB_PACKS are kept, in the order
// the jobs come (the job list is already in working order).
export function planJobPacks({ openJobs, regionBbox, existing = [] }) {
  const wanted = jobsNeedingPacks(openJobs, regionBbox).slice(0, MAX_JOB_PACKS);
  const wantedNames = new Set(wanted.map((job) => jobPackName(job.id)));
  const have = new Set(existing.filter(isJobPackName));
  const create = wanted
    .filter((job) => !have.has(jobPackName(job.id)))
    .map((job) => ({ name: jobPackName(job.id), jobId: job.id, bounds: bboxAround(job.coordinates.lat, job.coordinates.lon, JOB_PACK_KM) }));
  const remove = [...have].filter((name) => !wantedNames.has(name));
  return { create, remove };
}

// For the Dashboard reminder: which open jobs would have no map with no signal.
// packs: [{ name, complete, bounds }] as mapPacks.js reads them; regionComplete: the region pack is fully downloaded.
export function jobsWithoutMap({ openJobs, regionBbox, regionComplete, packs = [] }) {
  const done = new Set(packs.filter((p) => p.complete).map((p) => p.name));
  return (openJobs || []).filter((job) => {
    const site = siteOf(job);
    if (!job?.id || !site) return false;
    if (regionComplete && covers(regionBbox, site.lat, site.lon, EDGE_KM)) return false;
    return !done.has(jobPackName(job.id));
  });
}
