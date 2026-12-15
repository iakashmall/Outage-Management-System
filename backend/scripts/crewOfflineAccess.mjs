// Shared by setup-mobile-keycloak.mjs and setup-crew-session-limit.mjs.
//
// The crew app asks for an offline session (scope offline_access): Keycloak then keeps the sign-in for
// offlineSessionIdleTimeout (30 days) without contact, instead of ssoSessionIdleTimeout (30 min), so a crew out of
// signal is still signed in when it comes back. Keycloak refuses the whole sign-in when the client or the user may
// not have it (the app then signs in without it), so: the scope is offered to the client, and the crew role
// carries the offline_access role. One phone per crew login stays enforced by the backend
// (src/domain/crewSessions.js), because Keycloak's session limit does not end offline sessions.
// kc(method, path, body): the calling script's admin REST helper for the realm. Idempotent.
export async function ensureCrewOfflineAccess(kc, { clientId = 'oms-mobile', crewRole = 'field_crew' } = {}) {
  const [client] = await kc('GET', `/clients?clientId=${clientId}`);
  if (!client) throw new Error(`Client ${clientId} is missing: run npm run keycloak:mobile first.`);
  const [defaults, optional, all] = await Promise.all([
    kc('GET', `/clients/${client.id}/default-client-scopes`),
    kc('GET', `/clients/${client.id}/optional-client-scopes`),
    kc('GET', '/client-scopes'),
  ]);
  const scope = all.find((s) => s.name === 'offline_access');
  if (!scope) throw new Error('The realm has no offline_access client scope.');
  if ([...defaults, ...optional].some((s) => s.name === 'offline_access')) console.log(`  client: ${clientId} already offers offline_access`);
  else {
    await kc('PUT', `/clients/${client.id}/optional-client-scopes/${scope.id}`);
    console.log(`  client: ${clientId} now offers offline_access`);
  }
  const offlineRole = await kc('GET', '/roles/offline_access');
  if (!offlineRole) throw new Error('The realm has no offline_access role.');
  const composites = (await kc('GET', `/roles/${crewRole}/composites`)) || [];
  if (composites.some((r) => r.name === 'offline_access')) console.log(`  role: ${crewRole} already includes offline_access`);
  else {
    await kc('POST', `/roles/${crewRole}/composites`, [offlineRole]);
    console.log(`  role: ${crewRole} now includes offline_access`);
  }
}
