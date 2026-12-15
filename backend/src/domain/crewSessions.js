// One crew login = one phone at a time, also for offline sessions.
//
// The crew app asks Keycloak for an offline session (scope offline_access) so a crew out of signal is not signed
// out after 30 minutes. Keycloak's "one phone per login" limit (scripts/setup-crew-session-limit.mjs) only ends
// normal sessions, so the first phone would keep working with its offline session. This keeps the same rule in
// the backend: for crew-app tokens, only the newest sign-in per crew (the token's auth_time, which Keycloak keeps
// across refreshes) is accepted; an older one gets 401 SESSION_REPLACED and the app signs out ("terminate oldest",
// as in Keycloak). Kept in memory: after a backend restart the first phone to call is taken as the newest until a
// newer sign-in shows up. CREW_ONE_PHONE=off switches it off.
export const SESSION_REPLACED = 'SESSION_REPLACED';
const CREW_APP_CLIENT = 'oms-mobile';

export function createCrewSessionGuard({ enabled = true } = {}) {
  const newest = new Map(); // crew id -> newest auth_time seen (seconds)
  return {
    // null when the token may be used, else the 401 body.
    check(decoded) {
      if (!enabled || decoded?.azp !== CREW_APP_CLIENT) return null;
      const crewId = decoded.crew_id;
      const authTime = Number(decoded.auth_time);
      if (!crewId || !Number.isFinite(authTime) || authTime <= 0) return null;
      const seen = newest.get(crewId) ?? 0;
      if (authTime >= seen) {
        newest.set(crewId, authTime);
        return null;
      }
      return { error: 'This crew login was signed in on another phone.', code: SESSION_REPLACED };
    },
    _reset: () => newest.clear(),
  };
}

export const crewSessions = createCrewSessionGuard({ enabled: String(process.env.CREW_ONE_PHONE || '').toLowerCase() !== 'off' });
