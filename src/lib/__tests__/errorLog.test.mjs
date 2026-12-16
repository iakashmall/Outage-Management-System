// src/lib/__tests__/errorLog.test.mjs — npm run test:app
// The phone's error log (lib/errorLog.js): recording never throws, repeats
// are counted, and entries leave the phone only once the server took them.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { logError, quiet, getErrorLog, uploadErrorLog, installCrashHandler, MAX_ENTRIES, _resetForTests } from "../errorLog.js";

const storage = (globalThis.__asyncStorage ??= new Map());
const apiCalls = () => globalThis.__apiCalls;
beforeEach(() => {
  storage.clear();
  globalThis.__apiCalls = [];
  globalThis.__appErrorsDown = false;
  _resetForTests();
});

test("records where and what, and counts repeats on one entry", async () => {
  logError("jobs.refresh", new Error("Network request failed"));
  logError("map.load", "plain text");
  await logError("jobs.refresh", new Error("Network request failed"));
  const log = await getErrorLog();
  assert.equal(log.length, 2);
  assert.equal(log[0].where, "jobs.refresh");
  assert.equal(log[0].count, 2);
  assert.equal(log[1].message, "plain text");
});

test("quiet() resolves to undefined like the empty catch it replaces", async () => {
  const value = await Promise.reject(new Error("boom")).catch(quiet("x"));
  assert.equal(value, undefined);
  await getErrorLog();
  assert.equal((await getErrorLog())[0].message, "boom");
});

test("never throws, even for odd values or broken storage", async () => {
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => logError("a", circular));
  assert.doesNotThrow(() => logError("b", undefined));
  storage.set("oms-app-errors", "{broken");
  await logError("c", new Error("after broken storage"));
  assert.equal((await getErrorLog()).at(-1).message, "after broken storage");
});

test("keeps only the newest MAX_ENTRIES", async () => {
  for (let i = 0; i < MAX_ENTRIES + 5; i++) logError(`w${i}`, new Error("e"));
  const log = await getErrorLog();
  assert.equal(log.length, MAX_ENTRIES);
  assert.equal(log[0].where, "w5");
});

test("upload sends unsent entries once and marks them sent", async () => {
  await logError("a", new Error("one"));
  assert.equal(await uploadErrorLog("C003"), 1);
  assert.equal(apiCalls().length, 1);
  assert.equal(apiCalls()[0].args[0], "C003");
  assert.equal(apiCalls()[0].args[1][0].sent, undefined);
  assert.equal(await uploadErrorLog("C003", { force: true }), 0); // nothing new
  // The same error again is a new entry, not a count on the sent one.
  await logError("a", new Error("one"));
  assert.equal((await getErrorLog()).length, 2);
});

test("no signal: entries stay for the next try; uploads are throttled", async () => {
  await logError("a", new Error("one"));
  globalThis.__appErrorsDown = true;
  assert.equal(await uploadErrorLog("C003"), 0);
  globalThis.__appErrorsDown = false;
  assert.equal(await uploadErrorLog("C003"), 0); // within a minute of the last try
  assert.equal(await uploadErrorLog("C003", { force: true }), 1);
  assert.equal(await uploadErrorLog(null, { force: true }), 0);
});

test("crash handler stores the error, then calls the previous handler", async () => {
  const seen = [];
  let handler = (err, fatal) => seen.push([err.message, fatal]);
  globalThis.ErrorUtils = { getGlobalHandler: () => handler, setGlobalHandler: (h) => { handler = h; } };
  try {
    installCrashHandler();
    handler(new Error("kaboom"), true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(seen, [["kaboom", true]]);
    assert.equal((await getErrorLog())[0].where, "crash.fatal");
  } finally {
    delete globalThis.ErrorUtils;
  }
});
