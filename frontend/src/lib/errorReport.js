// Errors the web app used to lose: a screen that crashed (ScreenBoundary only showed a message),
// an error thrown in a click handler or a timer, a promise nobody caught, a background load that
// failed behind a `.catch(() => {})`. They are now sent to the backend (POST /api/web-errors),
// which writes each to its log with the user, the screen and the stack, so "the screen went blank
// for an operator" can be found and explained afterwards. Same entry format as the crew app's
// src/lib/errorLog.js (backend/src/domain/appErrors.js checks it).
//
// Reporting never changes what the app does next: every function here returns normally.
// Not reported: server errors (5xx: the backend has already logged them, with the request id),
// a 401 (the sign-in redirect handles it) and a lost connection (it says nothing about why).
// No imports, so `node --test` can load it; main.jsx gives it the sender.

export const MAX_QUEUE = 50; // entries waiting to be sent
export const MAX_BATCH = 20; // the server's limit per request
export const MAX_PER_SESSION = 200; // a loop that throws must not flood the log
export const FLUSH_MS = 10000;
const LIMITS = { where: 80, message: 500, stack: 1500 };

const clip = (value, max) => {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

// Noise that says nothing about our code: a browser extension, a cross-origin script without
// details, Chrome's harmless ResizeObserver warning.
export function ignorable(message, source) {
  const m = String(message || '');
  if (/ResizeObserver loop/i.test(m) || m === 'Script error.' || m === 'Script error') return true;
  return /^(chrome|moz|safari(-web)?)-extension:/.test(String(source || ''));
}

const NETWORK = /Failed to fetch|NetworkError|Load failed|network error|ERR_NETWORK|ERR_INTERNET_DISCONNECTED/i;

// Whether an error caught by quiet() or an unhandled rejection is worth sending.
export function shouldReport(err) {
  if (err == null) return false;
  if (typeof err.status === 'number' && (err.status >= 500 || err.status === 401)) return false;
  if (err.name === 'AbortError') return false;
  if (err instanceof TypeError && NETWORK.test(err.message || '')) return false;
  return !ignorable(err.message, err.stack);
}

function describe(err, extraStack) {
  let message;
  let stack = '';
  if (err instanceof Error) {
    message = err.message || err.name;
    // "TypeError: Cannot read properties of undefined" - the type is half of the why.
    if (err.name && err.name !== 'Error' && !message.startsWith(err.name)) message = `${err.name}: ${message}`;
    if (typeof err.status === 'number') message += ` (HTTP ${err.status})`;
    stack = err.stack || '';
  } else if (err && typeof err === 'object') {
    try { message = err.message || JSON.stringify(err); } catch { message = 'unprintable error object'; }
  } else {
    message = String(err);
  }
  if (extraStack) {
    // React's component stack says which component was rendering: keep the top of both.
    stack = `${clip(stack, 900)}\n--- component stack ---${clip(extraStack, LIMITS.stack - 930)}`;
  }
  return { message: clip(message || 'unknown error', LIMITS.message), stack: clip(stack, LIMITS.stack) };
}

export function createReporter({ send = null, now = () => Date.now(), schedule = (fn, ms) => setTimeout(fn, ms), log = (...a) => console.warn(...a) } = {}) {
  let sender = send;
  let queue = [];
  let screen = '';
  let added = 0;
  let timer = null;
  let flushing = null;
  let capWarned = false;

  const kick = () => {
    if (timer || !sender || !queue.length) return;
    timer = schedule(() => { timer = null; flush(); }, FLUSH_MS);
  };

  function report(where, err, extraStack) {
    try {
      const { message, stack } = describe(err, extraStack);
      const place = clip(`${screen || '-'}:${where}`, LIMITS.where);
      const at = new Date(now()).toISOString();
      // A repeat (the same failing poll every minute) only counts up.
      const same = queue.find((e) => e.where === place && e.message === message);
      if (same) {
        same.count += 1;
        same.lastAt = at;
        return;
      }
      if (added >= MAX_PER_SESSION) {
        if (!capWarned) { capWarned = true; log('[errorReport] session limit reached; further errors stay in this console only'); }
        return;
      }
      added += 1;
      queue.push({ where: place, message, stack, platform: 'web', count: 1, at, lastAt: at });
      if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
      kick();
    } catch { /* reporting must never throw */ }
  }

  // For promise chains: `.catch(quiet('incidents.crews'))` resolves to undefined exactly like the
  // `.catch(() => {})` it replaces, but the reason shows in the console and, when it is worth it,
  // in the backend log.
  const quiet = (where) => (err) => {
    try {
      log(`[${where}]`, err);
      if (shouldReport(err)) report(where, err);
    } catch { /* never throws */ }
    return undefined;
  };

  function flush({ keepalive = false } = {}) {
    if (flushing || !sender || !queue.length) return flushing || Promise.resolve(0);
    const batch = queue.slice(0, MAX_BATCH);
    queue = queue.slice(batch.length);
    flushing = Promise.resolve()
      .then(() => sender(batch, { keepalive }))
      .then(() => batch.length, (err) => {
        // A 4xx means the server will refuse this batch again: drop it. Otherwise (no signal,
        // server restarting) keep it for the next try.
        if (!(err?.status >= 400 && err.status < 500)) queue = [...batch, ...queue].slice(-MAX_QUEUE);
        return 0;
      })
      .finally(() => { flushing = null; kick(); });
    return flushing;
  }

  return {
    report,
    quiet,
    flush,
    setSender(fn) { sender = fn; kick(); },
    setScreen(name) { screen = String(name || ''); },
    pending: () => queue.map((e) => ({ ...e })),
  };
}

export const reporter = createReporter();
export const reportError = (where, err, extraStack) => reporter.report(where, err, extraStack);
export const quiet = (where) => reporter.quiet(where);

// Errors nobody caught: thrown in an event handler or timer (React's error boundaries do not see
// those), and rejected promises without a .catch.
const installedOn = new WeakSet();
export function installGlobalHandlers(target = globalThis.window, r = reporter) {
  if (!target?.addEventListener || installedOn.has(target)) return;
  installedOn.add(target);
  target.addEventListener('error', (ev) => {
    if (ignorable(ev.message, ev.filename)) return;
    r.report('uncaught', ev.error || new Error(`${ev.message} (${ev.filename}:${ev.lineno}:${ev.colno})`));
  });
  target.addEventListener('unhandledrejection', (ev) => {
    if (shouldReport(ev.reason)) r.report('unhandled-promise', ev.reason ?? new Error('promise rejected without a reason'));
  });
  // Last chance to send what is waiting when the tab closes or reloads.
  target.addEventListener('pagehide', () => { r.flush({ keepalive: true }); });
}
