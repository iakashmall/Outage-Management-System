// Feeder register: the client's own feeder list (circle, division, sub-division, substation, feeder, feeder
// code, type U/R/M, number of consumers), one row per feeder, in the client's order. The daily reports
// (domain/dailyReports.js) have one row per register feeder and weight SAIFI/SAIDI by its consumers.
//
// Imported from the client's day-report sheet (DAY_SUPPLY_HRS_SCADA.xlsx has every column; the SAIFI/SAIDI
// sheet has all but the feeder code). Columns are found by their HEADINGS (rows 6-7), not by position, so both
// layouts import. An import replaces the whole register in one transaction.
//
//   DATABASE_URL=<db> npm run import:feeder-register -- <file.xlsx>
// ExcelJS is loaded on first use (an import), not at startup: the API imports this module for registerRepo.
const loadExcel = async () => (await import('exceljs')).default;
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { db } from './db.js';

const HEADINGS = {
  circle: /^circle\s*name$/i,
  division: /^division\s*name$/i,
  subdivision: /^sub-?\s*division\s*name$/i,
  substation: /^substation\s*name$/i,
  volt_level: /^volt\s*level$/i,
  feeder_name: /^name\s*of\s*feeder$/i,
  feeder_code: /^feeder\s*code$/i,
  feeder_type: /^feeder\s*type/i,
  consumers: /^total\s*number\s*of\s*consumers$/i,
};
const REQUIRED = ['substation', 'feeder_name', 'consumers'];

const text = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return text(v.result);
    if (v.text) return String(v.text);
  }
  return String(v);
};

// Rows of the register from a workbook file (first worksheet). Throws with a clear message when the sheet
// does not look like the client's report.
export async function readRegisterXlsx(file) {
  const ExcelJS = await loadExcel();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  if (!ws) throw new Error('the workbook has no worksheet');
  // Find the heading row ("Name Of Feeder") and map each wanted column by its heading (row above for merged ones).
  let headRow = 0;
  ws.eachRow((row, n) => { if (!headRow && row.values.some((v) => HEADINGS.feeder_name.test(text(v).trim()))) headRow = n; });
  if (!headRow) throw new Error('no "Name Of Feeder" heading found: is this the day SAIFI/SAIDI or supply-hours report?');
  const col = {};
  for (const r of [headRow, headRow - 1]) {
    if (r < 1) continue;
    ws.getRow(r).eachCell((cell, c) => {
      const h = text(cell.value).trim();
      for (const [k, re] of Object.entries(HEADINGS)) if (!col[k] && re.test(h)) col[k] = c;
    });
  }
  const missing = REQUIRED.filter((k) => !col[k]);
  if (missing.length) throw new Error(`headings not found: ${missing.join(', ')}`);
  const rows = [];
  for (let r = headRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const sr = Number(text(row.getCell(1).value).trim());
    const feeder = text(row.getCell(col.feeder_name).value);
    if (!Number.isInteger(sr) || sr < 1 || !feeder.trim()) continue;   // totals and summary rows have no Sr.No.
    const get = (k) => (col[k] ? text(row.getCell(col[k]).value).trim() : '');
    const consumers = Number(get('consumers'));
    rows.push({
      sort_order: rows.length + 1,
      circle: get('circle') || null, division: get('division') || null, subdivision: get('subdivision') || null,
      substation: get('substation'), volt_level: get('volt_level') || null,
      feeder_name: feeder,                         // kept as written (the reports print it as the client does)
      feeder_code: get('feeder_code') || null, feeder_type: get('feeder_type') || null,
      consumers: Number.isFinite(consumers) && consumers >= 0 ? Math.round(consumers) : 0,
    });
  }
  if (!rows.length) throw new Error('no feeder rows found under the headings');
  return { rows, columns: Object.keys(col) };
}

export async function migrateFeederRegister(cx = db) {
  await cx.none(`
    CREATE TABLE IF NOT EXISTS feeder_register (
      id           SERIAL PRIMARY KEY,
      sort_order   INTEGER NOT NULL,
      circle       TEXT,
      division     TEXT,
      subdivision  TEXT,
      substation   TEXT NOT NULL,
      volt_level   TEXT,
      feeder_name  TEXT NOT NULL,
      feeder_code  TEXT,
      feeder_type  TEXT,
      consumers    INTEGER NOT NULL DEFAULT 0,
      aliases      TEXT[] NOT NULL DEFAULT '{}',   -- extra names an incident's feeder may carry (manual mapping)
      source_file  TEXT,
      imported_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_feeder_register_order ON feeder_register (sort_order);
  `);
}

export const registerRepo = {
  all: () => db.any('SELECT * FROM feeder_register ORDER BY sort_order'),
  info: () => db.one(`SELECT count(*)::int AS feeders, COALESCE(sum(consumers), 0)::bigint AS consumers,
      max(imported_at) AS imported_at, max(source_file) AS source_file FROM feeder_register`),
  // Replaces the register in one transaction; aliases typed by hand survive a re-import of the same feeder.
  replace: (rows, sourceFile) => db.tx('feeder-register-import', async (t) => {
    const keep = new Map((await t.any('SELECT substation, feeder_name, aliases FROM feeder_register'))
      .map((r) => [`${r.substation.trim().toUpperCase()}|${r.feeder_name.trim().toUpperCase()}`, r.aliases]));
    await t.none('DELETE FROM feeder_register');
    for (const r of rows) {
      const aliases = keep.get(`${r.substation.trim().toUpperCase()}|${r.feeder_name.trim().toUpperCase()}`) || [];
      await t.none(`INSERT INTO feeder_register (sort_order, circle, division, subdivision, substation, volt_level, feeder_name,
          feeder_code, feeder_type, consumers, aliases, source_file)
        VALUES ($/sort_order/, $/circle/, $/division/, $/subdivision/, $/substation/, $/volt_level/, $/feeder_name/,
          $/feeder_code/, $/feeder_type/, $/consumers/, $/aliases/, $/source_file/)`, { ...r, aliases, source_file: sourceFile });
    }
    return t.one('SELECT count(*)::int AS feeders, COALESCE(sum(consumers),0)::bigint AS consumers FROM feeder_register');
  }),
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file || !process.env.DATABASE_URL) {
    console.error('usage: DATABASE_URL=<db> npm run import:feeder-register -- <file.xlsx>');
    process.exit(2);
  }
  try {
    await migrateFeederRegister();
    const { rows, columns } = await readRegisterXlsx(file);
    const out = await registerRepo.replace(rows, path.basename(file));
    console.log(`[feeder-register] ${out.feeders} feeders, ${out.consumers} consumers imported from ${path.basename(file)} (columns: ${columns.join(', ')})`);
    if (!columns.includes('feeder_code')) console.log('[feeder-register] note: this sheet has no Feeder Code column; the supply-hours report will show it empty');
    await db.$pool.end();
  } catch (e) {
    console.error('[feeder-register] import refused:', e.message);
    await db.$pool.end().catch(() => {});
    process.exit(1);
  }
}
