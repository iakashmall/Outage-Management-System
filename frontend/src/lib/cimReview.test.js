import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  approveBlock, comparisonReplaced, countOf, decisionBlock, defaultType, fieldRows, fmtBytes, formatValue, isFinal, mergePages, messageOk, needsConfirm,
  noteText, offsetOfPage, oneSide, pageInfo, pollMs, rawFieldName, seriousWarnings, statusMessageKey, totalChanges, totals, typeForChange, typesPresent,
} from './cimReview.js';
import { en, hi } from './locales/cim.js';

const type = (added = 0, changed = 0, replaced = 0, removed = 0, unchanged = 0) => ({ added, changed, replaced, removed, unchanged });
const summary = { added: 5000, changed: 4, replaced: 1, removed: 2, unchanged: 900, clears_values: 3, by_type: { equipment: type(10, 4, 1, 0, 100), feeder: type(), connectivity_node: type(1990, 0, 0, 2, 400), terminal: type(3000, 0, 0, 0, 400) } };
const pending = { status: 'pending_approval', revision: 2, current: true, blockers: [], summary };

test('approval is possible only for a pending, current, unblocked comparison that was looked at', () => {
  assert.equal(approveBlock(pending, false), null);
  assert.equal(approveBlock(pending, true), 'review');
  assert.equal(approveBlock({ ...pending, blockers: [{ mrid: 'x', message: 'm' }] }, false), 'blocked');
  assert.equal(approveBlock({ ...pending, current: false }, false), 'notCurrent');
  for (const status of ['waiting', 'checking', 'approved', 'applied', 'rejected', 'refused', 'failed', 'no_changes']) assert.equal(approveBlock({ ...pending, status }, false), `status.${status}`);
});
test('a blocked or outdated comparison can still be rejected, a decided one cannot', () => {
  assert.equal(decisionBlock({ ...pending, current: false, blockers: [{}] }, false), null);
  assert.equal(decisionBlock(pending, true), 'review');
  assert.equal(decisionBlock({ ...pending, status: 'rejected' }, false), 'status.rejected');
});
test('every reason for a disabled button has a text', () => {
  for (const k of ['blocked', 'notCurrent', 'review', ...['waiting', 'checking', 'approved', 'applied', 'rejected', 'refused', 'failed', 'no_changes'].map((s) => `status.${s}`)]) assert.ok(en[`cim.why.${k}`] && hi[`cim.why.${k}`], k);
});
test('another comparison counts as replaced only when one was seen before', () => {
  assert.equal(comparisonReplaced(0, 1), false);
  assert.equal(comparisonReplaced(1, 1), false);
  assert.equal(comparisonReplaced(1, 2), true);
});
test('the extra tick is needed when anything is removed, replaced or emptied', () => {
  assert.equal(needsConfirm({ added: 5, changed: 5 }), false);
  for (const k of ['removed', 'replaced', 'clears_values']) assert.equal(needsConfirm({ [k]: 1 }), true, k);
  assert.equal(needsConfirm({}), false);
  assert.equal(needsConfirm(undefined), false);
});
test('totals and counts survive an empty summary', () => {
  assert.deepEqual(totals({}), { added: 0, changed: 0, replaced: 0, removed: 0, unchanged: 0, clears_values: 0 });
  assert.equal(totalChanges(summary), 5007);
  assert.equal(countOf(summary, '', 'added'), 5000);
  assert.equal(countOf(summary, 'terminal', ''), 3000);
  assert.equal(countOf({}, 'terminal', 'added'), 0);
});
test('the table starts with the equipment, else with the first type that has changes', () => {
  assert.equal(defaultType(summary), 'equipment');
  assert.deepEqual(typesPresent(summary), ['equipment', 'connectivity_node', 'terminal']);
  assert.equal(defaultType({ by_type: { terminal: type(1) } }), 'terminal');
  assert.equal(defaultType({}), '');
});
test('a change filter never leads to a type without such changes', () => {
  assert.equal(typeForChange(summary, 'changed', 'equipment'), 'equipment');
  assert.equal(typeForChange(summary, 'removed', 'equipment'), 'connectivity_node');
  assert.equal(typeForChange(summary, 'removed', ''), '');
  assert.equal(typeForChange(summary, '', 'terminal'), 'terminal');
});
test('old and new values are paired per field; a lost value is marked', () => {
  const rows = fieldRows({ old_values: { 'attrs.cim:X': 'a', rated_voltage_v: 11000, normal_open: false, name: 'A', code: null }, new_values: { name: 'B', rated_voltage_v: null, normal_open: false, code: 'C1' } });
  assert.deepEqual(rows.map((r) => [r.field, r.state]), [['name', 'changed'], ['code', 'set'], ['rated_voltage_v', 'cleared'], ['normal_open', 'same'], ['attrs.cim:X', 'cleared']]);
  assert.deepEqual(fieldRows({ old_values: { length_m: 0 }, new_values: { length_m: 5 } })[0].state, 'changed'); // 0 and false are values
  assert.equal(fieldRows({ old_values: { connectivity_node_not_defined_yet: 'CN_1' }, new_values: { connectivity_node_not_defined_yet: null } })[0].state, 'changed'); // connected now, nothing lost
  assert.deepEqual(fieldRows({ old_values: null, new_values: { a: null } }), []);
  assert.deepEqual(oneSide({ location: '1, 2', name: 'N', code: '', phase_code: null }), [{ field: 'name', value: 'N' }, { field: 'location', value: '1, 2' }]);
});
test('values are written for people', () => {
  const w = { yes: 'Yes', no: 'No', open: 'Open', closed: 'Closed', points: (n) => `${n} points`, routeChanged: (n) => `${n} points, new route` };
  assert.equal(formatValue('rated_voltage_v', 11000, w), '11,000 V');
  assert.equal(formatValue('normal_open', true, w), 'Open');
  assert.equal(formatValue('normal_open', false, w), 'Closed');
  assert.equal(formatValue('underground', false, w), 'No');
  assert.equal(formatValue('path', { points: 2, coordinates: [[29.9, 78.1], [29.8, 78.2]] }, w), '2 points: 29.9, 78.1; 29.8, 78.2');
  assert.equal(formatValue('path', { points: 1200, changed: true, coordinates: [] }, w), '1,200 points, new route');
  assert.equal(formatValue('attrs.cim:Y', { resource: 'BV_11' }, w), 'BV_11');
  assert.equal(formatValue('attrs.derived', { a: 1 }, w), '{"a":1}');
  assert.equal(formatValue('name', null, w), '');
  assert.equal(rawFieldName('attrs.cim:Conductor.length'), 'Conductor.length');
  assert.equal(rawFieldName('attrs.end1.cim:PowerTransformerEnd.ratedU'), 'end1.PowerTransformerEnd.ratedU');
  assert.equal(rawFieldName('name'), null);
});
test('pages: 20,000 rows, the last page, a typed page number', () => {
  assert.deepEqual(pageInfo(20000, 0), { page: 1, pages: 200, from: 1, to: 100 });
  assert.deepEqual(pageInfo(19950, 19900), { page: 200, pages: 200, from: 19901, to: 19950 });
  assert.deepEqual(pageInfo(0, 0), { page: 1, pages: 1, from: 0, to: 0 });
  assert.equal(offsetOfPage('3', 20000), 200);
  assert.equal(offsetOfPage('999', 20000), 19900);
  for (const bad of ['', '0', '-1', '1.5', 'x']) assert.equal(offsetOfPage(bad, 20000), null, bad);
});
test('the message to the GIS team has 3 to 1000 characters without the spaces around it', () => {
  assert.equal(messageOk('  ab '), false);
  assert.equal(messageOk('abc'), true);
  assert.equal(messageOk('x'.repeat(1000)), true);
  assert.equal(messageOk('x'.repeat(1001)), false);
  assert.equal(messageOk(null), false);
});
test('standard status messages are translated, everything else is shown as sent', () => {
  assert.deepEqual(statusMessageKey({ status: 'applied', status_message: 'Applied to the live network.' }), { key: 'cim.msg.applied' });
  assert.deepEqual(statusMessageKey({ status: 'pending_approval', status_message: 'Checked, but it cannot be approved yet: 2 item(s) are still in use.' }), { key: 'cim.msg.blocked', vars: { n: '2' } });
  assert.equal(statusMessageKey({ status: 'rejected', status_message: 'Applied to the live network.' }), null);
  assert.equal(statusMessageKey({ status: 'refused', status_message: null }), null);
  for (const k of Object.keys(en).filter((x) => x.startsWith('cim.msg.') && x !== 'cim.msg.blocked')) assert.deepEqual(statusMessageKey({ status: 'waiting', status_message: en[k] }), { key: k }); // the English text is the server's text
});
test('the approve dialog names the warnings about the live network, not the importer\'s routine checks', () => {
  const source = 'busbar BB1 is the supply source of substation S1 and would be removed';
  assert.deepEqual(seriousWarnings([source, 'check: 7 switch(es) have a dead-end node', { mrid: 'X', message: 'check: 2 transformer(s) without a feeder' }, { mrid: 'S2', message: 'S2 would be removed' }]), { shown: [source, 'S2 would be removed'], more: 0 });
  const many = Array.from({ length: 13 }, (_, i) => `warning ${i}`);
  assert.deepEqual(seriousWarnings(['check: a', ...many]), { shown: many.slice(0, 10), more: 3 });
  for (const none of [undefined, null, [], ['check: a']]) assert.deepEqual(seriousWarnings(none), { shown: [], more: 0 });
});
test('warnings cannot be folded away, and the approve dialog shows them above the tick', () => {
  const read = (f) => readFileSync(new URL(`../components/${f}`, import.meta.url), 'utf8');
  const box = /\{warnings\.length > 0 && \([\s\S]*?\n {10}\)\}/.exec(read('CimUploadDetail.jsx'))[0];
  assert.ok(box.includes('cim.warningsTitle') && !box.includes('<details'), box);
  const dialog = read('CimDecision.jsx');
  assert.ok(dialog.indexOf('cim.a.warnings') > 0 && dialog.indexOf('cim.a.warnings') < dialog.indexOf('cim-tick'));
});
test('list pages are joined without doubles; small helpers', () => {
  assert.deepEqual(mergePages([{ uploads: [{ id: 1 }, { id: 2 }] }, { uploads: [{ id: 2 }, { id: 3 }] }, {}]).map((u) => u.id), [1, 2, 3]);
  assert.equal(fmtBytes(14 * 1048576), '14 MB');
  assert.equal(fmtBytes(2048), '2 KB');
  assert.equal(fmtBytes(12), '12 B');
  assert.equal(noteText('a'), 'a');
  assert.equal(noteText({ mrid: 'x', message: 'in use' }), 'in use');
  assert.equal(isFinal('applied'), true);
  assert.equal(isFinal('approved'), false);
  assert.ok(pollMs('approved') < pollMs('pending_approval'));
});
test('English and Hindi have the same keys and placeholders, and every key the screen uses exists', () => {
  assert.deepEqual(Object.keys(hi).sort(), Object.keys(en).sort());
  const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
  for (const k of Object.keys(en)) assert.equal(vars(hi[k]), vars(en[k]), k);
  const src = ['../screens/CimUploads.jsx', '../components/CimUploadDetail.jsx', '../components/CimChanges.jsx', '../components/CimDecision.jsx'].map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
  const used = [...src.matchAll(/'(cim\.[\w.]+)'/g)].map((m) => m[1]);
  assert.ok(used.length > 60);
  for (const k of used) assert.ok(en[k], k);
  // keys built from data: `cim.st.${status}` ...
  const all = (prefix, names) => names.forEach((n) => assert.ok(en[`${prefix}.${n}`], `${prefix}.${n}`));
  all('cim.st', ['waiting', 'checking', 'refused', 'failed', 'no_changes', 'pending_approval', 'approved', 'rejected', 'applied']);
  all('cim.t', ['all', 'equipment', 'feeder', 'substation', 'usage_point', 'connectivity_node', 'terminal']);
  all('cim.t1', ['equipment', 'feeder', 'substation', 'usage_point', 'connectivity_node', 'terminal']);
  all('cim.c', ['added', 'changed', 'replaced', 'removed', 'unchanged', 'clears_values']);
  all('cim.a', ['added', 'changed', 'replaced', 'removed', 'unchanged', 'clears_values', 'lost.removed', 'lost.replaced', 'lost.clears_values']);
  all('cim.k', ['region', 'kind', 'key', 'received', 'checked', 'size', 'substation', 'scope', 'revision', 'decided', 'note', 'applied', 'sha256', 'id']);
  all('cim.none', ['open', 'done', 'all']);
  all('cim.kindHint', ['full', 'delta']);
});

test('the advice for blocked items tells a planned outage, which only has to end, from what must stay', () => {
  assert.match(en['cim.blockersBody'], /planned outage[^.]*wait until it is over[^.]*Check again/i);
  assert.match(hi['cim.blockersBody'], /नियोजित कटौती[^।]*समाप्त[^।]*फिर जाँचें/);
});
