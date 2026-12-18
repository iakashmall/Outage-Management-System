import test from 'node:test';
import assert from 'node:assert/strict';
import { csvCell } from './csvCell.js';

test('csvCell defuses formulas, keeps numbers, quotes as before', () => {
  assert.equal(csvCell('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`);
  assert.equal(csvCell('+91 98765'), "'+91 98765");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('-cmd'), "'-cmd");
  assert.equal(csvCell('-12.5'), '-12.5');
  assert.equal(csvCell(-3), '-3');
  assert.equal(csvCell('Feeder 11, Dehradun'), '"Feeder 11, Dehradun"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell('plain'), 'plain');
});
