// The startup migration (cimUploadSchema.js) and db/migrations/network_cim_uploads.sql must hold the same statements.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CIM_UPLOADS_SQL, migrateCimUploads } from './cimUploadSchema.js';

const statements = (text) => text.split(/\r?\n/).filter((l) => !l.startsWith('--')).join('\n').trim();
test('cimUploadSchema.js matches db/migrations/network_cim_uploads.sql', () => {
  const file = readFileSync(new URL('../../../db/migrations/network_cim_uploads.sql', import.meta.url), 'utf8');
  assert.equal(statements(CIM_UPLOADS_SQL), statements(file));
});

test('nothing is created before the network schema is there', async () => {
  const run = async (ok) => { const ran = []; await migrateCimUploads({ one: async () => ({ ok }), none: async (sql) => { ran.push(sql); } }); return ran; };
  assert.deepEqual(await run(false), []);
  assert.deepEqual(await run(true), [CIM_UPLOADS_SQL]);
});
