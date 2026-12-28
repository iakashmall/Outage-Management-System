// The signature against fixed vectors that were made with Python, not with the code under test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalQuery, parseQuery, sameSignature, sha256Hex, sign, signedHeaders, stringToSign, EMPTY_SHA256, QueryError } from './cimSignature.js';

const { vectors } = JSON.parse(readFileSync(new URL('../test-support/cimSignatureVectors.json', import.meta.url), 'utf8'));

for (const v of vectors) {
  test(`vector: ${v.name}`, () => {
    assert.equal(sha256Hex(v.body), v.content_sha256);
    assert.equal(canonicalQuery(v.raw_query), v.canonical_query);
    assert.equal(canonicalQuery(v.params), v.canonical_query);
    const text = stringToSign({ method: v.method, path: v.path, query: v.raw_query, timestamp: v.timestamp, nonce: v.nonce, contentSha256: v.content_sha256 });
    assert.equal(text, v.string_to_sign);
    assert.equal(sign(v.secret, text), v.signature);
    const h = signedHeaders({ keyId: 'k', secret: v.secret, method: v.method.toLowerCase(), path: v.path, query: v.raw_query, body: v.body, timestamp: v.timestamp, nonce: v.nonce });
    assert.equal(h['X-Signature'], v.signature);
  });
}

test('the Python script of the GIS team carries the same vectors', () => {
  const script = readFileSync(new URL('../../../tools/cim-upload/cim_upload.py', import.meta.url), 'utf8');
  assert.equal((script.match(/"canonical_query": /g) || []).length, vectors.length);
  for (const v of vectors) for (const s of [v.secret, v.timestamp, v.nonce, v.content_sha256, v.canonical_query, v.signature]) assert.ok(script.includes(`"${s}"`), `${v.name}: ${s}`);
});

test('there are vectors, and the empty body hash is the well-known one', () => {
  assert.ok(vectors.length >= 6);
  assert.equal(EMPTY_SHA256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('canonical query: empty, no value, order of sending does not matter', () => {
  assert.equal(canonicalQuery(''), '');
  assert.equal(canonicalQuery('&&'), '');
  assert.equal(canonicalQuery('b&a='), 'a=&b=');
  assert.equal(canonicalQuery('kind=full&region=x'), canonicalQuery('region=x&kind=full'));
  assert.equal(canonicalQuery('%72egion=x'), 'region=x'); // an encoded name is the same name
});

test('a parameter given twice and broken encoding are refused', () => {
  assert.throws(() => parseQuery('a=1&a=1'), (e) => e instanceof QueryError && /given twice: a/.test(e.message));
  assert.throws(() => parseQuery('a=1&%61=2'), QueryError);
  for (const bad of ['a=%', 'a=%zz', 'a=%ff', '%c3=1']) assert.throws(() => parseQuery(bad), QueryError, bad);
});

test('every part of the call changes the signature', () => {
  const base = { method: 'POST', path: '/api/cim/uploads', query: 'kind=full', timestamp: '1', nonce: 'n'.repeat(16), contentSha256: EMPTY_SHA256 };
  const of = (o) => sign('s', stringToSign({ ...base, ...o }));
  const all = [of({}), of({ method: 'GET' }), of({ path: '/api/cim/uploads/' }), of({ query: 'kind=delta' }), of({ timestamp: '2' }), of({ nonce: 'm'.repeat(16) }), of({ contentSha256: sha256Hex('x') })];
  assert.equal(new Set(all).size, all.length);
});

test('sameSignature never throws on a wrong length', () => {
  assert.equal(sameSignature('abc', 'abc'), true);
  assert.equal(sameSignature('abc', 'abd'), false);
  assert.equal(sameSignature('abc', ''), false);
  assert.equal(sameSignature('abc', undefined), false);
});
