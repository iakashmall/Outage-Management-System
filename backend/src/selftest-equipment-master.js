// Equipment master (db/migrations/master_equipment.sql, infra/importScadaMaster.js). Needs a scratch database:
//   DATABASE_URL=<db> node src/selftest-equipment-master.js
// It drops and recreates the schema "master", so it refuses a database whose master already holds other data.
import { readFileSync } from 'node:fs';
import { parseTag, readTagCsv, buildMaster, importScadaMaster, MasterImportError } from './infra/importScadaMaster.js';

if (!process.env.DATABASE_URL) { console.error('selftest-equipment-master: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(process.env.DATABASE_URL) && process.env.CI !== 'true') { console.error('selftest-equipment-master: the database name must contain "scratch"'); process.exit(2); }
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'selftest-only-key';
const { db, migrate } = await import('./infra/db.js');
const { initBus } = await import('./domain/bus.js');
const { ingestComplaint } = await import('./realtime/complaintIntake.js');
const { distTx } = await import('./infra/geo.js');
const { refreshNetworkIdentity } = await import('./infra/networkIdentity.js');
await migrate();
await initBus();
await refreshNetworkIdentity();
let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
const refused = async (name, re, fn) => { try { await fn(); check(name, false, 'was accepted'); } catch (e) { check(name, re.test(e.message), e.message.split('\n')[0]); } };

if ((await db.one("SELECT to_regclass('master.asset_name') IS NOT NULL AS ok")).ok
  && (await db.one("SELECT count(*)::int AS n FROM master.asset_name WHERE external_key !~ '^(ST|ST_|UPCL-ST)'")).n) {
  console.error('selftest-equipment-master: this database already has equipment master data; use a scratch one'); process.exit(2);
}
const sql = readFileSync(new URL('../../db/migrations/master_equipment.sql', import.meta.url), 'utf8');
await db.none('DROP SCHEMA IF EXISTS master CASCADE');
await db.none(sql);
await db.none(sql);
check('the migration can run twice', true);

const T = (p, m = 'IR') => `Tag.UT/ST/${p}.ANA.${m}`;
const tags = [T('ST_01/RTU', 'SS_VCC'), T('ST_01/L33KV/LN1'), T('ST_01/L33KV/T1.HIGH'), T('ST_01/L33KV/T1.OLTC', 'TAP'), T('ST_01/L11KV/BC1'), T('ST_01/L11KV/C1'),
  T('ST_01/L11KV/TBD1/F_ST9.VCB1'), T('ST_01/L11KV/TBD1/FD'), T('ST_01/L11KV/TBD1/FD', 'P'), T('ST_01/L11KV/TBD10/FD'), T('ST_01/L11KV/GU/FD'), T('ST_01/L11KV/RES/FPI_001'), T('ST_02/L11KV/GU/FD'),
  'Tag.SysServerTags/ServerTags.SystemMonitor.CPUUsage'];
const rows = (a) => a.map((tag) => ({ tag, table: 'ST01' }));
const find = async (k, s = 'SCADA') => (await db.one('SELECT master.find_asset($1, $2) AS id', [s, k])).id;
const count = async (t) => (await db.one(`SELECT count(*)::int AS n FROM master.${t}`)).n;

check('CSV headings and quotes', readTagCsv('\ufeff"ID","TagName","NotSync","TableName"\r\n"1","a","1","B"\r\n')[0].tag === 'a');
check('a tag that does not fit the pattern is not guessed', parseTag(T('ST_01/L11KV/NEW.THING')) === null && buildMaster(rows([...tags, T('ST_01/L11KV/NEW.THING')])).unknown.length === 1);
await refused('a breaker whose feeder is missing stops the import', /is not in the file/, async () => buildMaster(rows([T('ST_01/L11KV/XX/F_ST1.VCB1')])));
check('dry run saves nothing', (await importScadaMaster(db, rows(tags), { dryRun: true })).newItems === 14 && await count('asset') === 0);
const a = await importScadaMaster(db, rows(tags));
check('first import', a.newItems === 14 && a.newTags === 13 && a.systemTagsSkipped === 1, JSON.stringify(a));
const h = await count('asset_history');
const b = await importScadaMaster(db, rows(tags));
check('same file again: nothing new, no history rows', b.newItems === 0 && b.newTags === 0 && await count('asset_history') === h);
const c = await importScadaMaster(db, rows(tags.filter((t) => !t.includes('ST_02'))));
check('a partial file reports what is missing and removes nothing', c.missingItems.join() === 'ST_02,ST_02/L11KV/GU/FD' && await count('asset') === 14);

const gu = await find('ST_01/L11KV/GU/FD'), gu2 = await find('ST_02/L11KV/GU/FD'), tbd = await find('ST_01/L11KV/TBD1/FD'), ss = await find('ST_01');
check('the same feeder code in two substations is two items', gu && gu2 && gu !== gu2);
check('tree of a substation', (await db.any('SELECT * FROM master.tree($1)', [ss])).length === 11);
check('a breaker hangs under its feeder', (await db.one('SELECT parent_id FROM master.asset WHERE id = $1', [await find('ST_01/L11KV/TBD1/F_ST9.VCB1')])).parent_id === tbd);
await db.none("INSERT INTO master.asset_name (asset_id, source, external_key, label, confirmed_by) VALUES ($1, 'OMS', 'UPCL-ST-A', 'GUJURUWALA', 'tester')", [gu]);
check('OMS and SCADA names give the same item', await find('UPCL-ST-A', 'OMS') === gu);

await refused('one name cannot point to two items', /duplicate key/, () => db.none("INSERT INTO master.asset_name (asset_id, source, external_key, confirmed_by) VALUES ($1, 'OMS', 'UPCL-ST-A', 'x')", [gu2]));
await refused('a feeder under a feeder', /cannot be placed under a feeder/, () => db.none('UPDATE master.asset SET parent_id = $1 WHERE id = $2', [gu2, gu]));
await refused('a feeder under nothing', /cannot be placed under nothing/, () => db.none('UPDATE master.asset SET parent_id = NULL WHERE id = $1', [gu]));
await refused('changing the type', /type of an asset cannot change/, () => db.none("UPDATE master.asset SET type = 'rtu' WHERE id = $1", [gu]));
await refused('deleting an item in use', /foreign key/, () => db.none('DELETE FROM master.asset WHERE id = $1', [ss]));
await refused('retiring without a date', /check constraint/, () => db.none("UPDATE master.asset SET status = 'retired' WHERE id = $1", [gu]));

await db.none("UPDATE master.asset SET name = 'Gujrawala', updated_by = 'tester' WHERE id = $1", [gu]);
const log = await db.one("SELECT changed_by, old_row->>'name' AS o, new_row->>'name' AS n FROM master.asset_history WHERE action = 'UPDATE' AND row_id = $1 AND table_name = 'asset'", [gu]);
check('a change is recorded with who, old and new', log.changed_by === 'tester' && log.o === null && log.n === 'Gujrawala');

check('a renamed TBD bay moves the feeder and its breaker', (await db.one("SELECT master.rename_scada_bay('ST_01/L11KV/TBD1', 'ST_01/L11KV/RK', 'tester') AS n")).n === 2);
const renamed = tags.map((t) => t.replace('/TBD1/', '/RK/'));
const d = await importScadaMaster(db, rows(renamed));
check('importing the renamed list creates nothing, and TBD10 is not affected', d.newItems === 0 && d.newTags === 0 && d.missingItems.length === 0 && !!(await find('ST_01/L11KV/TBD10/FD')));
const rk = await db.one('SELECT id, status FROM master.asset WHERE id = $1', [await find('ST_01/L11KV/RK/FD')]);
check('it keeps its id and is no longer a placeholder', rk.id === tbd && rk.status === 'active');
check('an official name survives an import', (await db.one('SELECT name FROM master.asset WHERE id = $1', [gu])).name === 'Gujrawala');
const v = await db.one('SELECT * FROM master.asset_list WHERE asset_id = $1', [gu]);
check('asset_list shows parents and every name', v.region === 'ST' && v.substation === 'ST_01' && v.feeder === 'Gujrawala' && v.oms_key === 'UPCL-ST-A' && v.scada_key === 'ST_01/L11KV/GU/FD' && await count('asset_list') === 14);


console.log('base entity');
const TABLES = ['asset_type', 'asset', 'asset_name', 'scada_point', 'asset_history', 'consumer', 'ivr_call'];
for (const n of TABLES) {
  const cols = (await db.any("SELECT column_name FROM information_schema.columns WHERE table_schema = 'master' AND table_name = $1 ORDER BY ordinal_position LIMIT 4", [n])).map((r) => r.column_name).join();
  const pk = (await db.one("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = ('master.' || $1)::regclass AND contype = 'p'", [n])).d;
  check(`${n} starts with the base columns and has its own key`, cols === 'id,create_date,update_date,record_status' && pk === 'PRIMARY KEY (id)', cols);
}
await refused('base_entity holds no rows', /not allowed/, () => db.none('INSERT INTO master.base_entity DEFAULT VALUES'));
await refused('record_status accepts only 0 and 1', /check constraint/, () => db.none('UPDATE master.asset SET record_status = 2 WHERE id = $1', [gu]));
const row = (id) => db.one('SELECT create_date::text AS c, update_date::text AS u FROM master.asset WHERE id = $1', [id]);
const r0 = await row(gu2);
await db.none("UPDATE master.asset SET name = 'X', create_date = '2000-01-01', updated_by = 'tester' WHERE id = $1", [gu2]);
const r1 = await row(gu2);
check('a change moves update_date, and create_date cannot be changed', r1.u > r0.u && r1.c === r0.c);
const n0 = await db.one("SELECT update_date::text AS u, last_seen_at::text AS l FROM master.asset_name WHERE external_key = 'ST_01/L11KV/GU/FD'");
await importScadaMaster(db, rows(renamed));
const n1 = await db.one("SELECT update_date::text AS u, last_seen_at::text AS l FROM master.asset_name WHERE external_key = 'ST_01/L11KV/GU/FD'");
check('an import that finds nothing new moves last_seen_at but not update_date', n1.u === n0.u && n1.l > n0.l);
await refused('history cannot be edited', /not allowed/, () => db.none("UPDATE master.asset_history SET changed_by = 'x'"));
await refused('an item with equipment under it cannot be removed', /still has equipment/, () => db.none('UPDATE master.asset SET record_status = 0 WHERE id = $1', [ss]));
await db.none("UPDATE master.asset SET record_status = 0, updated_by = 'tester' WHERE id = $1", [gu2]);
const rm = await importScadaMaster(db, rows([...renamed, T('ST_02/L11KV/GU/F_ST8.VCB1')]));
check('record_status 0 hides an item, and an import does not bring it back', await find('ST_02/L11KV/GU/FD') === null && rm.newItems === 0 && rm.removedItemsSkipped.length === 2, JSON.stringify(rm.removedItemsSkipped));
await db.none("UPDATE master.asset SET record_status = 1, updated_by = 'tester' WHERE id = $1", [gu2]);
check('record_status 1 brings it back with the same id', await find('ST_02/L11KV/GU/FD') === gu2);

console.log('TCS / IVR');
// a real transformer of one OMS feeder: complaintIntake still locates by position, so it stands in for the feeder here
const dt = distTx.find((d) => d.feeder === 'UPCL-LP-A');
await db.none("UPDATE master.asset_name SET external_key = $1 WHERE source = 'OMS' AND external_key = 'UPCL-ST-A'", [dt.feeder]);
const K = process.env.ENCRYPTION_KEY;
const consumer = async (no, asset, phone, pr = null) => (await db.one('SELECT master.save_consumer($1, $2, $3, $4, $5, $6, $7) AS id', [no, asset, 'Test ' + no, 'Test address', phone, pr, K])).id;
const c1 = await consumer('ST-1001', gu, '9000000001'), c2 = await consumer('ST-1002', gu, '9000000002', 'Medical');
await consumer('ST-1003', gu, '9000000003'); await consumer('ST-1004', gu2, '9000000003');
check('loading a consumer again updates it', await consumer('ST-1001', gu, '9000000001') === c1);
await refused('a consumer must be on a feeder', /must be on a feeder/, () => consumer('ST-1009', ss, '9000000009'));
await refused('a feeder with consumers cannot be removed', /still has equipment or consumers/, () => db.none('UPDATE master.asset SET record_status = 0 WHERE id = $1', [gu]));
const call = (ref, no, phone, cat = 'No Supply') => db.one('SELECT * FROM master.receive_ivr_call($1, now(), $2, $3, $4, $5)', [ref, no, phone, cat, K]);
const i1 = await call('ST-IVR-1', 'ST-1001', '9111111111'), i2 = await call('ST-IVR-2', null, '+91 90000 00002');
check('found by consumer number', i1.match_status === 'matched' && i1.matched_by === 'consumer_no' && i1.asset_id === gu);
check('found by phone, +91 and spaces ignored', i2.match_status === 'matched' && i2.matched_by === 'phone' && i2.consumer_id === c2 && i2.asset_id === gu);
const i3 = await call('ST-IVR-3', null, '9000000003'), i4 = await call('ST-IVR-4', '999', '9222222222');
check('a phone shared by two consumers is not guessed', i3.match_status === 'ambiguous' && i3.asset_id === null);
check('an unknown caller is kept for an operator', i4.match_status === 'unmatched' && i4.asset_id === null && i4.process_status === 'received');
check('a number too short to be a phone matches nobody', (await call('ST-IVR-5', null, '12')).match_status === 'unmatched');
const same = await Promise.all(Array.from({ length: 10 }, () => call('ST-IVR-6', 'ST-1003', null)));
check('the same call sent 10 times at once is stored once', new Set(same.map((r) => r.id)).size === 1);
await refused('an unknown fault category is refused', /check constraint/, () => call('ST-IVR-7', 'ST-1001', null, 'Nonsense'));
const raw = await db.one('SELECT phone, phone_hash FROM master.ivr_call WHERE id = $1', [i2.id]);
check('phone numbers are not readable in the table', !raw.phone.toString('latin1').includes('90000') && !raw.phone_hash.includes('9000000002')
  && (await db.one('SELECT pgp_sym_decrypt(phone, $2) AS p FROM master.ivr_call WHERE id = $1', [i2.id, K])).p === '+91 90000 00002');

// the operator resolves the unmatched call, then every matched call goes through the real OMS complaint intake
await db.none("UPDATE master.ivr_call SET asset_id = $2, match_status = 'matched', matched_by = 'operator' WHERE id = $1", [i4.id, gu]);
const external = 'IVR:' + Date.now() + ':';
const waiting = await db.any("SELECT v.*, u.name FROM master.ivr_call v LEFT JOIN master.consumer u ON u.id = v.consumer_id WHERE process_status = 'received' AND match_status = 'matched' ORDER BY v.id");
const incidents = new Set(), actions = [];
for (const v of waiting) {
  const out = await ingestComplaint({ externalId: external + v.call_ref, customer: v.name || 'IVR caller', category: v.category, lat: dt.lat, lon: dt.lon }, { username: 'ivr' });
  await db.none("UPDATE master.ivr_call SET complaint_qid = $2, process_status = 'done' WHERE id = $1", [v.id, out.complaint.qid]);
  incidents.add(out.incidentId); actions.push(out.action);
  if (v === waiting[0]) check('OMS placed the complaint on the same feeder as the master table', await find(out.complaint.feeder, 'OMS') === v.asset_id, out.complaint.feeder);
}
check('four calls about one feeder: one incident, four complaints', waiting.length === 4 && incidents.size === 1 && actions.slice(1).every((a) => a === 'merged'), `${waiting.length} calls, ${incidents.size} incident, ${actions.join()}`);
await db.none("INSERT INTO master.asset_name (asset_id, source, external_key, confirmed_by) VALUES ($1, 'SCADA', 'ST_01/L11KV/GU_SECOND/FD', 'tester')", [gu]);
const list = await db.any('SELECT * FROM master.ivr_call_list WHERE asset_id = $1', [gu]);
check('ivr_call_list joins call, consumer, feeder, complaint and incident, one row per call even with two SCADA names', list.length === 4 && list.every((r) => r.feeder === 'Gujrawala' && incidents.has(r.incident_id) && r.incident_status) && !('phone' in list[0]));
check('the two calls nobody could place are still waiting', (await db.one("SELECT count(*)::int AS n FROM master.ivr_call WHERE process_status = 'received'")).n === 2);
await refused('done needs a complaint number', /check constraint/, () => db.none("UPDATE master.ivr_call SET process_status = 'done' WHERE id = $1", [i3.id]));
const ids = [...incidents];
await db.none('DELETE FROM complaints WHERE incident_id = ANY($1)', [ids]);
await db.none('DELETE FROM incidents WHERE id = ANY($1)', [ids]);

await db.none('DROP SCHEMA master CASCADE');
console.log(`\nequipment master: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
