// Errors the crew app recorded on a phone (src/lib/errorLog.js in the app),
// sent in small batches. Only checked and trimmed here; the route writes each
// one to the backend log, where ops can search them by crew.
export const MAX_APP_ERRORS = 20;
const LIMITS = { where: 80, message: 500, stack: 1500, platform: 20 };

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const time = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);

// Returns { errors } or { error } (a message for a 400).
export function parseAppErrors(body) {
  const list = body?.errors;
  if (!Array.isArray(list)) return { error: 'errors must be an array' };
  if (list.length > MAX_APP_ERRORS) return { error: `at most ${MAX_APP_ERRORS} errors per request` };
  const errors = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const message = text(item.message, LIMITS.message);
    if (!message) continue;
    errors.push({
      where: text(item.where, LIMITS.where) || 'unknown',
      message,
      stack: text(item.stack, LIMITS.stack),
      platform: text(item.platform, LIMITS.platform),
      count: Number.isInteger(item.count) && item.count > 0 ? Math.min(item.count, 1e6) : 1,
      at: time(item.at),
      lastAt: time(item.lastAt),
    });
  }
  return { errors };
}
