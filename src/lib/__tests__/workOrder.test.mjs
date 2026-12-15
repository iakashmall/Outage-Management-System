// src/lib/__tests__/workOrder.test.mjs — npm run test:app
// The crew's daily work order (lib/workOrder.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  localDate, workOrderId, dayJobs, summarize, formatMinutes, canStart, missingReasons,
  startPayload, closePayload, viewWorkOrder, START_CHECKS, DEFAULT_JOB_MIN,
} from "../workOrder.js";

const DAY = "2026-12-15";
const at = new Date(2026, 11, 15, 12, 0, 0); // local noon on DAY

test("ids and dates", () => {
  assert.equal(localDate(at), DAY);
  assert.equal(workOrderId("C003", DAY), "WO-20261215-C003");
});

test("the day: unfinished jobs in working order, done only if finished that day", () => {
  const jobs = [
    { id: "J3", status: "Acknowledged", priority: "Normal" },
    { id: "J2", status: "Acknowledged", priority: "Critical" },
    { id: "J1", status: "On Site", priority: "Normal" },
    { id: "J4", status: "Work Complete", completedAt: at.toISOString() },
    { id: "J5", status: "Completed", completedAt: new Date(2026, 11, 14, 12).toISOString() },
    { id: "J6", status: "Cancelled" },
  ];
  const { open, done } = dayJobs(jobs, DAY);
  assert.deepEqual(open.map((j) => j.id), ["J1", "J2", "J3"]);
  assert.deepEqual(done.map((j) => j.id), ["J4"]);
  const s = summarize({ open, done });
  assert.deepEqual(s, { total: 4, done: 1, open: 3, estRemainingMin: 3 * DEFAULT_JOB_MIN });
});

test("minutes read as hours", () => {
  assert.equal(formatMinutes(45), "45 min");
  assert.equal(formatMinutes(120), "2 h");
  assert.equal(formatMinutes(135), "2 h 15 min");
});

test("starting the day needs a crew member and every check", () => {
  const all = Object.fromEntries(START_CHECKS.map((c) => [c.key, true]));
  assert.ok(canStart({ members: [" Ravi "], checks: all }));
  assert.ok(!canStart({ members: ["  "], checks: all }));
  assert.ok(!canStart({ members: ["Ravi"], checks: { ...all, ppe: false } }));
});

test("ending the day needs a known reason for each open job", () => {
  const open = [{ id: "J1" }, { id: "J2" }];
  assert.deepEqual(missingReasons(open, { J1: "material", J2: "made-up" }).map((j) => j.id), ["J2"]);
});

test("payloads", () => {
  const start = startPayload({ crewId: "C003", date: DAY, members: [" A ", ""], checks: { vehicle: true }, note: "  ", location: { lat: 1, lon: 2 }, at });
  assert.deepEqual(start.members, ["A"]);
  assert.equal(start.checks.vehicle, true);
  assert.equal(start.checks.tools, false);
  assert.equal(start.note, null);
  assert.equal(start.clientRequestId, `WO-20261215-C003-start-${at.getTime()}`);
  const close = closePayload({ crewId: "C003", date: DAY, open: [{ id: "J1" }], reasons: {}, notes: { J1: " n " }, remarks: "", at });
  assert.deepEqual(close.carryOver, [{ jobId: "J1", reason: "other", note: "n" }]);
  assert.equal(close.remarks, null);
});

test("a start or end of day waiting to sync shows as done", () => {
  const base = viewWorkOrder({ crewId: "C003", date: DAY, server: null, local: null });
  assert.equal(base.status, "not_started");
  const started = viewWorkOrder({ crewId: "C003", date: DAY, server: null, local: { crewId: "C003", date: DAY, start: { startedAt: "t", members: ["A"] } } });
  assert.equal(started.status, "started");
  assert.equal(started.pendingSync, true);
  // Another crew's or another day's pending item is ignored.
  assert.equal(viewWorkOrder({ crewId: "C003", date: DAY, local: { crewId: "C004", date: DAY, start: {} } }).status, "not_started");
  // The server's answer for another day is not shown.
  assert.equal(viewWorkOrder({ crewId: "C003", date: DAY, server: { crew_id: "C003", work_date: "2026-12-14", status: "closed" } }).status, "not_started");
});
