// src/lib/__tests__/packPlan.test.mjs — npm run test:app
// Which offline map packs the phone should hold (lib/offlineMap/packPlan.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { planJobPacks, jobsWithoutMap, jobsNeedingPacks, covers, bboxAround, jobPackName, MAX_JOB_PACKS } from "../offlineMap/packPlan.js";

// Haridwar division (about 24 x 24 km) and jobs inside, at its edge, and far away.
const REGION = bboxAround(29.9457, 78.1642, 12);
const job = (id, lat, lon) => ({ id, coordinates: { lat, lon } });
const inside = job("IN", 29.9457, 78.1642);
const edge = job("EDGE", 29.9457 + 11.5 / 110.574, 78.1642); // 0.5 km from the north edge
const remote = job("FAR", 30.73, 78.44); // Uttarkashi side, ~90 km away
const noSite = { id: "NOSITE", coordinates: null };

test("bbox helpers", () => {
  const b = bboxAround(30, 78, 6);
  assert.ok(covers(b, 30, 78) && !covers(b, 30.2, 78));
  assert.ok(Math.abs((b[3] - b[1]) * 110.574 - 12) < 0.01);
  assert.ok(!covers(null, 30, 78) && !covers(b, NaN, 78));
});

test("jobs inside the region need no pack; at the edge, far away, or with no region they do", () => {
  assert.deepEqual(jobsNeedingPacks([inside, edge, remote, noSite], REGION).map((j) => j.id), ["EDGE", "FAR"]);
  assert.deepEqual(jobsNeedingPacks([inside, noSite], null).map((j) => j.id), ["IN"]);
});

test("plan: create the missing packs, keep existing ones, remove packs of jobs that are gone", () => {
  const plan = planJobPacks({ openJobs: [inside, remote, edge], regionBbox: REGION, existing: ["spike-region", jobPackName("FAR"), jobPackName("OLD")] });
  assert.deepEqual(plan.create.map((c) => c.jobId), ["EDGE"]);
  assert.equal(plan.create[0].name, "job:EDGE");
  assert.ok(covers(plan.create[0].bounds, edge.coordinates.lat, edge.coordinates.lon, 5));
  assert.deepEqual(plan.remove, ["job:OLD"]); // never the region pack
});

test("plan: at most MAX_JOB_PACKS, in job-list order", () => {
  const many = Array.from({ length: MAX_JOB_PACKS + 3 }, (_, i) => job(`J${i}`, 31 + i * 0.2, 77));
  const plan = planJobPacks({ openJobs: many, regionBbox: REGION });
  assert.equal(plan.create.length, MAX_JOB_PACKS);
  assert.equal(plan.create[0].jobId, "J0");
});

test("reminder: jobs with no map offline", () => {
  const packs = [{ name: jobPackName("FAR"), complete: true }, { name: jobPackName("EDGE"), complete: false }];
  assert.deepEqual(jobsWithoutMap({ openJobs: [inside, edge, remote, noSite], regionBbox: REGION, regionComplete: true, packs }).map((j) => j.id), ["EDGE"]);
  // Region not downloaded yet: the job inside it has no map either.
  assert.deepEqual(jobsWithoutMap({ openJobs: [inside, remote], regionBbox: REGION, regionComplete: false, packs }).map((j) => j.id), ["IN"]);
});
