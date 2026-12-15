// src/lib/offlineMap/mapPacks.js
// Keeps the Map tab usable with no signal, using the native map's own offline packs (MapLibre OfflineManager;
// the map reads every pack on the phone by itself):
//
//  - ensureRegionPack(): the crew's area from the OMS (GET /map/my-region), on Wi-Fi at sign-in, or when the crew
//    asks. Same pack (name and metadata) the Map tab's "Download pack" button makes, so the two never fight.
//  - ensureJobPacks(jobs): a small pack around each open job outside that area, as soon as the job reaches the
//    phone; removed again once the job is no longer open (packPlan.js decides).
//  - offlineMapStatus(jobs): what the Dashboard reminder shows.
//
// Every function here is best-effort: it never throws to its caller's screen (errors go to the error log), and
// does nothing on web, in demo mode or without the map server.
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { OfflineManager } from "@maplibre/maplibre-react-native";
import { mapApiBase, mapServerHeaders } from "../mapServer";
import { startMapAuth, stopMapAuth } from "./nativeMapAuth";
import { logError } from "../errorLog";
import { planJobPacks, jobsWithoutMap, isJobPackName } from "./packPlan";

export const REGION_PACK = "spike-region"; // the Map tab's name for it (kept from before)
const REGION_KEY = "oms-map-region"; // the last answer of /map/my-region, for use with no signal
const MIN_ZOOM = 8;
const MAX_ZOOM = 14;
const RERUN_MS = 5 * 60 * 1000; // try again (resume a failed pack) at most this often when nothing changed
const AUTH_HOLD_MAX_MS = 20 * 60 * 1000;

const supported = Platform.OS === "android" || Platform.OS === "ios";
const styleUrl = () => `${mapApiBase()}/map/style.json`;

// ---- the map's login token, held while a download runs ---------------------------------------------------------
// The native engine downloads with the header nativeMapAuth.js registers. The Map tab removes it when it closes, so
// a download started elsewhere holds its own reference until it completes or fails (or AUTH_HOLD_MAX_MS passes).
function holdMapAuth() {
  startMapAuth().catch((err) => logError("map.auth", err));
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    stopMapAuth();
  };
  const timer = setTimeout(release, AUTH_HOLD_MAX_MS);
  return release;
}

// Runs a pack download (create or resume) holding the token until it ends.
function watchDownload(start) {
  const release = holdMapAuth();
  const onProgress = (_, status) => {
    if (status?.state === "complete") release();
  };
  const onError = (pack, error) => {
    logError("map.packDownload", new Error(`${pack?.metadata?.name || "pack"}: ${error?.message || "failed"}`));
    release();
  };
  return start(onProgress, onError).catch((err) => {
    release();
    throw err;
  });
}

// ---- reading what is on the phone -------------------------------------------------------------------------------

async function readPacks() {
  const packs = await OfflineManager.getPacks();
  return Promise.all(packs.map(async (pack) => {
    let status = null;
    try {
      status = await pack.status();
    } catch {
      status = null;
    }
    return { pack, name: pack.metadata?.name, complete: status?.state === "complete", percent: Math.round(status?.percentage || 0), bounds: pack.bounds };
  }));
}

async function myRegion({ online = true } = {}) {
  if (online) {
    try {
      const headers = await mapServerHeaders();
      if (headers) {
        const response = await fetch(`${mapApiBase()}/map/my-region`, { headers });
        const body = response.ok ? await response.json() : null;
        const r = body?.region;
        if (r?.id && Array.isArray(r.bbox) && r.bbox.length === 4) {
          const region = { id: r.id, name: r.name, bbox: r.bbox };
          AsyncStorage.setItem(REGION_KEY, JSON.stringify(region)).catch(() => {});
          return region;
        }
      }
    } catch (err) {
      logError("map.myRegion", err);
    }
  }
  try {
    return JSON.parse((await AsyncStorage.getItem(REGION_KEY)) || "null");
  } catch {
    return null;
  }
}

const sameBox = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === 4 && a.every((v, i) => Math.abs(v - b[i]) < 1e-6);

// ---- the region pack --------------------------------------------------------------------------------------------

let regionRun = null;
export function ensureRegionPack() {
  if (!supported) return Promise.resolve(false);
  if (!regionRun) {
    regionRun = (async () => {
      const region = await myRegion();
      if (!region) return false;
      const existing = (await OfflineManager.getPacks()).find((p) => p.metadata?.name === REGION_PACK);
      // Same area as before (older packs only stored the region id): finish it if it is incomplete.
      if (existing && existing.metadata?.region === region.id && (!existing.metadata?.bbox || sameBox(existing.metadata.bbox, region.bbox))) {
        const status = await existing.status().catch(() => null);
        if (status?.state !== "complete") {
          await watchDownload((onProgress, onError) => OfflineManager.addListener(existing.id, onProgress, onError).then(() => existing.resume()));
        }
        return true;
      }
      if (existing) await OfflineManager.deletePack(existing.id);
      await watchDownload((onProgress, onError) => OfflineManager.createPack(
        { mapStyle: styleUrl(), bounds: region.bbox, minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, metadata: { name: REGION_PACK, region: region.id, bbox: region.bbox } },
        onProgress,
        onError,
      ));
      return true;
    })()
      .catch((err) => {
        logError("map.regionPack", err);
        return false;
      })
      .finally(() => {
        regionRun = null;
      });
  }
  return regionRun;
}

// ---- job packs --------------------------------------------------------------------------------------------------

let jobRun = null;
let lastSignature = "";
let lastRunAt = 0;
const signatureOf = (jobs) => jobs.map((j) => `${j.id}@${j.coordinates?.lat},${j.coordinates?.lon}`).join("|");

// openJobs: the crew's jobs still to do (the caller leaves out finished and cancelled ones).
// Cheap to call on every job refresh: it only acts when the jobs changed or RERUN_MS passed.
export function ensureJobPacks(openJobs, { force = false } = {}) {
  if (!supported || !Array.isArray(openJobs)) return Promise.resolve(0);
  const signature = signatureOf(openJobs);
  if (jobRun) return jobRun;
  if (!force && signature === lastSignature && Date.now() - lastRunAt < RERUN_MS) return Promise.resolve(0);
  lastSignature = signature;
  lastRunAt = Date.now();
  jobRun = (async () => {
    const region = await myRegion({ online: false }) || await myRegion();
    const packs = await readPacks();
    const { create, remove } = planJobPacks({ openJobs, regionBbox: region?.bbox ?? null, existing: packs.map((p) => p.name) });
    for (const name of remove) {
      const found = packs.find((p) => p.name === name);
      if (found) await OfflineManager.deletePack(found.pack.id).catch((err) => logError("map.jobPackRemove", err));
    }
    // An incomplete job pack (signal lost mid-download) carries on.
    for (const p of packs) {
      if (isJobPackName(p.name) && !p.complete && !remove.includes(p.name)) {
        await watchDownload((onProgress, onError) => OfflineManager.addListener(p.pack.id, onProgress, onError).then(() => p.pack.resume()))
          .catch((err) => logError("map.jobPackResume", err));
      }
    }
    if (create.length && !(await mapServerHeaders())) return 0; // signed out meanwhile
    for (const item of create) {
      await watchDownload((onProgress, onError) => OfflineManager.createPack(
        { mapStyle: styleUrl(), bounds: item.bounds, minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, metadata: { name: item.name, jobId: item.jobId } },
        onProgress,
        onError,
      )).catch((err) => logError("map.jobPackCreate", err));
    }
    return create.length;
  })()
    .catch((err) => {
      logError("map.jobPacks", err);
      return 0;
    })
    .finally(() => {
      jobRun = null;
    });
  return jobRun;
}

// ---- for the Dashboard reminder ---------------------------------------------------------------------------------

// { region: 'none' | 'downloading' | 'complete', percent, missing: [job ids with no map offline] }, or null on web.
export async function offlineMapStatus(openJobs) {
  if (!supported) return null;
  try {
    const [region, packs] = await Promise.all([myRegion({ online: false }), readPacks()]);
    const regionPack = packs.find((p) => p.name === REGION_PACK);
    const regionBbox = regionPack?.pack.metadata?.bbox || region?.bbox || regionPack?.bounds || null;
    const missing = jobsWithoutMap({ openJobs, regionBbox, regionComplete: Boolean(regionPack?.complete), packs });
    return {
      region: !regionPack ? "none" : regionPack.complete ? "complete" : "downloading",
      percent: regionPack?.percent ?? 0,
      missing: missing.map((j) => j.id),
    };
  } catch (err) {
    logError("map.status", err);
    return null;
  }
}

// The reminder's button: everything now, on any network (the crew chose to).
export async function downloadOfflineMapsNow(openJobs) {
  await ensureRegionPack();
  await ensureJobPacks(openJobs, { force: true });
}
