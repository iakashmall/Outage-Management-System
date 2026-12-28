// Login protection for a running Keycloak, realm oms-upcl (audit item 4). Idempotent: safe to re-run.
// The realm JSON is only read on a fresh import, so servers already set up need this script; a fresh server gets
// the same settings from deploy/ubuntu/patch-realm.py. Settings live in infra/login-protection.json:
//   1. Brute-force protection: after 10 wrong passwords (within 12 h) the login is locked for 1 min, growing up to
//      15 min per further failure; it unlocks by itself (no permanent lockout). Typing too fast (two tries within
//      1 s) also locks for 1 min. An admin can unlock a user in the admin console (Users > user > Unlock).
//   2. Password policy: at least 10 characters, not the username, not the e-mail. Checked when a password is set
//      or changed (also by an admin); existing passwords keep working.
//   3. No password grant ("Direct access grants") on oms-web, oms-mobile and this realm's admin-cli: tokens only
//      come from the Keycloak login page, so the brute-force check and the login page cannot be bypassed.
//      The web app (keycloak-js) and the crew app (Authorization Code + PKCE) do not use password grants.
//
// Usage on a server (Keycloak admin console port 18081, as in deploy/ubuntu/DEPLOY.md):
//   docker run --rm --network host -v "$PWD:/repo" -w /repo/backend \
//     -e KEYCLOAK_URL=http://127.0.0.1:18081 -e KEYCLOAK_ADMIN_PASSWORD="$OMS_KC_ADMIN_PASSWORD" \
//     node:20-alpine node scripts/setup-login-protection.mjs
//   Add --dry-run to only print what would change. Add --undo to switch all four back off (Keycloak defaults).
//
// Env: KEYCLOAK_URL (default http://localhost:18080), KEYCLOAK_ADMIN (default admin), KEYCLOAK_ADMIN_PASSWORD.
import { readFileSync } from 'node:fs';

const KC = (process.env.KEYCLOAK_URL || 'http://localhost:18080').replace(/\/$/, '');
const REALM = 'oms-upcl';
const ADMIN_USER = process.env.KEYCLOAK_ADMIN || 'admin';
const ADMIN_PASSWORD = process.env.KEYCLOAK_ADMIN_PASSWORD;
const DRY = process.argv.includes('--dry-run');
const UNDO = process.argv.includes('--undo');
const SETTINGS = JSON.parse(readFileSync(new URL('../../infra/login-protection.json', import.meta.url), 'utf8'));

let token = null;
async function adminLogin() {
  if (!ADMIN_PASSWORD) throw new Error('Set KEYCLOAK_ADMIN_PASSWORD (the Keycloak admin password, OMS_KC_ADMIN_PASSWORD on servers).');
  const response = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: ADMIN_USER, password: ADMIN_PASSWORD }),
  }).catch((err) => { throw new Error(`Cannot reach Keycloak at ${KC} (${err.cause?.code || err.message}).`); });
  if (!response.ok) throw new Error(`Keycloak admin login failed (${response.status}): check KEYCLOAK_ADMIN / KEYCLOAK_ADMIN_PASSWORD.`);
  token = (await response.json()).access_token;
}
async function kc(method, path, body) {
  const response = await fetch(`${KC}/admin/realms/${REALM}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 404 && method === 'GET') return null;
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${await response.text()}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

// Keycloak defaults, for --undo.
const REALM_DEFAULTS = { bruteForceProtected: false, passwordPolicy: '' };
const show = (v) => (v === undefined || v === null || v === '' ? '(none)' : JSON.stringify(v));

async function realmSettings() {
  const realm = await kc('GET', '');
  if (!realm) throw new Error(`Realm ${REALM} not found in ${KC}.`);
  const want = UNDO ? REALM_DEFAULTS : SETTINGS.realm;
  const diff = Object.entries(want).filter(([k, v]) => (realm[k] ?? '') !== v);
  if (!diff.length) return console.log('  realm: login protection already as wanted');
  for (const [k, v] of diff) console.log(`  realm: ${k} ${show(realm[k])} -> ${show(v)}`);
  if (!DRY) await kc('PUT', '', { realm: REALM, ...Object.fromEntries(diff) });
}

async function directGrants() {
  for (const clientId of SETTINGS.noDirectGrantClients) {
    const [client] = (await kc('GET', `/clients?clientId=${encodeURIComponent(clientId)}`)) || [];
    if (!client) { console.log(`  client ${clientId}: not in this realm, skipped`); continue; }
    const want = UNDO;
    if (client.directAccessGrantsEnabled === want) { console.log(`  client ${clientId}: direct access grants already ${want ? 'on' : 'off'}`); continue; }
    console.log(`  client ${clientId}: direct access grants ${client.directAccessGrantsEnabled ? 'on' : 'off'} -> ${want ? 'on' : 'off'}`);
    if (!DRY) await kc('PUT', `/clients/${client.id}`, { ...client, directAccessGrantsEnabled: want });
  }
}

// 4. Authenticator code for every control-room role (infra/login-protection.json, controlRoomMfa): a marker role
//    inside each of those roles, and the browser flow's OTP condition checks the marker instead of oms_operator alone.
//    Users holding such a role set up an authenticator app (QR code) at their next login. --undo puts the condition
//    back on oms_operator and takes the marker out of the roles.
async function controlRoomMfa() {
  const m = SETTINGS.controlRoomMfa;
  const conditionRole = UNDO ? m.previousConditionRole : m.role;
  let marker = await kc('GET', `/roles/${encodeURIComponent(m.role)}`);
  if (!marker && !UNDO) {
    console.log(`  role ${m.role}: created`);
    if (!DRY) {
      await kc('POST', '/roles', { name: m.role, description: 'Login must give an authenticator code (control-room roles)' });
      marker = await kc('GET', `/roles/${encodeURIComponent(m.role)}`);
    }
  }
  for (const name of m.roles) {
    const role = await kc('GET', `/roles/${encodeURIComponent(name)}`);
    if (!role) { console.log(`  role ${name}: not in this realm, skipped`); continue; }
    const comps = (await kc('GET', `/roles/${encodeURIComponent(name)}/composites/realm`)) || [];
    const has = comps.some((c) => c.name === m.role);
    if (has === !UNDO) { console.log(`  role ${name}: ${UNDO ? 'no marker already' : 'already needs the authenticator code'}`); continue; }
    console.log(`  role ${name}: ${UNDO ? 'marker removed' : 'now needs the authenticator code'}`);
    if (!DRY && marker) await kc(UNDO ? 'DELETE' : 'POST', `/roles/${encodeURIComponent(name)}/composites`, [marker]);
  }
  const realm = await kc('GET', '');
  const execs = (await kc('GET', `/authentication/flows/${encodeURIComponent(realm.browserFlow)}/executions`)) || [];
  const conds = execs.filter((e) => e.providerId === 'conditional-user-role' && e.authenticationConfig);
  if (!conds.length) throw new Error(`no role condition in the browser flow "${realm.browserFlow}": control-room MFA not set (nothing changed for it)`);
  if (!execs.some((e) => e.providerId === 'auth-otp-form')) throw new Error(`browser flow "${realm.browserFlow}" has no OTP form`);
  for (const e of conds) {
    const cfg = await kc('GET', `/authentication/config/${e.authenticationConfig}`);
    const now = cfg.config?.condUserRole;
    if (now === conditionRole) { console.log(`  OTP condition: already the role ${conditionRole}`); continue; }
    if (![m.role, m.previousConditionRole].includes(now)) { console.log(`  OTP condition: role ${now} is not one this script manages, left alone`); continue; }
    console.log(`  OTP condition: role ${now} -> ${conditionRole}`);
    if (!DRY) await kc('PUT', `/authentication/config/${e.authenticationConfig}`, { ...cfg, config: { ...cfg.config, condUserRole: conditionRole } });
  }
}

try {
  await adminLogin();
  console.log(`Keycloak ${KC}, realm ${REALM}${DRY ? ' (dry run: nothing is changed)' : ''}${UNDO ? ' (undo)' : ''}`);
  await realmSettings();
  await directGrants();
  await controlRoomMfa();
  console.log(DRY ? 'Dry run done.' : 'Done.');
} catch (e) {
  console.error(`setup-login-protection: ${e.message}`);
  process.exit(1);
}
