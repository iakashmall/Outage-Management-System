// The rules for an uploaded file (prepareCim with checkXml) and the size of what is sent to Postgres. No database: `cx` is a
// stand-in that answers every read with "nothing loaded yet" and records the statements.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModel, prepareCim, writeModel, CimImportError, ImportRefused } from './importCimNetwork.js';
import { compareCim } from './cimCompare.js';

function emptyNetwork({ isNew = () => true } = {}) {
  const batches = [];
  const cx = {
    batches, largest: 0, // bytes of the largest JSON text sent
    any: async (sql, params) => {
      for (const p of params || []) if (typeof p === 'string') cx.largest = Math.max(cx.largest, Buffer.byteLength(p));
      if (!/RETURNING \(xmax = 0\)/.test(sql)) return [];
      const rows = JSON.parse(params[0]);
      batches.push({ table: /INSERT INTO network\.(\w+)/.exec(sql)[1], rows });
      return rows.map((r) => ({ ins: isNew(r.mrid) }));
    },
    one: async () => ({ ok: true, ce: true, runs: true, region: true, scope: true, designations: true, n: 0, nodes: 0, equipment: 0, id: 1 }),
    oneOrNone: async () => null, none: async () => null, result: async () => ({ rowCount: 0 }), tx: async (fn) => fn(cx),
  };
  return cx;
}
const ref = (k, v) => `<cim:${k} rdf:resource="#${v}"/>`;
const el = (cls, id, body = '') => `<cim:${cls} rdf:ID="${id}">${body}</cim:${cls}>`;
const rdf = (body) => `<rdf:RDF xmlns:cim="c" xmlns:rdf="r">${el('Diagram', 'CoordinateSystem_EPSG_32644')}${body}</rdf:RDF>`;
const term = (id, eq, node) => el('Terminal', id, ref('Terminal.ConductingEquipment', eq) + ref('Terminal.ConnectivityNode', node));
const prepare = (xml, opts) => prepareCim(Buffer.from(xml), { region: 'haridwar', mode: 'merge', checkXml: true, cx: emptyNetwork(), ...opts });
const refused = (type, ...patterns) => (e) => { assert.ok(e instanceof type, `${e.name}: ${e.message}`); for (const p of patterns) assert.match(e.message, p); return true; };
const S = el('Substation', 'S');

test('warnings of an upload: at most 100, each at most 300 characters, and how many more', async () => {
  const feeders = Array.from({ length: 250 }, (_, i) => el('Feeder', `F${i}`, ref('EquipmentContainer.BelongsToEquipmentContainer', `${i}-${'\u{1F600}'.repeat(500)}`))).join('');
  const { model } = await prepare(rdf(S + feeders));
  assert.equal(model.warnings.length, 101);
  assert.equal(model.warnings[100], 'check: 150 more warnings');
  assert.ok(model.warnings.every((w) => w.length <= 300 && w.isWellFormed()));
  assert.match(model.warnings[0], /^check: feeder F0 has no substation .*\.\.\.$/);
  const cli = await prepare(rdf(S + feeders), { checkXml: false });
  assert.equal(cli.model.warnings.length, 250);
  assert.ok(cli.model.warnings[0].length > 1000);
});

test('the importer\'s own remarks all start with "check:" in an upload, so the approve dialog can leave them out', async () => {
  const xml = rdf(S + el('Disconnector', 'D') + el('PowerTransformer', 'T'));
  const { model } = await prepare(xml);
  assert.ok(model.warnings.includes('check: 1 Disconnector row(s) imported without a classification'), model.warnings.join(' | '));
  assert.ok(model.warnings.includes('check: transformer T has no end-1 ratedU; classified by its ratedVoltage'));
  assert.ok(model.warnings.every((w) => /^check: (?!check:)/.test(w)));
  assert.ok((await prepare(xml, { checkXml: false })).model.warnings.includes('1 Disconnector row(s) imported without a classification'));
});

test('an rdf:ID outside the rule is refused before any other message, and shown cut', async () => {
  const long = 'x'.repeat(129);
  // the same long ID twice, on a feeder too: the message about duplicates would repeat it in full
  const e = await prepare(rdf(S + el('Fuse', long) + el('Fuse', long) + el('Feeder', long, ref('EquipmentContainer.BelongsToEquipmentContainer', 'S')))).catch((x) => x);
  refused(ImportRefused, /^3 rdf:ID\(s\) cannot be used/, /nothing was written$/)(e);
  assert.ok(e.message.includes(`"${'x'.repeat(60)}"`) && !e.message.includes('x'.repeat(61)));
  for (const id of ['a b', 'a#b', 'a&#10;', 'a>b', '\u0905']) await assert.rejects(prepare(rdf(S + el('Fuse', id))), refused(ImportRefused, /rdf:ID/), id);
  // the longest allowed ID, also on a feeder that gets its substation in front (128 + 1 + 1)
  const { model } = await prepare(rdf(S + el('Fuse', 'A.b|c:d-_9') + el('Feeder', 'f'.repeat(128), ref('EquipmentContainer.BelongsToEquipmentContainer', 'S'))));
  assert.equal(model.feeders[0].mrid, `S:${'f'.repeat(128)}`);
  assert.equal((await prepare(rdf(S + el('Fuse', long)), { checkXml: false })).model.equipment.length, 1);
});

test('names, codes and classes too long for an index are refused at the check', async () => {
  const name = (k, n) => `<cim:IdentifiedObject.${k}>${'n'.repeat(n)}</cim:IdentifiedObject.${k}>`;
  await assert.rejects(prepare(rdf(el('Substation', 'S', name('name', 201)))), refused(ImportRefused, /name of Substation S is longer than 200/));
  await assert.rejects(prepare(rdf(S + el('Feeder', 'F', name('localName', 201)))), refused(ImportRefused, /localName of Feeder F/));
  await assert.rejects(prepare(rdf(S + el('A'.repeat(300), 'X'))), refused(ImportRefused, /element name/));
  await prepare(rdf(el('Substation', 'S', name('name', 200)) + el('Fuse', 'X', name('name', 5000))));
});

test('equipment without an rdf:ID is refused, not left out', async () => {
  const about = '<cim:Breaker rdf:about="#B"><cim:Switch.normalOpen>true</cim:Switch.normalOpen></cim:Breaker>';
  await assert.rejects(prepare(rdf(S + about + about + '<cim:Fuse/>')), refused(ImportRefused, /^2 Breaker, 1 Fuse element\(s\) have no rdf:ID; rdf:about is not supported/));
  assert.equal((await prepare(rdf(S + about), { checkXml: false })).model.equipment.length, 0);
  // what is no equipment is still only reported
  const { model } = await prepare(rdf(`${S}<cim:VoltageLevel/>`));
  assert.deepEqual(model.warnings, ['check: element(s) without an rdf:ID are ignored: 1 cim:VoltageLevel']);
});

test('the standard header of a CIM file is ignored, a difference model is not', async () => {
  const header = (id) => `<md:FullModel ${id}><md:Model.created>2026-12-15</md:Model.created><md:Model.profile>a</md:Model.profile><md:Model.profile>b</md:Model.profile></md:FullModel>`;
  const { model } = await prepare(rdf(header('rdf:about="urn:uuid:1"') + S + el('Fuse', 'X')));
  assert.deepEqual(model.equipment.map((e) => e.mrid), ['X']);
  assert.ok(model.warnings.includes('check: element(s) without an rdf:ID are ignored: 1 md:FullModel'));
  // with an rdf:ID it is no piece of equipment either
  for (const checkXml of [true, false]) assert.deepEqual((await prepare(rdf(header('rdf:ID="M"') + S + el('Fuse', 'X')), { checkXml })).model.equipment.map((e) => e.mrid), ['X']);
  // its changes are inside it: ignored, the file would look equal to the live network
  for (const id of ['rdf:about="urn:uuid:2"', 'rdf:ID="D"']) await assert.rejects(prepare(rdf(`${S}<dm:DifferenceModel ${id}><dm:forwardDifferences/></dm:DifferenceModel>`)), refused(ImportRefused, /^a DifferenceModel is not supported/));
});

test('what the XML parser refuses is a fault of the file', async () => {
  const nested = rdf(S + '<cim:a>'.repeat(300) + '</cim:a>'.repeat(300));
  await assert.rejects(prepare(nested), refused(CimImportError, /^the file cannot be read as CIM XML: .*nested/, /nothing was written$/));
  await assert.rejects(prepare(rdf(`${S}<__proto__>1</__proto__>`)), refused(CimImportError, /cannot be read as CIM XML/));
  await assert.rejects(prepare(`<x><rdf:RDF></rdf:RDF></x>`), refused(CimImportError, /cannot be read as CIM XML/));
  await assert.rejects(prepare(nested, { checkXml: false }), (e) => !(e instanceof CimImportError));
});

test('a file of more than 150,000 elements is refused', async () => {
  const fuses = (n) => rdf(S + '<cim:VoltageLevel/>'.repeat(n));
  await assert.rejects(prepare(fuses(149999)), refused(ImportRefused, /the file has 150001 elements, more than the 150000/));
  await prepare(fuses(149998));
  await prepare(fuses(149999), { checkXml: false });
});

test('a delta is not judged by what is only outside the file', async () => {
  // a breaker between two live nodes, a source on a live node, and a terminal of live equipment
  const point = el('DiagramObject', 'S.LO', ref('DiagramObject.IdentifiedObject', 'S')) + el('DiagramObjectPoint', 'S.0', ref('DiagramObjectPoint.DiagramObject', 'S.LO')
    + '<cim:DiagramObjectPoint.xPosition>217700</cim:DiagramObjectPoint.xPosition><cim:DiagramObjectPoint.yPosition>3354280</cim:DiagramObjectPoint.yPosition>');
  const xml = rdf(S + point + el('Breaker', 'B') + term('B.1', 'B', 'N1') + term('B.2', 'B', 'N2') + el('EnergySource', 'E') + term('E.1', 'E', 'N3') + term('L.1', 'LIVE', 'N4'));
  const only = /dead-end|not connected|not imported equipment/;
  const warned = async (opts) => (await prepare(xml, opts)).model.warnings.filter((w) => only.test(w)).length;
  assert.equal(await warned({}), 0);
  assert.equal(await warned({ mode: 'replace' }), 3);
  assert.equal(await warned({ checkXml: false }), 3); // the command line reports what it always did
  assert.equal((await prepare(xml)).model.counts.guards.switchesWithDeadEndNode.total, 1); // still counted
});

test('many items on one node, or on one mRID, take linear time', () => {
  const r = (v) => ({ resource: v });
  const e = (tag, id, attrs = {}) => ({ tag: `cim:${tag}`, id, attrs });
  const t = (i, eq, n) => e('Terminal', `t${i}`, { 'cim:Terminal.ConductingEquipment': r(eq), 'cim:Terminal.ConnectivityNode': r(n) });
  const N = 30000; // took more than 30 s before
  for (const pair of [(i) => [e('Fuse', `q${i}`), t(i, `q${i}`, 'n')], (i) => [e('Fuse', 'q'), t(i, 'q', `n${i}`)]]) {
    const t0 = Date.now();
    const m = buildModel([e('Diagram', 'CoordinateSystem_EPSG_32644'), e('Substation', 'S'), ...Array.from({ length: N }, (_, i) => pair(i)).flat()], { qualifyFeeders: true, allowNoPoints: true });
    assert.equal(m.equipment.length, N);
    assert.ok(Date.now() - t0 < 8000, `${Date.now() - t0} ms`);
  }
});

test('the substation derived from both sides, and what each side reaches', () => {
  const xml = (f2) => [
    { tag: 'cim:Diagram', id: 'CoordinateSystem_EPSG_32644', attrs: {} }, ...['S', 'S2'].map((id) => ({ tag: 'cim:Substation', id, attrs: {} })),
    ...[['F1', 'S'], ['F2', f2]].map(([id, s]) => ({ tag: 'cim:Feeder', id, attrs: { 'cim:EquipmentContainer.BelongsToEquipmentContainer': { resource: s } } })),
    ...[['A', 'F1'], ['B', 'F2'], ['T']].map(([id, f]) => ({ tag: 'cim:Breaker', id, attrs: f ? { 'cim:Equipment.Feeder': { resource: f } } : {} })),
    ...[['A', 'N1'], ['T', 'N1'], ['T', 'N2'], ['B', 'N2']].map(([q, n]) => ({ tag: 'cim:Terminal', id: `${q}.${n}`, attrs: { 'cim:Terminal.ConductingEquipment': { resource: q }, 'cim:Terminal.ConnectivityNode': { resource: n } } })),
  ];
  const t = (f2) => buildModel(xml(f2), { allowNoPoints: true }).equipment.find((e) => e.mrid === 'T');
  assert.equal(t('S').substation, 'S');
  assert.deepEqual(t('S').attrs.derived.substation, { mrid: 'S', method: 'connectivity', feedersOnSides: [['F1'], ['F2']] });
  assert.equal(t('S2').substation, null);
});

test('rows go to Postgres in batches of 5,000, every row once, and the counts are of all batches', async () => {
  const N = 12001;
  const { model, part } = await prepare(rdf(S + Array.from({ length: N }, (_, i) => el('Fuse', `Q${i}`)).join('')));
  const cx = emptyNetwork({ isNew: (id) => id === 'S' || Number(id.slice(1)) % 3 === 0 });
  const r = await writeModel(model, { fileName: 'f', sha256: 'x', region: 'haridwar', mode: 'merge', scope: part.scope, cx });
  const sent = cx.batches.filter((b) => b.table === 'conducting_equipment');
  assert.deepEqual(sent.map((b) => b.rows.length), [5000, 5000, 2001]);
  assert.deepEqual(sent.flatMap((b) => b.rows.map((x) => x.mrid)), model.equipment.map((e) => e.mrid));
  assert.equal(r.inserted.conducting_equipment, 4001);
  assert.equal(r.existing.conducting_equipment, 8000);
  assert.deepEqual([r.inserted.substations, r.inserted.feeders, r.existing.feeders], [1, 0, 0]);
});

// one impedance with a long text, copied into every line that names it
const sharedText = (lines, chars) => rdf(S + el('PerLengthSequenceImpedance', 'P', `<cim:PerLengthSequenceImpedance.r>${'\u0905'.repeat(chars)}</cim:PerLengthSequenceImpedance.r>`)
  + Array.from({ length: lines }, (_, i) => el('ACLineSegment', `L${i}`, ref('ACLineSegment.PerLengthImpedance', 'P'))).join(''));

test('no statement carries more than about 8 MB, in the comparison and when writing', async () => {
  const { model, part } = await prepare(sharedText(2000, 5000)); // 30 MB in 2,000 rows
  const MB8 = 8 * 1024 * 1024;
  const reading = emptyNetwork();
  await compareCim(reading, { model, part, region: 'haridwar', kind: 'delta' });
  assert.ok(reading.largest > 1e6 && reading.largest < MB8 + 1e5, `comparison: ${reading.largest}`);
  const cx = emptyNetwork();
  await writeModel(model, { fileName: 'f', sha256: 'x', region: 'haridwar', mode: 'merge', scope: part.scope, cx });
  assert.ok(cx.largest > 1e6 && cx.largest < MB8 + 1e5, `writing: ${cx.largest}`);
  assert.deepEqual(cx.batches.filter((b) => b.table === 'conducting_equipment').flatMap((b) => b.rows.map((x) => x.mrid)), model.equipment.map((e) => e.mrid));
});

test('a small file whose items unfold to far more than it holds is refused', async () => {
  const text = sharedText(5000, 7000); // 21 KB of text in each of 5,000 lines
  assert.ok(text.length < 1e6);
  await assert.rejects(prepare(text), refused(ImportRefused, /^the items of this file take more than 64 MB together/, /nothing was written$/));
  await prepare(text, { checkXml: false });
  // 5,000 fuses on a node where 200 feeders with long IDs meet: each keeps the whole list
  const id = (i) => `${'g'.repeat(100)}${i}`;
  const fan = rdf(S + Array.from({ length: 200 }, (_, i) => el('Feeder', id(i), ref('EquipmentContainer.BelongsToEquipmentContainer', 'S')) + el('Fuse', `O${i}`, ref('Equipment.Feeder', id(i))) + term(`O${i}.1`, `O${i}`, 'N')).join('')
    + Array.from({ length: 5000 }, (_, i) => el('Fuse', `M${i}`) + term(`M${i}.1`, `M${i}`, 'N')).join(''));
  await assert.rejects(prepare(fan), refused(ImportRefused, /take more than 64 MB together/));
});
