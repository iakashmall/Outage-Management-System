// Request ID + one access-log line per API call, so a failed call can be found in the logs without guessing.
//
// - Every request gets an ID: the caller's X-Request-Id when it looks sane (letters, digits, - _ . :, up to 64),
//   otherwise a new UUID. It is sent back in the X-Request-Id response header.
// - Every error answer (status >= 400 with a JSON object body) also carries it as "requestId", so a user or the
//   crew app can quote it and an admin can grep for it: docker compose logs oms-backend | grep <id>.
// - When the answer is sent, one line goes to stdout:
//     [req] <id> <METHOD> <path> <status> <ms>ms user=<username|-> ip=<peer ip> [fwd=<X-Forwarded-For>]
//   ip is whoever connected (Caddy, for the dashboard); fwd is what that proxy says the client was. It is only
//   logged, never trusted (Express "trust proxy" stays off: the crew app reaches :4000 directly and could fake it).
//   The path has no query string (it can carry phone numbers or search text). /api/health is skipped: load
//   balancers poll it every few seconds. Successful map tile/style requests (/api/map/..., ending in a file
//   extension such as .pbf .png .json) are skipped too: one map pan asks for dozens; their failures are logged.
// ACCESS_LOG: all (default) | errors (only status >= 400, for very high request rates) | off.
import { randomUUID } from 'node:crypto';

const SANE_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const SKIP = new Set(['/api/health']);
const MAP_FILE = /^\/api\/map\/.*\.[a-z0-9]{2,5}$/i;

export function requestId(req) {
  const given = req.get('x-request-id');
  return given && SANE_ID.test(given) ? given : randomUUID();
}

export function requestLog({ mode = process.env.ACCESS_LOG || 'all', log = console.log } = {}) {
  return (req, res, next) => {
    req.id = requestId(req);
    res.set('X-Request-Id', req.id);

    // Add requestId to JSON error bodies, whichever route or middleware sends them.
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body) && !('requestId' in body)) {
        body = { ...body, requestId: req.id };
      }
      return json(body);
    };

    if (mode === 'off') return next();
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const path = req.originalUrl.split('?')[0];
      if (SKIP.has(path)) return;
      if (res.statusCode < 400 && (mode === 'errors' || MAP_FILE.test(path))) return;
      const fwd = (req.get('x-forwarded-for') || '').slice(0, 100).replace(/\s+/g, '');
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      log(`[req] ${req.id} ${req.method} ${path} ${res.statusCode} ${ms.toFixed(0)}ms user=${req.user?.username || '-'} ip=${req.socket.remoteAddress}${fwd ? ` fwd=${fwd}` : ''}`);
    });
    next();
  };
}
