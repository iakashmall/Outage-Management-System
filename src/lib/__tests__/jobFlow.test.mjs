// src/lib/__tests__/jobFlow.test.mjs — npm run test:app
// The crew job rules (lib/jobFlow.js): what the crew may send or undo.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isCompleted, awaitingVerification, canSendCompletion, canReopen, isReadOnly,
  completionPayload, canResendCompletion, serverJobUpdate,
} from "../jobFlow.js";

const NOW = Date.parse("2026-12-15T10:00:00Z");
const later = new Date(NOW + 60000).toISOString();
const earlier = new Date(NOW - 60000).toISOString();
const fault = { id: "J1", status: "Work Complete", planned: false, locked: false, undoUntil: later };

test("completed covers both names the server and the app use", () => {
  assert.ok(isCompleted({ status: "Work Complete" }) && isCompleted({ status: "Work Finished" }));
  assert.ok(!isCompleted({ status: "Work Started" }) && !isCompleted(null));
});

test("a finished fault job waits for verification until its incident is resolved", () => {
  const job = { ...fault, incidentId: "INC-1", incidentStatus: "pending_verification" };
  assert.ok(awaitingVerification(job));
  assert.ok(!awaitingVerification({ ...job, incidentStatus: "resolved" }));
  assert.ok(!awaitingVerification({ ...job, planned: true }));
  assert.ok(!awaitingVerification({ ...job, incidentId: null }));
});

test("completion form: fault jobs only, never once locked", () => {
  assert.ok(canSendCompletion(fault));
  assert.ok(!canSendCompletion({ ...fault, planned: true }));
  assert.ok(!canSendCompletion({ ...fault, locked: true }));
});

test("reopen only inside the undo window", () => {
  assert.ok(canReopen(fault, NOW));
  assert.ok(!canReopen({ ...fault, undoUntil: earlier }, NOW));
  assert.ok(!canReopen({ ...fault, locked: true }, NOW));
  assert.ok(!canReopen({ ...fault, status: "Work Started" }, NOW));
  assert.ok(!canReopen({ ...fault, undoUntil: null }, NOW));
});

test("read-only once locked or the undo window is over", () => {
  assert.ok(!isReadOnly(fault, NOW));
  assert.ok(isReadOnly({ ...fault, undoUntil: earlier }, NOW));
  assert.ok(isReadOnly({ ...fault, locked: true, status: "On Site" }, NOW));
  assert.ok(!isReadOnly({ ...fault, planned: true, locked: true }, NOW));
});

test("completion payload keeps only what the server accepts", () => {
  const at = new Date(NOW);
  const p = completionPayload({
    jobId: "J1", diagnosis: { cause: "c" }, partsUsed: [{ name: "fuse", qty: 2, extra: 1 }], restored: "maybe",
    signOff: { name: "Lead", signedAt: "t", other: 1 }, checklist: [{ label: 5, checked: 1 }], at,
  });
  assert.deepEqual(p.partsUsed, [{ name: "fuse", qty: 2 }]);
  assert.equal(p.restored, null);
  assert.deepEqual(p.signOff, { name: "Lead", signedAt: "t" });
  assert.deepEqual(p.checklist, [{ label: "5", checked: true, at: null }]);
  assert.equal(p.clientRequestId, `J1-${NOW}`);
  assert.equal(p.submittedAt, at.toISOString());
  assert.equal(completionPayload({ jobId: "J", diagnosis: "text", at }).diagnosis, null);
});

test("a not-delivered form is resent only from Work Started on", () => {
  assert.ok(canResendCompletion({ ...fault, status: "Work Started" }));
  assert.ok(!canResendCompletion({ ...fault, status: "On Site" }));
});

test("server answers: fields to take over and a notice when not applied", () => {
  assert.deepEqual(serverJobUpdate(null), { fields: null, notice: null });
  assert.deepEqual(serverJobUpdate({ job: { status: "On Site" }, locked: 0, undoUntil: undefined }), { fields: { status: "On Site", locked: false, undoUntil: null }, notice: null });
  assert.equal(serverJobUpdate({ applied: false, reason: "job is locked" }).notice, "not applied: job is locked");
  assert.equal(serverJobUpdate({ applied: false, reason: "already On Site" }).notice, null);
});
