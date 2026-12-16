// src/lib/__tests__/jobDraft.test.mjs — npm run test:app
// The job screen's saved progress and last page (lib/jobDraft.js).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { loadDraft, saveDraft, clearDraft, saveLastPage, loadLastPage } from "../jobDraft.js";

const storage = (globalThis.__asyncStorage ??= new Map());
beforeEach(() => storage.clear());

test("quick saves merge in order instead of overwriting each other", async () => {
  saveDraft("J1", { priority: [1] });
  saveDraft("J1", { diagnosis: { cause: "x" } });
  await saveDraft("J1", { priority: [1, 2] });
  assert.deepEqual(await loadDraft("J1"), { priority: [1, 2], diagnosis: { cause: "x" } });
  await clearDraft("J1");
  assert.deepEqual(await loadDraft("J1"), {});
});

test("a broken draft reads as empty", async () => {
  storage.set("oms-job-draft:J2", "{not json");
  assert.deepEqual(await loadDraft("J2"), {});
});

test("last page round-trips and ignores junk", async () => {
  await saveLastPage({ tab: "Jobs", jobId: "J1", extra: 1 });
  assert.deepEqual(await loadLastPage(), { tab: "Jobs", jobId: "J1" });
  storage.set("oms-last-page", JSON.stringify({ tab: 5 }));
  assert.equal(await loadLastPage(), null);
});
