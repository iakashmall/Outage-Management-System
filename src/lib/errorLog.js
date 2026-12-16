// src/lib/errorLog.js
// Errors the app used to swallow silently (a failed save, a refused report, a
// crash) are written down here instead, so a problem on a crew's phone can be
// found later. Recording an error never changes what the app does next: every
// function here returns normally and never throws.
//
// The log lives on the phone (the last MAX_ENTRIES, repeats counted, not
// stored again) and is sent to the OMS server (POST /mobile/crews/:id/app-errors)
// at most once a minute while signed in. If the server has no such route yet,
// or there is no signal, the entries stay on the phone for the next try.
// api.js is loaded only when sending: it (and server.js) record their own
// errors here, so a static import would make an import loop.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

const LOG_KEY = "oms-app-errors";
export const MAX_ENTRIES = 50;
const MAX_UPLOAD = 20;
const UPLOAD_GAP_MS = 60000;
const MAX_TEXT = 500;
const MAX_STACK = 1500;

const clip = (value, max) => {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

function describe(err) {
  if (err instanceof Error) return { message: clip(err.message || err.name, MAX_TEXT), stack: clip(err.stack, MAX_STACK) };
  if (err && typeof err === "object") {
    try {
      return { message: clip(err.message || JSON.stringify(err), MAX_TEXT), stack: "" };
    } catch {
      return { message: "unprintable error object", stack: "" };
    }
  }
  return { message: clip(err, MAX_TEXT), stack: "" };
}

async function readLog() {
  try {
    const parsed = JSON.parse((await AsyncStorage.getItem(LOG_KEY)) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Writes go one at a time, so two errors at once don't overwrite each other.
let chain = Promise.resolve();
function update(change) {
  const run = chain.then(async () => {
    const next = change(await readLog());
    if (next) await AsyncStorage.setItem(LOG_KEY, JSON.stringify(next));
  });
  chain = run.catch(() => {});
  return chain;
}

// Records one error. `where` names the place it happened, e.g. "jobs.refresh".
// Returns a promise that settles once it is stored (callers need not wait).
export function logError(where, err) {
  try {
    const { message, stack } = describe(err);
    const at = new Date().toISOString();
    if (typeof __DEV__ !== "undefined" && __DEV__) console.warn(`[${where}]`, message);
    return update((log) => {
      // A repeat (e.g. the same "no signal" every poll) only counts up, so it
      // can't push other errors out of the log.
      const same = log.find((e) => !e.sent && e.where === where && e.message === message);
      if (same) {
        same.count = (same.count || 1) + 1;
        same.lastAt = at;
        return log;
      }
      log.push({ where: clip(where, 80), message, stack, at, lastAt: at, count: 1, platform: Platform.OS });
      return log.slice(-MAX_ENTRIES);
    });
  } catch {
    return Promise.resolve();
  }
}

// For promise chains: `.catch(quiet("alerts.setup"))` records the error and
// resolves to undefined, exactly like the `.catch(() => {})` it replaces.
export const quiet = (where) => (err) => {
  logError(where, err);
};

export async function getErrorLog() {
  await chain;
  return readLog();
}

export async function clearErrorLog() {
  await chain;
  await AsyncStorage.removeItem(LOG_KEY).catch(() => {});
}

// Sends entries not sent yet. Throttled, so calling it from a frequent timer
// is fine. Resolves to the number sent (0 when nothing went).
let lastUpload = 0;
let uploading = null;
export function uploadErrorLog(crewId, { force = false } = {}) {
  if (!crewId || uploading || (!force && Date.now() - lastUpload < UPLOAD_GAP_MS)) return Promise.resolve(0);
  lastUpload = Date.now();
  uploading = (async () => {
    const batch = (await getErrorLog()).filter((e) => !e.sent).slice(0, MAX_UPLOAD);
    if (!batch.length) return 0;
    try {
      const { sendAppErrors } = await import("./api");
      await sendAppErrors(crewId, batch.map(({ sent, ...entry }) => entry));
    } catch {
      return 0; // no signal, or a server without the route: keep them for later
    }
    const sentAt = new Set(batch.map((e) => `${e.where}|${e.at}`));
    await update((log) => log.map((e) => (sentAt.has(`${e.where}|${e.at}`) ? { ...e, sent: true } : e)));
    return batch.length;
  })().finally(() => {
    uploading = null;
  });
  return uploading;
}

// Crashes nobody catches (a fatal JS error closes the app). The error is
// stored first, waiting at most a moment, then React Native's own handler
// runs as before.
let installed = false;
export function installCrashHandler() {
  const errorUtils = globalThis.ErrorUtils;
  if (installed || !errorUtils?.setGlobalHandler) return;
  installed = true;
  const previous = errorUtils.getGlobalHandler?.();
  errorUtils.setGlobalHandler((err, isFatal) => {
    const stored = logError(isFatal ? "crash.fatal" : "crash.uncaught", err);
    const done = () => previous?.(err, isFatal);
    if (!isFatal) {
      done();
      return;
    }
    Promise.race([stored, new Promise((resolve) => setTimeout(resolve, 500))]).then(done, done);
  });
}

// Only for tests.
export function _resetForTests() {
  lastUpload = 0;
  uploading = null;
  installed = false;
}
