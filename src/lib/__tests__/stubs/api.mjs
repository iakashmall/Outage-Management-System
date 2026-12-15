// Records what offlineQueue sends; globalThis.__apiCalls is reset by tests.
const calls = () => (globalThis.__apiCalls ??= []);
const ok = (kind) => async (...args) => { calls().push({ kind, args }); return { applied: true }; };
export const updateJobStatus = ok("status");
export const uploadJobPhoto = ok("photo");
export const saveAssetScan = ok("scan");
export const postJobCompletion = ok("completion");
export const postJobChecklist = ok("checklist");
export const startWorkOrder = ok("wo-start");
export const closeWorkOrder = ok("wo-close");
export const isSignedIn = async () => true;
export const isNotYourJob = (err) => err?.code === "NOT_YOUR_JOB";
// errorLog.js: fails while globalThis.__appErrorsDown is set (no signal).
export const sendAppErrors = async (crewId, errors) => {
  if (globalThis.__appErrorsDown) throw new Error("Network request failed");
  calls().push({ kind: "app-errors", args: [crewId, errors] });
  return { stored: errors.length };
};
