import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAppErrors, MAX_APP_ERRORS } from './appErrors.js';

test('keeps valid entries and trims long text', () => {
  const { errors } = parseAppErrors({ errors: [{ where: 'jobs.refresh', message: 'x'.repeat(900), stack: 's', at: '2026-12-15T10:00:00Z', count: 3, platform: 'android' }] });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message.length, 500);
  assert.equal(errors[0].count, 3);
  assert.equal(errors[0].at, '2026-12-15T10:00:00.000Z');
});

test('drops entries without a message and fills defaults', () => {
  const { errors } = parseAppErrors({ errors: [null, 'text', { where: 'a' }, { message: 'boom', count: -2, at: 'not a date' }] });
  assert.deepEqual(errors, [{ where: 'unknown', message: 'boom', stack: '', platform: '', count: 1, at: null, lastAt: null }]);
});

test('refuses a missing list or too many entries', () => {
  assert.ok(parseAppErrors({}).error);
  assert.ok(parseAppErrors({ errors: 'x' }).error);
  assert.ok(parseAppErrors({ errors: Array.from({ length: MAX_APP_ERRORS + 1 }, () => ({ message: 'm' })) }).error);
});
