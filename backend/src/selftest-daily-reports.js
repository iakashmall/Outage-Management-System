// Daily reports self-test (client formats): register import from an .xlsx in the client's layout, the two
// reports through the real routes (JSON and .xlsx), and the downloaded workbook read back cell by cell.
// Run: DATABASE_URL=<scratch db> node src/selftest-daily-reports.js   (reseeds the database)
import express from 'express';
import ExcelJS from 'exceljs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { migrate, db } from './infra/db.js';
import { seed } from './infra/seed.js';
import { api } from './routes/api.js';
import { initBus } from './domain/bus.js';
import { readRegisterXlsx, registerRepo } from './infra/feederRegister.js';

if (!process.env.DATABASE_URL) {
  console.error('selftest-daily-reports: set DATABASE_URL to a scratch database (this test reseeds it)');
  process.exit(2);
}
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'selftest-only-key';
await migrate();
await seed({ force: true });
await initBus();

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
const near = (a, b, eps = 0.01) => Math.abs(Number(a) - Number(b)) < eps;
const val = (cell) => (cell.value && typeof cell.value === 'object' && 'result' in cell.value ? cell.value.result : cell.value);

// 1. A small register sheet in the client's supply-hours layout (headings rows 6-7, data from row 8, a totals row)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oms-daily-'));
const regFile = path.join(tmp, 'register.xlsx');
{
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('DAY_SUPPLY_HRS_SCADA');
  ws.getCell('A2').value = 'SUPPLY_HRS Report';
  ws.getCell('P6').value = 'Total Number of Consumers';
  ['Sr.No.', 'CircleName', 'Division Name', 'Sub-division Name', 'Substation Name', 'Volt Level', 'Name Of Feeder', 'Feeder Code', 'Feeder Type (U/R/M)']
    .forEach((h, i) => { ws.getCell(7, i + 1).value = h; });
  const rows = [
    [1, 'DEHRADUN URBAN', 'DEHRADUN NORTH', 'ANARWALA', '33/11KV DRT Substation', '11Kv', '11KV DRT ALPHA ', '900000000001', 'U', 2558],
    [2, 'DEHRADUN URBAN', 'DEHRADUN NORTH', 'ANARWALA', '33/11KV DRT Substation', '11Kv', '11KV DRT BETA ', '900000000002', 'U', 689],
    [3, 'DEHRADUN RURAL', 'RAIPUR', 'ARAGHAR-1', '33/11KV DRT EAST Substation', '11Kv', '11KV DRT GAMMA ', null, 'R', 1000],
  ];
  rows.forEach((r, i) => { r.slice(0, 9).forEach((v, c) => { ws.getCell(8 + i, c + 1).value = v; }); ws.getCell(8 + i, 16).value = r[9]; });
  ws.getCell('O12').value = 'Total Consumer'; ws.getCell('P12').value = { formula: 'SUBTOTAL(109,P8:P10)', result: 4247 };
  await wb.xlsx.writeFile(regFile);
}

const app = express(); app.use(express.json());
app.use((req, res, next) => { req.user = { username: 'op.reports', roles: ['oms_operator'] }; next(); });
app.use('/api', api);
const server = app.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) }; };
  const json = async (p) => { const r = await get(p); return { ...r, body: JSON.parse(r.buf.toString('utf8') || 'null') }; };
  try {
    console.log('-- register');
    await db.none('DELETE FROM feeder_register');
    let r = await json('/reports/daily/saifi-saidi?date=2026-01-09');
    check('no register yet -> 409 NO_REGISTER', r.status === 409 && r.body.code === 'NO_REGISTER', String(r.status));
    const { rows, columns } = await readRegisterXlsx(regFile);
    check('import reads the 3 feeder rows and skips the totals row', rows.length === 3, String(rows.length));
    check('columns found by heading, incl. feeder code and consumers', ['feeder_code', 'consumers', 'circle'].every((c) => columns.includes(c)));
    check('feeder name kept as written', rows[0].feeder_name === '11KV DRT ALPHA ');
    const out = await registerRepo.replace(rows, 'register.xlsx');
    check('register replaced: 3 feeders, 4,247 consumers', out.feeders === 3 && Number(out.consumers) === 4247);
    await db.none(`UPDATE feeder_register SET aliases = '{DRT-G}' WHERE feeder_name LIKE '%GAMMA%'`);
    await registerRepo.replace(rows, 'register.xlsx');
    check('a hand-typed alias survives a re-import', (await db.one(`SELECT aliases FROM feeder_register WHERE feeder_name LIKE '%GAMMA%'`)).aliases[0] === 'DRT-G');
    r = await json('/reports/daily');
    check('GET /reports/daily lists both reports and the register', r.body.kinds.length === 2 && r.body.register.feeders === 3);

    console.log('-- outages on 9 Jan 2026 (IST)');
    const at = (t, d = '2026-01-09') => new Date(`${d}T${t}:00+05:30`).toISOString();
    const add = (id, feeder, substation, from, mins, type = 'Power Outage', fromDay) => db.none(
      `INSERT INTO incidents (id,type,severity,status,zone,feeder,customers,cause,opened_at,resolved_at,sla_due_at,source,substation,open_trip_tags,momentary)
       VALUES ($1,$2,'high','resolved','DRT',$3,1,'daily report selftest',$4,$5,$5,'SCADA',$6,'[]'::jsonb,false)`,
      [id, type, feeder, at(from, fromDay), new Date(Date.parse(at(from, fromDay)) + mins * 60000).toISOString(), substation]);
    await add('DRT-1', '11KV DRT ALPHA FEEDER', 'DRT Substation', '10:00', 7.0166668891906738, 'Scheduled');
    await add('DRT-2', '900000000002', null, '01:00', 60);                              // by feeder code
    await add('DRT-3', 'DRT-G', null, '23:00', 150, 'Power Outage', '2026-01-08');       // alias; 23:00 -> 01:30, past midnight
    await add('DRT-4', 'NOT IN REGISTER', 'Nowhere', '12:00', 5);
    await db.none(`INSERT INTO incidents (id,type,severity,status,zone,feeder,customers,cause,opened_at,resolved_at,sla_due_at,source,substation,open_trip_tags,momentary)
       VALUES ('DRT-5','Power Outage','high','cancelled','DRT','11KV DRT BETA',1,'false alarm',$1,$2,$2,'SCADA','DRT Substation','[]'::jsonb,false)`, [at('15:00'), at('16:00')]);

    r = await json('/reports/daily/saifi-saidi?date=2026-01-09');
    const [a, b, g] = r.body.rows;
    check('one row per register feeder, in order', r.body.rows.length === 3 && a.srNo === 1 && g.feeder === '11KV DRT GAMMA ');
    check('planned outage on ALPHA (matched by name + substation)', a.planned.count === 1 && a.planned.saidiText === '0h:7.02m' && a.unplanned.count === 0);
    check('unplanned on BETA (matched by feeder code); cancelled one left out', b.unplanned.count === 1 && near(b.unplanned.saidi, 60));
    check('GAMMA via alias: 90 min after midnight, not counted (started the day before)', g.unplanned.count === 0 && near(g.unplanned.saidi, 90));
    check('weighted columns: freq*consumers and duration*consumers', a.weighted.plannedFreq === 2558 && near(a.weighted.plannedDur, 17948.63, 0.05));
    check('unmatched outage listed, not dropped', r.body.unmatched.length === 1 && r.body.unmatched[0].id === 'DRT-4');
    const s = r.body.summary.min;
    check('summary SAIFI total = ROUND((2558+689)/4247, 2)', s.total.saifi === Math.round(((2558 + 689) / 4247) * 100) / 100, JSON.stringify(s.total));
    r = await json('/reports/daily/saifi-saidi?date=2026-01-08');
    check('previous day: GAMMA counted once with its 60 min before midnight', r.body.rows[2].unplanned.count === 1 && near(r.body.rows[2].unplanned.saidi, 60));
    r = await json('/reports/daily/saifi-saidi?date=09-01-2026');
    check('bad date -> 400', r.status === 400);
    r = await json('/reports/daily/nope?date=2026-01-09');
    check('unknown report -> 404', r.status === 404);

    console.log('-- excel: SAIFI/SAIDI');
    let x = await get('/reports/daily/saifi-saidi?date=2026-01-09&format=xlsx');
    check('xlsx: 200, spreadsheet type, client-style file name',
      x.status === 200 && /spreadsheetml/.test(x.headers.get('content-type')) && /09-01-2026_DAY_SAIFI_SAIDI_OMS\.xlsx/.test(x.headers.get('content-disposition')));
    let wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.buf); let ws = wb.worksheets[0];
    check('title rows: A2 title, A3 "Through Scada System", A4 = Excel day 46031',
      ws.getCell('A2').value === 'SAIFI SAIDI Report' && ws.getCell('A3').value === 'Through Scada System'
      // a date-formatted day number: ExcelJS reads it back as a Date
      && (ws.getCell('A4').value === 46031 || (ws.getCell('A4').value instanceof Date && ws.getCell('A4').value.toISOString().startsWith('2026-01-09'))));
    const merges = ws.model.merges || [];
    check('merged group headings as the client: I6:K6, L6:N6, O6:O7, P6:R6, AC6:AD6',
      ['I6:K6', 'L6:N6', 'O6:O7', 'P6:R6', 'AC6:AD6'].every((m) => merges.includes(m)), merges.slice(0, 12).join(' '));
    check('headings row 7 (G "Name Of Feeder", H "Feeder Type (U/R/M)", AD "Duration * consumer Count")',
      ws.getCell('G7').value === 'Name Of Feeder' && ws.getCell('H7').value === 'Feeder Type (U/R/M)' && ws.getCell('AD7').value === 'Duration * consumer Count');
    check('row 8 = ALPHA: I=1, K=J8*60 (420), O=2558, R text 0h:7.02m, Y=P8*O8 (2558)',
      val(ws.getCell('I8')) === 1 && ws.getCell('K8').value.formula === 'J8*60' && val(ws.getCell('K8')) === 420 && val(ws.getCell('O8')) === 2558
      && val(ws.getCell('R8')) === '0h:7.02m' && ws.getCell('Y8').value.formula === 'P8*O8' && val(ws.getCell('Y8')) === 2558);
    check('R8 keeps the client formula INT(Q8/60)&"h:"&ROUND(MOD(Q8,60),2)&"m"', ws.getCell('R8').value.formula === 'INT(Q8/60)&"h:"&ROUND(MOD(Q8,60),2)&"m"');
    check('totals row 12: "Total Consumer", O12 = SUBTOTAL(109,O8:O10) = 4247',
      ws.getCell('N12').value === 'Total Consumer' && ws.getCell('O12').value.formula === 'SUBTOTAL(109,O8:O10)' && val(ws.getCell('O12')) === 4247);
    check('summary: A16 "Min", B16 = ROUND(Y12/O12,2); A17 "Hrs.", C17 = ROUND(C16/60,2)',
      ws.getCell('A16').value === 'Min' && ws.getCell('B16').value.formula === 'ROUND(Y12/O12,2)' && ws.getCell('A17').value === 'Hrs.' && ws.getCell('C17').value.formula === 'ROUND(C16/60,2)');
    check('summary results equal the JSON summary', val(ws.getCell('F16')) === s.total.saifi && val(ws.getCell('H16')) === s.total.saidi);
    console.log('-- excel: the client look');
    const argb = (ref) => ws.getCell(ref).fill?.fgColor?.argb;
    check('the UPCL logo is placed top-left', ws.getImages().length === 1 && ws.getImages()[0].range.tl.nativeRow === 0 && ws.getImages()[0].range.tl.nativeCol === 0);
    check('titles: Calibri 12 bold underlined; date format yyyy/mm/dd',
      ws.getCell('A2').font.bold && ws.getCell('A2').font.underline && ws.getCell('A2').font.size === 12 && ws.getCell('A2').font.name === 'Calibri' && ws.getCell('A4').numFmt === 'yyyy/mm/dd');
    check('fills: group headings grey DBDBDB, saifi/saidi headings green A9D08E, helper column yellow',
      argb('P6') === 'FFDBDBDB' && argb('V6') === 'FFDBDBDB' && argb('P7') === 'FFA9D08E' && argb('R7') === 'FFA9D08E' && argb('J8') === 'FFFFFF00' && !ws.getCell('I6').fill?.fgColor);
    check('hidden columns as the client: J M Q T W and Y..AD', ['J', 'M', 'Q', 'T', 'W', 'Y', 'AD'].every((x) => ws.getColumn(x).hidden) && !ws.getColumn('K').hidden && !ws.getColumn('R').hidden);
    check('widths and heights as the client: E 34.71, G 29.86; row 7 = 45, data rows 15.75',
      Math.abs(ws.getColumn('E').width - 34.7109375) < 1e-6 && Math.abs(ws.getColumn('G').width - 29.85546875) < 1e-6 && ws.getRow(7).height === 45 && ws.getRow(8).height === 15.75);
    check('data cells: Calibri 11, centred, thin borders; feeder name left',
      ws.getCell('I8').font.size === 11 && ws.getCell('I8').alignment.horizontal === 'center' && ws.getCell('I8').border.left.style === 'thin' && ws.getCell('G8').alignment.horizontal === 'left');
    check('summary block Calibri 12, headings bold', ws.getCell('B14').font.size === 12 && ws.getCell('B14').font.bold && ws.getCell('B16').font.size === 12 && !ws.getCell('B16').font.bold);

    console.log('-- excel: supply hours');
    x = await get('/reports/daily/supply-hours?date=2026-01-09&format=xlsx');
    wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.buf); ws = wb.worksheets[0];
    check('supply layout: H "Feeder Code", I "Feeder Type", P consumers, AH "Supply Hrs hh;mm"',
      ws.getCell('H7').value === 'Feeder Code' && ws.getCell('I7').value === 'Feeder Type (U/R/M)' && ws.getCell('AH7').value === 'Supply Hrs hh;mm' && val(ws.getCell('P8')) === 2558);
    check('row 9 = BETA: code 900000000002 (a number, format 0, as the client), AG = AF9-X9, AH 23h:0m', ws.getCell('H9').value === 900000000002 && ws.getCell('H9').numFmt === '0' && ws.getCell('AG9').value.formula === 'AF9-X9' && val(ws.getCell('AH9')) === '23h:0m');
    check('supply totals: AF11 = SUM(AF8:AF10) = 4320; AG12 = AG11/3; "Avg Supply Hrs"; P13 = 4247',
      val(ws.getCell('AF11')) === 4320 && ws.getCell('AG12').value.formula === 'AG11/3' && ws.getCell('Y13').value === 'Avg Supply Hrs' && val(ws.getCell('P13')) === 4247);
    check('supply look: "Supply Hrs hh;mm" yellow bold; hidden K N R U X Z..AG; logo; row ${13} 31.5 high',
      ws.getCell('AH7').fill?.fgColor?.argb === 'FFFFFF00' && ws.getCell('AH7').font.bold && ['K', 'N', 'R', 'U', 'X', 'Z', 'AG'].every((x) => ws.getColumn(x).hidden)
      && !ws.getColumn('AH').hidden && ws.getImages().length === 1 && ws.getRow(13).height === 31.5);
    check('merges shifted by the code column: J6:L6, M6:O6, P6:P7, AD6:AE6',
      ['J6:L6', 'M6:O6', 'P6:P7', 'AD6:AE6'].every((m) => (ws.model.merges || []).includes(m)));
  } catch (err) {
    fails++; console.log('  [FAIL] threw:', err.stack || err.message);
  } finally {
    console.log(`\n${passes} passed, ${fails} failed`);
    fs.rmSync(tmp, { recursive: true, force: true });
    server.close(); await db.$pool.end(); process.exit(fails ? 1 : 0);
  }
});
