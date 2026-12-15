// src/lib/__tests__/lockout.test.mjs — npm run test:app
// Sign-in lockout after repeated failures (lib/lockout.js).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { getLockoutStatus, recordFailedAttempt, resetAttempts, MAX_ATTEMPTS } from "../lockout.js";

const storage = (globalThis.__asyncStorage ??= new Map());
beforeEach(() => storage.clear());

test("locks after MAX_ATTEMPTS failures and counts down", async () => {
  let status;
  for (let i = 1; i < MAX_ATTEMPTS; i++) status = await recordFailedAttempt();
  assert.equal(status.locked, false);
  assert.equal(status.attempts, MAX_ATTEMPTS - 1);
  status = await recordFailedAttempt();
  assert.equal(status.locked, true);
  assert.ok(status.remainingMs > 0);
});

test("reset clears the lock", async () => {
  for (let i = 0; i < MAX_ATTEMPTS; i++) await recordFailedAttempt();
  await resetAttempts();
  assert.deepEqual(await getLockoutStatus(), { locked: false, remainingMs: 0, attempts: 0 });
});

test("an expired lock opens again", async () => {
  storage.set("oms-login-attempts", String(MAX_ATTEMPTS));
  storage.set("oms-login-lock-until", String(Date.now() - 1000));
  const status = await getLockoutStatus();
  assert.equal(status.locked, false);
  assert.equal(storage.has("oms-login-lock-until"), false);
});
