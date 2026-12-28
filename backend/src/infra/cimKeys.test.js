// Encryption of the API secrets and the command-line input rules. No database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret, encryptionKey, expiryOf, KeyError } from './cimKeys.js';

const KEY = randomBytes(32);
test('CIM_KEY_ENCRYPTION_KEY: 64 hex, base64 or base64url of 32 bytes; anything else is null', () => {
  for (const good of [KEY.toString('hex'), KEY.toString('hex').toUpperCase(), KEY.toString('base64'), KEY.toString('base64url'), ` ${KEY.toString('hex')}\n`]) assert.deepEqual(encryptionKey(good), KEY);
  for (const bad of ['', 'abc', KEY.toString('hex').slice(1), 'z'.repeat(64), randomBytes(31).toString('base64'), randomBytes(33).toString('base64'), randomBytes(16).toString('hex')]) assert.equal(encryptionKey(bad), null, bad);
});

test('a secret decrypts only with the same key and for the same key id, and never stores twice the same', () => {
  const a = encryptSecret('s3cret', 'cim_000000000001', KEY);
  assert.match(a, /^v1:/); assert.ok(!a.includes('s3cret'));
  assert.notEqual(a, encryptSecret('s3cret', 'cim_000000000001', KEY));
  assert.equal(decryptSecret(a, 'cim_000000000001', KEY), 's3cret');
  assert.throws(() => decryptSecret(a, 'cim_000000000002', KEY));
  assert.throws(() => decryptSecret(a, 'cim_000000000001', randomBytes(32)));
  const b = Buffer.from(a.slice(3), 'base64'); b[b.length - 1] ^= 1;
  assert.throws(() => decryptSecret(`v1:${b.toString('base64')}`, 'cim_000000000001', KEY));
  assert.throws(() => decryptSecret('plain', 'cim_000000000001', KEY));
});

test('--expires: the end of that day in India; no impossible or past date', () => {
  assert.equal(expiryOf(undefined), null);
  assert.equal(expiryOf('2099-12-31').toISOString(), '2099-12-31T18:29:59.000Z');
  for (const bad of ['2099-02-30', '2099-13-01', '31-12-2099', 'soon', '2020-01-01', '']) assert.throws(() => expiryOf(bad), KeyError, bad);
});
