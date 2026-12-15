// src/lib/__tests__/plannedOutage.test.mjs — npm run test:app
// Planned-outage gates and step states (lib/plannedOutage.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnreachable, stepUiState, gateFor, flushConfirmations } from "../plannedOutage.js";

test("unreachable = no answer, 5xx, 408 or 429", () => {
  assert.ok(isUnreachable(new Error("x")) && isUnreachable({ status: 503 }) && isUnreachable({ status: 429 }));
  assert.ok(!isUnreachable({ status: 409 }));
});

test("step states", () => {
  assert.equal(stepUiState({ id: 1, state: "confirmed" }, {}, []), "confirmed");
  assert.equal(stepUiState({ id: 1, mine: true }, {}, [{ step_id: 1 }]), "unsynced");
  assert.equal(stepUiState({ id: 1, mine: true }, {}, [{ step_id: 1, last_code: "X" }]), "rejected");
  assert.equal(stepUiState({ id: 2, mine: false }, {}, []), "control_room");
  assert.equal(stepUiState({ id: 2, mine: true, actionable: true }, {}, [{ step_id: 1 }]), "pending");
  assert.equal(stepUiState({ id: 2, mine: true, actionable: true }, {}, []), "actionable");
});

const view = (over = {}) => ({ status: "active", steps: [{ phase: "isolate", mine: true, state: "confirmed" }], permit: { state: "issued" }, ...over });

test("Work Started needs own isolation confirmed and the permit issued", () => {
  assert.match(gateFor(null, "Work Started"), /Needs a connection/);
  assert.equal(gateFor(view(), "Work Started"), null);
  assert.match(gateFor(view({ steps: [{ phase: "isolate", mine: true, state: "pending" }] }), "Work Started"), /isolation steps/);
  assert.match(gateFor(view({ permit: { state: "requested" } }), "Work Started"), /issue the permit/);
  assert.match(gateFor(view({ permit: null }), "Work Started"), /Request the work permit/);
});

test("Work Finished needs the permit returned, or no open permit once restoring", () => {
  assert.equal(gateFor(view({ permit: { state: "returned" } }), "Work Finished"), null);
  assert.match(gateFor(view(), "Work Finished"), /Return the work permit/);
  assert.equal(gateFor(view({ permit: null, status: "restoring" }), "Work Finished"), null);
  assert.match(gateFor(view({ permit: null }), "Work Finished"), /outage is still active/);
});

function memoryStore(items) {
  const log = [];
  return {
    log,
    items,
    list: async () => items.filter((i) => !i.removed),
    remove: async (id) => { items.find((i) => i.client_confirmation_id === id).removed = true; log.push(["remove", id]); },
    markRejected: async (id, code) => { items.find((i) => i.client_confirmation_id === id).last_code = code; log.push(["rejected", id, code]); },
    markAttempt: async (id) => { log.push(["attempt", id]); },
  };
}

test("confirmations go oldest first and stop at the first failure", async () => {
  const store = memoryStore([{ client_confirmation_id: "a" }, { client_confirmation_id: "b" }, { client_confirmation_id: "c" }]);
  const result = await flushConfirmations(store, async (item) => {
    if (item.client_confirmation_id === "b") throw Object.assign(new Error("down"), { status: 502 });
  });
  assert.deepEqual(result, { sent: 1, remaining: 2 });
  assert.deepEqual(store.log, [["remove", "a"], ["attempt", "b"]]);
});

test("a refused confirmation is marked and blocks the rest from then on", async () => {
  const store = memoryStore([{ client_confirmation_id: "a" }, { client_confirmation_id: "b" }]);
  await flushConfirmations(store, async () => { throw Object.assign(new Error("no"), { status: 409, code: "STEP_DONE" }); });
  assert.deepEqual(store.log, [["rejected", "a", "STEP_DONE"]]);
  let sends = 0;
  const again = await flushConfirmations(store, async () => { sends++; });
  assert.equal(sends, 0);
  assert.deepEqual(again, { sent: 0, remaining: 2 });
});
