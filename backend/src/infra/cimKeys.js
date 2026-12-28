// API keys of the CIM upload (docs/CIM_UPLOAD_API.md). The secret is shown once, at creation; the database holds it
// encrypted (AES-256-GCM) with CIM_KEY_ENCRYPTION_KEY, because checking an HMAC needs the secret itself, not a hash of it.
//   node src/infra/cimKeys.js create --name "GIS team" [--expires YYYY-MM-DD]
//   node src/infra/cimKeys.js list
//   node src/infra/cimKeys.js revoke <key_id>
//   node src/infra/cimKeys.js newkey-hint        prints a fresh CIM_KEY_ENCRYPTION_KEY value
// Needs DATABASE_URL, and CIM_KEY_ENCRYPTION_KEY for create.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

export const KEY_ID = /^cim_[0-9a-f]{12}$/;
/** A mistake of the person at the command line: the message is all they need. */
export class KeyError extends Error {}
/** The stored secret does not decrypt: CIM_KEY_ENCRYPTION_KEY is not the value the key was created with. */
export class DecryptError extends Error {}

/** CIM_KEY_ENCRYPTION_KEY as 32 bytes (64 hex characters, or base64), or null when it is missing or wrong. */
export function encryptionKey(raw = process.env.CIM_KEY_ENCRYPTION_KEY) {
  const s = (raw || '').trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, 'hex');
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  return buf.length === 32 ? buf : null;
}

// The key_id is authenticated with the secret: a stored secret copied to another key's row does not decrypt.
export function encryptSecret(secret, keyId, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(keyId));
  const ct = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
}

export function decryptSecret(stored, keyId, key) {
  if (!stored.startsWith('v1:')) throw new Error('unknown format of the stored secret');
  const b = Buffer.from(stored.slice(3), 'base64');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(keyId)).setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// The database is imported on use: newkey-hint and the pure functions above work without one.
const database = async () => (await import('./db.js')).db;
const PUBLIC_COLUMNS = 'key_id, name, active, created_by, created_at, expires_at, revoked_by, revoked_at, last_used_at';

/** The last moment of that day in India, or null without a date. */
export function expiryOf(date) {
  if (date === undefined || date === null) return null;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T23:59:59+05:30`) : new Date(NaN);
  // 2027-02-30 must not quietly become 2 March
  if (Number.isNaN(at.getTime()) || new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) !== date) throw new KeyError('--expires must be a date like 2027-12-31');
  if (at <= new Date()) throw new KeyError('--expires is in the past');
  return at;
}

export async function createKey({ name, expires, by }, { cx = null, key = encryptionKey() } = {}) {
  if (!key) throw new KeyError('CIM_KEY_ENCRYPTION_KEY is missing or not 32 bytes (64 hex characters or base64); make one with: node src/infra/cimKeys.js newkey-hint');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) throw new KeyError('--name is required (at most 100 characters)');
  const expiresAt = expiryOf(expires);
  const { repo } = await import('./repo.js');
  const keyId = `cim_${randomBytes(6).toString('hex')}`;
  const secret = randomBytes(32).toString('base64url');
  const row = await (cx || await database()).tx('cim-key', async (t) => {
    const r = await t.one(`INSERT INTO network.cim_api_keys (key_id, name, secret_encrypted, created_by, expires_at)
      VALUES ($1, $2, $3, $4, $5) RETURNING ${PUBLIC_COLUMNS}`, [keyId, name.trim(), encryptSecret(secret, keyId, key), by, expiresAt]);
    await repo.audit(by, 'cim.key.create', keyId, t);
    return r;
  });
  return { ...row, secret };
}

export const listKeys = async (cx = null) => (cx || await database()).any(`SELECT ${PUBLIC_COLUMNS} FROM network.cim_api_keys ORDER BY created_at`);

/** The revoked key, or null when there is no active key with this id. */
export async function revokeKey(keyId, by, cx = null) {
  const { repo } = await import('./repo.js');
  return (cx || await database()).tx('cim-key', async (t) => {
    const r = await t.oneOrNone(`UPDATE network.cim_api_keys SET active = false, revoked_by = $2, revoked_at = now()
      WHERE key_id = $1 AND active RETURNING ${PUBLIC_COLUMNS}`, [keyId, by]);
    if (r) await repo.audit(by, 'cim.key.revoke', keyId, t);
    return r;
  });
}

/**
 * What the signature check needs: { key_id, name, secret, usable, why, stale }, or null when the key does not exist.
 * usable = active and not expired; why = for the server log only; stale = last_used_at is older than a minute.
 */
export async function loadKeyForSignature(keyId, key, cx = null) {
  const r = await (cx || await database()).oneOrNone(`SELECT key_id, name, secret_encrypted, active, (expires_at IS NOT NULL AND expires_at <= now()) AS expired,
      (last_used_at IS NULL OR last_used_at < now() - interval '1 minute') AS stale
    FROM network.cim_api_keys WHERE key_id = $1`, [keyId]);
  if (!r) return null;
  let secret;
  try { secret = decryptSecret(r.secret_encrypted, r.key_id, key); } catch (e) { throw new DecryptError(e.message); }
  return { key_id: r.key_id, name: r.name, secret, usable: r.active && !r.expired, why: r.active ? (r.expired ? 'key expired' : null) : 'key revoked', stale: r.stale };
}

// ---------- command line ----------
async function main(args) {
  const [command] = args;
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  let user = 'unknown';
  try { user = userInfo().username; } catch { /* no passwd entry for this uid in a container */ }
  const by = `cli:${user}`;
  if (command === 'newkey-hint') {
    console.log(`CIM_KEY_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`);
    console.error('Put this line in the server\'s environment file and keep a copy somewhere safe: without it no existing key can be used any more. The value must be the same on every app server.');
    return;
  }
  if (!['create', 'list', 'revoke'].includes(command)) throw new KeyError('usage: node src/infra/cimKeys.js create --name "GIS team" [--expires YYYY-MM-DD] | list | revoke <key_id> | newkey-hint');
  if (!process.env.DATABASE_URL) throw new KeyError('DATABASE_URL is not set. Set it explicitly to the target database; there is no default.');
  if (command === 'create') {
    if (args.includes('--expires') && !opt('--expires')) throw new KeyError('--expires must be a date like 2027-12-31');
    const k = await createKey({ name: opt('--name'), expires: opt('--expires'), by });
    console.log(`Key ID:  ${k.key_id}\nSecret:  ${k.secret}\nName:    ${k.name}\nExpires: ${k.expires_at ? k.expires_at.toISOString() : 'never'}`);
    console.error('The secret is shown only now and cannot be read again. Hand it over on a safe channel, not by e-mail.');
  } else if (command === 'list') {
    const rows = await listKeys();
    const day = (d) => (d ? d.toISOString().slice(0, 16).replace('T', ' ') : '-');
    if (!rows.length) console.log('no keys');
    for (const k of rows) console.log(`${k.key_id}  ${!k.active ? `revoked ${day(k.revoked_at)} by ${k.revoked_by}` : k.expires_at && k.expires_at <= new Date() ? 'expired' : 'active'}  "${k.name}"  created ${day(k.created_at)} by ${k.created_by}  expires ${day(k.expires_at)}  last used ${day(k.last_used_at)}`);
  } else {
    const k = await revokeKey(args[1] || '', by);
    if (!k) throw new KeyError(`no active key ${args[1] || '(give the key id)'}`);
    console.log(`revoked ${k.key_id} "${k.name}"; its next call is refused`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { await main(process.argv.slice(2)); process.exit(0); } catch (e) {
    const missing = e.code === '42P01' || e.code === '3F000';
    console.error(`[cim:keys] ${missing ? 'the CIM upload tables do not exist in this database yet: apply the network migrations and start the backend once' : e.message}`);
    process.exit(e instanceof KeyError || missing ? 2 : 1);
  }
}
