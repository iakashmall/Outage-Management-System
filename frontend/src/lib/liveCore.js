// Pure logic behind the live screen lists (lib/liveIncidents.js) and the
// reload limit (useLiveRefresh in lib/ui.jsx). No browser or React imports, so
// it runs under `node --test` (liveCore.test.js).

export const DONE = ['resolved', 'closed', 'cancelled'];
export const LIVE_WINDOW_MS = 24 * 3600e3; // the server's default live view (LIST_RECENT_HOURS)

// Whether an incident belongs in the live view: by the server's rule
// (repo.incidentsLive) -- unfinished, or opened/resolved inside the window.
export function isLive(i, now = Date.now(), windowMs = LIVE_WINDOW_MS) {
  if (!DONE.includes(i.status)) return true;
  const t = Math.max(Date.parse(i.opened_at || 0) || 0, Date.parse(i.resolved_at || 0) || 0);
  return now - t < windowMs;
}

// A socket payload good enough to apply in place; anything less means "resync".
export const isFullRow = (row) => !!(row && row.id && row.status && row.opened_at);

// Apply queued rows (Map id -> row) to the list: merge into the existing row,
// add new ones, drop rows that left the live view; newest first.
export function applyUpdates(list, pending, now = Date.now()) {
  const byId = new Map(list.map((i) => [i.id, i]));
  for (const [id, row] of pending) {
    const merged = { ...(byId.get(id) || {}), ...row };
    if (isLive(merged, now)) byId.set(id, merged); else byId.delete(id);
  }
  return [...byId.values()].sort((a, b) => String(b.opened_at || '').localeCompare(String(a.opened_at || '')));
}

// Run fn at most once per ms: the first call runs at once, calls inside the
// window fold into one run at its end (so the last change is never missed).
// clock/schedule are injectable for tests.
export function makeThrottle(fn, ms, { now = () => Date.now(), schedule = setTimeout, cancel = clearTimeout } = {}) {
  let last = -Infinity, timer = null;
  const run = () => { timer = null; last = now(); fn(); };
  const call = () => {
    if (timer) return;
    const wait = last + ms - now();
    if (wait <= 0) run(); else timer = schedule(run, wait);
  };
  call.cancel = () => { if (timer) cancel(timer); timer = null; };
  return call;
}
