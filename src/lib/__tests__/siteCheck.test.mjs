// src/lib/__tests__/siteCheck.test.mjs — npm run test:app
// On Site / Work Started only within 50 m of the job (lib/siteCheck.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { siteBlock, distanceM, SITE_RADIUS_M } from "../siteCheck.js";

const job = { coordinates: { lat: 30.3476, lon: 78.0808 } };
// About 1.11 m of latitude per 0.00001 degree.
const north = (m) => ({ lat: job.coordinates.lat + m / 111195, lon: job.coordinates.lon });

test("distance is in metres", () => {
  assert.ok(Math.abs(distanceM(job.coordinates, north(100)) - 100) < 1);
});

test("inside the radius goes ahead, outside is blocked with the distance", () => {
  assert.equal(siteBlock(job, "On Site", north(SITE_RADIUS_M - 5)), null);
  assert.match(siteBlock(job, "On Site", north(300)), /You are 300 m from the site/);
  assert.match(siteBlock(job, "Work Started", north(2500)), /2\.5 km/);
});

test("only On Site and Work Started are checked; planned jobs never", () => {
  assert.equal(siteBlock(job, "En Route", north(5000)), null);
  assert.equal(siteBlock({ ...job, planned: true }, "On Site", north(5000)), null);
});

test("no GPS fix blocks; a job without a location never does", () => {
  assert.match(siteBlock(job, "On Site", {}), /no GPS position/);
  assert.equal(siteBlock({ coordinates: null }, "On Site", {}), null);
});
