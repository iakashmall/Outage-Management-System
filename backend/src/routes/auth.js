import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import { crewSessions } from '../domain/crewSessions.js';

// Configurable, same pattern as DATABASE_URL/REDIS_URL/KAFKA_BROKERS — the
// right value depends on where this runs:
//   - Laptop dev (Keycloak via docker-compose, no other containers): http://localhost:18080/...
//   - Inside Docker (backend + keycloak both containers, same compose network):
//     http://keycloak:8080/... — "keycloak" is the container's service name,
//     not localhost, because localhost inside a container means the
//     container itself, not its neighbors. Note this is Keycloak's internal
//     container port (unchanged by the host-side port remap), not the
//     host-mapped 18080. Same lesson as the earlier Postgres/Redis/Kafka
//     container-networking fixes.
const KEYCLOAK_JWKS_URI = process.env.KEYCLOAK_JWKS_URI
  || 'http://localhost:18080/realms/oms-upcl/protocol/openid-connect/certs';

const client = jwksClient({ jwksUri: KEYCLOAK_JWKS_URI });

function getKey(header, callback) {
  client.getSigningKey(header.kid, (err, key) => {
    if (err) return callback(err);
    callback(null, key.getPublicKey());
  });
}

// Checks a Keycloak access token: signature (realm keys), expiry, and that the crew login was not since
// signed in on another phone. Resolves to req.user's shape; rejects with { status, body } for a 401.
// Shared by requireAuth (REST) and socketAuth (Socket.IO).
export function verifyToken(token) {
  return new Promise((resolve, reject) => {
    if (!token) return reject({ status: 401, body: { error: 'Missing bearer token' } });
    jwt.verify(token, getKey, { algorithms: ['RS256'] }, (err, decoded) => {
      if (err) return reject({ status: 401, body: { error: 'Invalid or expired token' } });
      // Crew app: an older sign-in of a crew login that was since signed in on another phone (domain/crewSessions.js).
      const replaced = crewSessions.check(decoded);
      if (replaced) return reject({ status: 401, body: replaced });
      resolve({
        username: decoded.preferred_username,
        roles: (decoded.realm_access && decoded.realm_access.roles) || [],
        crewId: decoded.crew_id || null,
      });
    });
  });
}

// Verifies the Bearer token on every request and attaches the decoded
// roles to req.user. Rejects with 401 if missing/invalid.
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  verifyToken(token).then((user) => { req.user = user; next(); }, (e) => res.status(e.status).json(e.body));
}

// Socket.IO: the client sends its access token in the handshake (io(url, { auth: { token } })). Without a
// valid one the connection is refused ("unauthorized"), so live events (incidents, crew positions, alarms)
// reach signed-in users only. Checked at connect; a socket that stays open is not cut when the token expires.
export function socketAuth(socket, next) {
  verifyToken(socket.handshake.auth && socket.handshake.auth.token)
    .then((user) => { socket.data.user = user; next(); }, () => next(new Error('unauthorized')));
}

// Use after requireAuth on routes that need a specific role.
export function requireRole(...allowed) {
  return (req, res, next) => {
    if (!req.user || !allowed.some((r) => req.user.roles.includes(r))) {
      return res.status(403).json({ error: 'Insufficient role' });
    }
    next();
  };
}