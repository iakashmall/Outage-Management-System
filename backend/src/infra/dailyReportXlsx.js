// Writes a daily report (domain/dailyReports.js) as an .xlsx that looks like the client's own sheet: the UPCL
// logo, the title rows, the merged group headings, the client's fills (grey group headings, green saifi/saidi
// headings, yellow helper columns, yellow supply-hours heading), fonts, borders, column widths, hidden columns,
// row heights and formulas (with cached results, so viewers that do not recalculate still show the numbers).
// Reference sheets: DAY SAIFI SAIDI_SCADA.xlsx (A1:AD169) and DAY_SUPPLY_HRS_SCADA.xlsx (A1:AH165). The
// supply-hours layout is the SAIFI/SAIDI one with "Feeder Code" after the feeder name, plus the supply-hours
// columns at the end.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { excelSerial, hhmm } from '../domain/dailyReports.js';

// ExcelJS is loaded on first use, not at startup: it is large, and only a download needs it (the worker never does).
const loadExcel = async () => (await import('exceljs')).default;
// The logo the client's sheets carry (taken from their file, identical bytes).
let logo = null;
const logoPng = () => (logo ??= readFileSync(fileURLToPath(new URL('../assets/upcl-report-logo.png', import.meta.url))));

const L = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const hhmmF = (ref) => `INT(${ref}/60)&"h:"&ROUND(MOD(${ref},60),2)&"m"`;

// The client's look (theme colours resolved from their theme1.xml: accent3 A5A5A5 at +60% = DBDBDB,
// accent6 70AD47 at +40% = A9D08E).
const GREY = 'FFDBDBDB', GREEN = 'FFA9D08E', YELLOW = 'FFFFFF00';
// Row-7 heading colours per group, as in the client's sheets: Planned light green, UnPlanned blue, Total green.
const BLUE = 'FF00B0F0', TOTAL_GREEN = 'FF92D050';
const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb }, bgColor: { indexed: 64 } });
const thin = { style: 'thin' };
const box = { top: thin, left: thin, bottom: thin, right: thin };
const font = (size, extra = {}) => ({ name: 'Calibri', family: 2, scheme: 'minor', size, ...extra });
const centre = { horizontal: 'center', vertical: 'middle' };

// Column widths and hidden columns, exactly as in the client's two sheets.
const LAYOUT = {
  'saifi-saidi': {
    widths: [5.7109375, 17.85546875, 19.5703125, 22.42578125, 34.7109375, 8.85546875, 29.85546875, 13.140625, 13.140625, 32, 13.140625,
      13.140625, 32, 15.7109375, 13.140625, 13.140625, 28.42578125, 13.140625, 13.140625, 28.42578125, 13.140625, 13.140625, 28,
      13.140625, 9.7109375, 10.140625, 9.7109375, 10.140625, 9.7109375, 10.140625],
    hidden: ['J', 'M', 'Q', 'T', 'W', 'Y', 'Z', 'AA', 'AB', 'AC', 'AD'],
    titleTo: 'U', logoTo: { col: 1, row: 6 },
  },
  'supply-hours': {
    widths: [5.7109375, 18, 19.5703125, 22.5703125, 34.85546875, 8.85546875, 30, 13.140625, 10.7109375, 12.5703125, 4, 8.42578125,
      12.5703125, 4, 15.85546875, 23.42578125, 4, 12, 11, 4.85546875, 12, 10.5703125, 4.42578125, 12, 11, 9, 12, 9, 12, 9,
      13.7109375, 7, 12, 12],
    hidden: ['K', 'N', 'R', 'U', 'X', 'Z', 'AA', 'AB', 'AC', 'AD', 'AE', 'AF', 'AG'],
    titleTo: 'V', logoTo: { col: 1, row: 5 },
  },
};

export async function dailyReportXlsx(report) {
  const supply = report.kind === 'supply-hours';
  const layout = LAYOUT[report.kind];
  const o = supply ? 1 : 0;                 // columns after the feeder name shift right by one in supply-hours
  const c = (n) => L(n + (n >= 8 ? o : 0)); // client column n (SAIFI/SAIDI numbering, A=1) in this layout
  const C = { sr: 1, circle: 2, division: 3, sub: 4, ss: 5, volt: 6, feeder: 7, type: 8,
    pCount: 9, pMin: 10, pSec: 11, uCount: 12, uMin: 13, uSec: 14, cons: 15,
    pSaifi: 16, pSaidi: 17, pText: 18, uSaifi: 19, uSaidi: 20, uText: 21, tSaifi: 22, tSaidi: 23, tText: 24,
    pF: 25, pD: 26, uF: 27, uD: 28, tF: 29, tD: 30 };
  const helper = new Set([C.pMin, C.uMin, C.pSaidi, C.uSaidi, C.tSaidi].map(c));   // the client's yellow (hidden) helper columns
  const weighted = new Set([C.pF, C.pD, C.uF, C.uD, C.tF, C.tD].map(c));
  const lastCol = layout.widths.length;

  const ExcelJS = await loadExcel();
  const wb = new ExcelJS.Workbook();
  wb.creator = 'OMS';
  const ws = wb.addWorksheet(supply ? 'DAY_SUPPLY_HRS_SCADA' : 'DAY SAIFI SAIDI_SCADA', {
    properties: { defaultRowHeight: 15 },
    views: [{ showGridLines: true, zoomScale: 100, zoomScaleNormal: 100 }],
  });
  ws.pageSetup.margins = { left: 0.7, right: 0.7, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 };
  layout.widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  if (supply) {
    // The client's supply sheet formats whole columns A..Y: Calibri 11, centred (the feeder name left).
    for (let n = 1; n <= 25; n++) ws.getColumn(n).style = { font: font(11), alignment: n === 7 ? { horizontal: 'left', vertical: 'middle' } : centre };
  }
  for (const col of layout.hidden) ws.getColumn(col).hidden = true;

  const put = (ref, value, style = {}) => {
    const cell = ws.getCell(ref);
    cell.value = value;
    if (style.font) cell.font = style.font;
    if (style.fill) cell.fill = style.fill;
    if (style.alignment) cell.alignment = style.alignment;
    if (style.border) cell.border = style.border;
    if (style.numFmt) cell.numFmt = style.numFmt;
    return cell;
  };

  // Logo: top-left, from A1 down to row 7 (row 6 in supply-hours), as in the client's sheets.
  const img = wb.addImage({ buffer: logoPng(), extension: 'png' });
  ws.addImage(img, { tl: { col: 0.0066, row: 0 }, ext: { width: 151, height: 136 }, editAs: 'oneCell' });

  // Title rows 2-4
  const title = { font: font(12, { bold: true, underline: true }), alignment: centre };
  put('A2', report.title, title); ws.mergeCells(`A2:${layout.titleTo}2`);
  put('A3', 'Through Scada System', title); ws.mergeCells(`A3:${layout.titleTo}3`);
  put('A4', excelSerial(report.date), { font: font(12, { bold: true }), alignment: centre, numFmt: 'yyyy/mm/dd' });
  // (The client's hidden cells inside this merge carry a second date format. ExcelJS makes every cell of a merged
  // range share the first cell's style, so that cannot be written; it is invisible either way.)
  ws.mergeCells(`A4:${layout.titleTo}4`);
  for (let r = 1; r <= 5; r++) ws.getRow(r).height = 15.75;
  if (supply) ws.getRow(6).height = 15.75;
  ws.getRow(7).height = 45;

  // Row 6: group headings. Bold 10 with borders; the saifi/saidi groups grey; the (hidden) weighted groups plain.
  const head6 = { font: font(10, { bold: true }), alignment: centre, border: box };
  // The empty cells above Sr.No. .. Feeder Type are bordered too (bold from Volt Level on, as the client's).
  for (let n = 1; n <= C.type + o; n++) {
    put(`${L(n)}6`, null, { font: font(10, { bold: n >= C.volt }), alignment: n === C.feeder ? { horizontal: 'left', vertical: 'middle' } : centre, border: box });
  }
  const groupHead = (from, to, text, extra = {}) => {
    for (let n = from; n <= to; n++) put(`${c(n)}6`, n === from ? text : null, { ...head6, ...extra });
    if (from !== to) ws.mergeCells(`${c(from)}6:${c(to)}6`);
  };
  groupHead(C.pCount, C.pSec, 'PLANNED');
  groupHead(C.uCount, C.uSec, 'UNPLANNED', { alignment: { ...centre, wrapText: true } });
  put(`${c(C.cons)}6`, 'Total Number of Consumers', { ...head6, alignment: { ...centre, wrapText: true } });
  put(`${c(C.cons)}7`, null, { ...head6, alignment: { ...centre, wrapText: true } });
  ws.mergeCells(`${c(C.cons)}6:${c(C.cons)}7`);
  groupHead(C.pSaifi, C.pText, 'Planned', { fill: fill(GREY) });
  groupHead(C.uSaifi, C.uText, 'UnPlanned', { fill: fill(GREY) });
  groupHead(C.tSaifi, C.tText, 'Total', { fill: fill(GREY) });
  const plain6 = { font: font(11, { color: { theme: 1 } }), alignment: { horizontal: 'center', wrapText: true } };
  for (const [from, to, text] of [[C.pF, C.pD, 'Planned'], [C.uF, C.uD, 'UnPlanned'], [C.tF, C.tD, 'Total']]) {
    put(`${c(from)}6`, text, plain6); ws.mergeCells(`${c(from)}6:${c(to)}6`);
  }

  // Row 7: headings as the client writes them. Bold 10, wrapped, bordered; saifi/saidi green; helper columns yellow.
  const head7 = { font: font(10, { bold: true }), alignment: { ...centre, wrapText: true }, border: box };
  const h7 = [[C.sr, 'Sr.No.'], [C.circle, 'CircleName'], [C.division, 'Division Name'], [C.sub, 'Sub-division Name'],
    [C.ss, 'Substation Name'], [C.volt, 'Volt Level'], [C.feeder, 'Name Of Feeder'], [C.type, 'Feeder Type (U/R/M)'],
    [C.pCount, 'Outages Count'], [C.pMin, null], [C.pSec, 'Duration (Seconds)'], [C.uCount, 'Outages Count'], [C.uMin, null],
    [C.uSec, 'Duration (Seconds)']];
  for (const [n, t] of h7) put(`${c(n)}7`, t, helper.has(c(n)) ? { ...head7, fill: fill(YELLOW) } : head7);
  ws.getCell(`${c(C.pSec)}7`).numFmt = '0.0';
  ws.getCell(`${c(C.uSec)}7`).numFmt = '0.0';
  ws.getCell(`${c(C.ss)}7`).alignment = centre;            // the client does not wrap "Substation Name"
  for (const [n, t, colour, wrap] of [[C.pSaifi, 'saifi', GREEN, true], [C.pSaidi, null, YELLOW, true], [C.pText, 'saidi  hh;mm', GREEN, false],
    [C.uSaifi, 'saifi  ', BLUE, false], [C.uSaidi, null, YELLOW, false], [C.uText, 'saidi hh;mm', BLUE, false],
    [C.tSaifi, 'saifi ', TOTAL_GREEN, false], [C.tSaidi, null, YELLOW, false], [C.tText, 'saidi  hh;mm', TOTAL_GREEN, false]]) {
    put(`${c(n)}7`, t, { ...head7, alignment: wrap ? { ...centre, wrapText: true } : centre, fill: fill(colour) });
  }
  const plain7 = { font: font(11, { color: { theme: 1 } }), alignment: { wrapText: true } };
  for (const [n, t] of [[C.pF, 'Freq * consumer Count'], [C.pD, 'Duration * consumer Count'], [C.uF, 'Freq * consumer Count'],
    [C.uD, 'Duration * consumer Count'], [C.tF, 'Freq * consumer Count'], [C.tD, 'Duration * consumer Count']]) put(`${c(n)}7`, t, plain7);
  if (supply) {
    put('H7', 'Feeder Code', head7);
    put('AH6', null, { font: font(12), border: box, fill: fill(GREY) });
    put('AH7', 'Supply Hrs hh;mm', { font: font(11, { bold: true }), alignment: { ...centre, wrapText: true }, border: box, fill: fill(YELLOW) });
  }

  // Feeder rows from row 8: Calibri 11, centred (feeder name left), thin borders; helper columns yellow.
  const first = 8;
  const dataStyle = (ref) => {
    const col = ref.replace(/\d+$/, '');
    if (weighted.has(col)) {
      // Calibri 11 (the last weighted column 12, as the client's); bordered in SAIFI/SAIDI, not in supply hours.
      const st = { font: font(col === c(C.tD) ? 12 : 11, col === c(C.tD) ? {} : { color: { theme: 1 } }) };
      if (!supply) st.border = box;
      return st;
    }
    const st = { font: font(11, { color: { theme: 1 } }), alignment: centre, border: box };
    if (col === c(C.feeder)) st.alignment = { horizontal: 'left', vertical: 'middle' };
    if (helper.has(col)) st.fill = fill(YELLOW);
    return st;
  };
  report.rows.forEach((r, i) => {
    const n = first + i;
    ws.getRow(n).height = 15.75;
    const v = (col, val) => { const ref = `${c(col)}${n}`; return put(ref, val, dataStyle(ref)); };
    const f = (col, formula, result) => v(col, { formula, result });
    v(C.sr, r.srNo); v(C.circle, r.circle); v(C.division, r.division); v(C.sub, r.subdivision); v(C.ss, r.substation);
    v(C.volt, r.voltLevel); v(C.feeder, r.feeder); v(C.type, r.feederType);
    if (supply) {
      const code = r.feederCode && /^\d{1,15}$/.test(r.feederCode) ? Number(r.feederCode) : (r.feederCode || null);
      put(`H${n}`, code, { ...dataStyle(`H${n}`), numFmt: '0' });
    }
    v(C.pCount, r.planned.count); v(C.pMin, r.planned.minutesInt); f(C.pSec, `${c(C.pMin)}${n}*60`, r.planned.seconds);
    v(C.uCount, r.unplanned.count); v(C.uMin, r.unplanned.minutesInt); f(C.uSec, `${c(C.uMin)}${n}*60`, r.unplanned.seconds);
    v(C.cons, r.consumers);
    v(C.pSaifi, r.planned.saifi); v(C.pSaidi, r.planned.saidi); f(C.pText, hhmmF(`${c(C.pSaidi)}${n}`), r.planned.saidiText);
    v(C.uSaifi, r.unplanned.saifi); v(C.uSaidi, r.unplanned.saidi); f(C.uText, hhmmF(`${c(C.uSaidi)}${n}`), r.unplanned.saidiText);
    v(C.tSaifi, r.total.saifi); v(C.tSaidi, r.total.saidi); f(C.tText, hhmmF(`${c(C.tSaidi)}${n}`), r.total.saidiText);
    const cons = `${c(C.cons)}${n}`;
    f(C.pF, `${c(C.pSaifi)}${n}*${cons}`, r.weighted.plannedFreq); f(C.pD, `${c(C.pSaidi)}${n}*${cons}`, r.weighted.plannedDur);
    f(C.uF, `${c(C.uSaifi)}${n}*${cons}`, r.weighted.unplannedFreq); f(C.uD, `${c(C.uSaidi)}${n}*${cons}`, r.weighted.unplannedDur);
    f(C.tF, `${c(C.tSaifi)}${n}*${cons}`, r.weighted.totalFreq); f(C.tD, `${c(C.tSaidi)}${n}*${cons}`, r.weighted.totalDur);
    if (supply) {
      put(`AF${n}`, r.supply.dayMinutes, { font: font(11) });
      put(`AG${n}`, { formula: `AF${n}-${c(C.tSaidi)}${n}`, result: r.supply.minutes }, { font: font(11) });
      put(`AH${n}`, { formula: hhmmF(`AG${n}`), result: r.supply.text }, { font: font(11), border: box });
    }
  });
  const last = first + report.rows.length - 1;
  const sub = (col) => `SUBTOTAL(109,${c(col)}${first}:${c(col)}${last})`;
  const t = report.totals;
  const cell11 = { font: font(11), alignment: centre };

  if (!supply) {
    // Totals row (client: row 164 after data to 162) and summary block (rows 166-169), Calibri 12.
    const tr = last + 2;
    ws.mergeCells(`${c(C.uSec)}${last + 1}:${c(C.cons)}${last + 1}`);   // the client keeps an empty merged cell here
    put(`${c(C.uSec)}${tr}`, 'Total Consumer', { ...cell11, border: box });
    put(`${c(C.cons)}${tr}`, { formula: sub(C.cons), result: t.consumers }, { ...cell11, border: box });
    for (const [col, val] of [[C.pF, t.plannedFreq], [C.pD, t.plannedDur], [C.uF, t.unplannedFreq], [C.uD, t.unplannedDur], [C.tF, t.totalFreq], [C.tD, t.totalDur]]) {
      put(`${c(col)}${tr}`, { formula: sub(col), result: val }, cell11);
    }
    const s0 = tr + 2, s = report.summary;
    const sh = { font: font(12, { bold: true }), alignment: centre, border: box };
    const sv = { font: font(12), alignment: centre, border: box };
    put(`B${s0}`, 'Planned', sh); put(`C${s0}`, null, sh); ws.mergeCells(`B${s0}:C${s0}`);
    put(`D${s0}`, 'UnPlanned', sh); put(`E${s0}`, null, sh); ws.mergeCells(`D${s0}:E${s0}`);
    put(`A${s0}`, null, sv); put(`A${s0 + 1}`, null, sv);
    put(`F${s0}`, 'Total', { ...sh, border: { top: thin, left: thin, bottom: thin } }); put(`G${s0}`, null, { ...sh, border: { top: thin, bottom: thin } });
    put(`H${s0}`, null, { ...sh, border: { top: thin, bottom: thin, right: thin } }); ws.mergeCells(`F${s0}:H${s0}`);
    for (const [ref, txt] of [['B', 'SAIFI'], ['C', 'SAIDI'], ['D', 'SAIFI'], ['E', 'SAIDI'], ['F', 'SAIFI'], ['G', null], ['H', 'SAIDI']]) put(`${ref}${s0 + 1}`, txt, sh);
    ws.mergeCells(`F${s0 + 1}:G${s0 + 1}`);
    const tot = (col) => `${c(col)}${tr}`, consT = tot(C.cons);
    const minRow = s0 + 2, hrsRow = s0 + 3;
    put(`A${minRow}`, 'Min', sv);
    const ratio = (ref, col, val) => put(`${ref}${minRow}`, { formula: `ROUND(${tot(col)}/${consT},2)`, result: val }, sv);
    ratio('B', C.pF, s.min.planned.saifi); ratio('C', C.pD, s.min.planned.saidi);
    ratio('D', C.uF, s.min.unplanned.saifi); ratio('E', C.uD, s.min.unplanned.saidi);
    ratio('F', C.tF, s.min.total.saifi); put(`G${minRow}`, null, sv); ratio('H', C.tD, s.min.total.saidi);
    ws.mergeCells(`F${minRow}:G${minRow}`);
    put(`A${hrsRow}`, 'Hrs.', sv);
    const same = (ref, val) => put(`${ref}${hrsRow}`, { formula: `${ref}${minRow}`, result: val }, sv);
    const toH = (ref, val) => put(`${ref}${hrsRow}`, { formula: `ROUND(${ref}${minRow}/60,2)`, result: val }, sv);
    same('B', s.hrs.planned.saifi); toH('C', s.hrs.planned.saidi); same('D', s.hrs.unplanned.saifi);
    toH('E', s.hrs.unplanned.saidi); same('F', s.hrs.total.saifi); put(`G${hrsRow}`, null, sv); toH('H', s.hrs.total.saidi);
    ws.mergeCells(`F${hrsRow}:G${hrsRow}`);
    for (let r = s0; r <= hrsRow; r++) ws.getRow(r).height = 15.75;
  } else {
    // Supply-hours totals (client: rows 163-165 after data to 162)
    const st = report.supplyTotals, n = report.rows.length;
    const r1 = last + 1, r2 = last + 2, r3 = last + 3;
    put(`O${r1}`, null, { ...cell11, border: { top: thin, left: thin } }); put(`P${r1}`, null, { ...cell11, border: { top: thin, right: thin } });
    ws.mergeCells(`O${r1}:P${r1}`);
    put(`AF${r1}`, { formula: `SUM(AF${first}:AF${last})`, result: st.dayMinutes }, { font: font(11) });
    put(`AG${r1}`, { formula: `SUM(AG${first}:AG${last})`, result: st.minutes }, { font: font(11) });
    put(`AH${r1}`, { formula: hhmmF(`AG${r1}`), result: hhmm(st.minutes) }, { font: font(11), border: box });
    for (const [col, val] of [[C.pF, t.plannedFreq], [C.pD, t.plannedDur], [C.uF, t.unplannedFreq], [C.uD, t.unplannedDur], [C.tF, t.totalFreq], [C.tD, t.totalDur]]) {
      put(`${c(col)}${r2}`, { formula: sub(col), result: val }, { ...cell11, border: box });
    }
    put(`AF${r2}`, { formula: `AF${r1}/${n}`, result: st.avgDayMinutes }, { font: font(11) });
    put(`AG${r2}`, { formula: `AG${r1}/${n}`, result: st.avgMinutes }, { font: font(11) });
    put(`AH${r2}`, { formula: hhmmF(`AG${r2}`), result: st.avgText }, { font: font(11), border: box });
    put(`O${r3}`, 'Total Consumer', { ...cell11, border: box });
    put(`P${r3}`, { formula: sub(C.cons), result: t.consumers }, { ...cell11, border: box });
    put(`Y${r3}`, 'Avg Supply Hrs', { font: font(12), alignment: { ...centre, wrapText: true }, border: box });
    put(`AH${r3}`, { formula: `AH${r2}`, result: st.avgText }, { font: font(11), border: box });
    ws.getRow(r3).height = 31.5;
  }
  return wb.xlsx.writeBuffer();
}

export const dailyReportFileName = (report) =>
  `${report.date.split('-').reverse().join('-')}_${report.kind === 'supply-hours' ? 'DAY_SUPPLY_HRS' : 'DAY_SAIFI_SAIDI'}_OMS.xlsx`;
