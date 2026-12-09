// The startup migration (ncaPartsSchema.js) and db/migrations/network_nca_parts.sql must hold the same statements.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NCA_PARTS_SQL } from './ncaPartsSchema.js';

const statements = (text) => text.split(/\r?\n/).filter((l) => !l.startsWith('--')).join('\n').trim();
test('ncaPartsSchema.js matches db/migrations/network_nca_parts.sql', () => {
  const file = readFileSync(new URL('../../../db/migrations/network_nca_parts.sql', import.meta.url), 'utf8');
  assert.equal(statements(NCA_PARTS_SQL), statements(file));
});
