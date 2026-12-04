// Writes a daily report (domain/dailyReports.js) as an .xlsx in the client's own layout, cell for cell:
// title rows 2-4, merged group headings in row 6, headings in row 7, one row per feeder from row 8, the totals
// rows and the summary block, with the client's formulas (cached results filled in, so viewers that do not
// recalculate still show the numbers). Reference sheets: DAY SAIFI SAIDI_SCADA.xlsx (A1:AD169) and
// DAY_SUPPLY_HRS_SCADA.xlsx (A1:AH165). The supply-hours layout is the SAIFI/SAIDI one with "Feeder Code"
// inserted after the feeder name, plus three supply-hours columns at the end.
// ExcelJS is loaded on first use, not at startup: it is large, and only a download needs it (the worker never does).
const loadExcel = async () => (await import('exceljs')).default;
import { excelSerial, hhmm } from '../domain/dailyReports.js';

const L = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
const hhmmF = (ref) => `INT(${ref}/60)&"h:"&ROUND(MOD(${ref},60),2)&"m"`;

export async function dailyReportXlsx(report) {
  const supply = report.kind === 'supply-hours';
  const o = supply ? 1 : 0;                 // columns after the feeder name shift right by one in supply-hours
  const c = (n) => L(n + (n >= 8 ? o : 0)); // client column n (SAIFI/SAIDI numbering, A=1) in this layout
  // SAIFI/SAIDI layout column numbers (A=1):
  const C = { sr: 1, circle: 2, division: 3, sub: 4, ss: 5, volt: 6, feeder: 7, type: 8,
    pCount: 9, pMin: 10, pSec: 11, uCount: 12, uMin: 13, uSec: 14, cons: 15,
    pSaifi: 16, pSaidi: 17, pText: 18, uSaifi: 19, uSaidi: 20, uText: 21, tSaifi: 22, tSaidi: 23, tText: 24,
    pF: 25, pD: 26, uF: 27, uD: 28, tF: 29, tD: 30 };
  const lastCol = supply ? 34 : 30;          // AH : AD
  const titleTo = supply ? 'V' : 'U';

  const ExcelJS = await loadExcel();
  const wb = new ExcelJS.Workbook();
  wb.creator = 'OMS';
  const ws = wb.addWorksheet(supply ? 'DAY_SUPPLY_HRS_SCADA' : 'DAY SAIFI SAIDI_SCADA', { views: [{ state: 'frozen', ySplit: 7 }] });
  const set = (ref, value, style) => { const cell = ws.getCell(ref); cell.value = value; if (style) Object.assign(cell, style); return cell; };
  const bold = { font: { bold: true } };
  const center = { alignment: { horizontal: 'center', vertical: 'middle', wrapText: true } };
  const head = { font: { bold: true }, alignment: { horizontal: 'center', vertical: 'middle', wrapText: true } };

  // Title rows 2-4
  set('A2', report.title, { font: { bold: true, size: 14 }, ...center }); ws.mergeCells(`A2:${titleTo}2`);
  set('A3', 'Through Scada System', { font: { bold: true }, ...center }); ws.mergeCells(`A3:${titleTo}3`);
  set('A4', excelSerial(report.date), { ...center, numFmt: 'dd-mm-yyyy' }); ws.mergeCells(`A4:${titleTo}4`);

  // Row 6: group headings
  const group = (from, to, text) => { set(`${from}6`, text, head); if (from !== to) ws.mergeCells(`${from}6:${to}6`); };
  group(c(C.pCount), c(C.pSec), 'PLANNED');
  group(c(C.uCount), c(C.uSec), 'UNPLANNED');
  set(`${c(C.cons)}6`, 'Total Number of Consumers', head); ws.mergeCells(`${c(C.cons)}6:${c(C.cons)}7`);
  group(c(C.pSaifi), c(C.pText), 'Planned');
  group(c(C.uSaifi), c(C.uText), 'UnPlanned');
  group(c(C.tSaifi), c(C.tText), 'Total');
  group(c(C.pF), c(C.pD), 'Planned');
  group(c(C.uF), c(C.uD), 'UnPlanned');
  group(c(C.tF), c(C.tD), 'Total');

  // Row 7: headings, as the client writes them
  const h7 = [[C.sr, 'Sr.No.'], [C.circle, 'CircleName'], [C.division, 'Division Name'], [C.sub, 'Sub-division Name'],
    [C.ss, 'Substation Name'], [C.volt, 'Volt Level'], [C.feeder, 'Name Of Feeder'], [C.type, 'Feeder Type (U/R/M)'],
    [C.pCount, 'Outages Count'], [C.pSec, 'Duration (Seconds)'], [C.uCount, 'Outages Count'], [C.uSec, 'Duration (Seconds)'],
    [C.pSaifi, 'saifi'], [C.pText, 'saidi  hh;mm'], [C.uSaifi, 'saifi  '], [C.uText, 'saidi hh;mm'], [C.tSaifi, 'saifi '],
    [C.tText, 'saidi  hh;mm'], [C.pF, 'Freq * consumer Count'], [C.pD, 'Duration * consumer Count'],
    [C.uF, 'Freq * consumer Count'], [C.uD, 'Duration * consumer Count'], [C.tF, 'Freq * consumer Count'], [C.tD, 'Duration * consumer Count']];
  for (const [n, t] of h7) set(`${c(n)}7`, t, head);
  if (supply) { set('H7', 'Feeder Code', head); set('AH7', 'Supply Hrs hh;mm', head); }

  // Feeder rows from row 8
  const first = 8;
  report.rows.forEach((r, i) => {
    const n = first + i;
    const v = (col, val) => set(`${c(col)}${n}`, val);
    const f = (col, formula, result) => set(`${c(col)}${n}`, { formula, result });
    v(C.sr, r.srNo); v(C.circle, r.circle); v(C.division, r.division); v(C.sub, r.subdivision); v(C.ss, r.substation);
    v(C.volt, r.voltLevel); v(C.feeder, r.feeder); v(C.type, r.feederType);
    if (supply) set(`H${n}`, r.feederCode || null);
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
      set(`AF${n}`, r.supply.dayMinutes);
      set(`AG${n}`, { formula: `AF${n}-${c(C.tSaidi)}${n}`, result: r.supply.minutes });
      set(`AH${n}`, { formula: hhmmF(`AG${n}`), result: r.supply.text });
    }
  });
  const last = first + report.rows.length - 1;
  const sub = (col) => `SUBTOTAL(109,${c(col)}${first}:${c(col)}${last})`;
  const t = report.totals;

  if (!supply) {
    // Totals row (client: row 164 after data to 162) and summary block (rows 166-169)
    const tr = last + 2;
    set(`${c(C.uSec)}${tr}`, 'Total Consumer', bold);
    set(`${c(C.cons)}${tr}`, { formula: sub(C.cons), result: t.consumers }, bold);
    for (const [col, val] of [[C.pF, t.plannedFreq], [C.pD, t.plannedDur], [C.uF, t.unplannedFreq], [C.uD, t.unplannedDur], [C.tF, t.totalFreq], [C.tD, t.totalDur]]) {
      set(`${c(col)}${tr}`, { formula: sub(col), result: val }, bold);
    }
    const s0 = tr + 2, s = report.summary;
    set(`B${s0}`, 'Planned', head); ws.mergeCells(`B${s0}:C${s0}`);
    set(`D${s0}`, 'UnPlanned', head); ws.mergeCells(`D${s0}:E${s0}`);
    set(`F${s0}`, 'Total', head); ws.mergeCells(`F${s0}:H${s0}`);
    for (const [ref, txt] of [['B', 'SAIFI'], ['C', 'SAIDI'], ['D', 'SAIFI'], ['E', 'SAIDI'], ['F', 'SAIFI'], ['H', 'SAIDI']]) set(`${ref}${s0 + 1}`, txt, head);
    ws.mergeCells(`F${s0 + 1}:G${s0 + 1}`);
    const tot = (col) => `${c(col)}${tr}`, consT = tot(C.cons);
    const minRow = s0 + 2, hrsRow = s0 + 3;
    set(`A${minRow}`, 'Min', bold);
    const ratio = (ref, col, val) => set(`${ref}${minRow}`, { formula: `ROUND(${tot(col)}/${consT},2)`, result: val }, center);
    ratio('B', C.pF, s.min.planned.saifi); ratio('C', C.pD, s.min.planned.saidi);
    ratio('D', C.uF, s.min.unplanned.saifi); ratio('E', C.uD, s.min.unplanned.saidi);
    ratio('F', C.tF, s.min.total.saifi); ratio('H', C.tD, s.min.total.saidi);
    ws.mergeCells(`F${minRow}:G${minRow}`);
    set(`A${hrsRow}`, 'Hrs.', bold);
    const same = (ref, val) => set(`${ref}${hrsRow}`, { formula: `${ref}${minRow}`, result: val }, center);
    const toH = (ref, val) => set(`${ref}${hrsRow}`, { formula: `ROUND(${ref}${minRow}/60,2)`, result: val }, center);
    same('B', s.hrs.planned.saifi); toH('C', s.hrs.planned.saidi); same('D', s.hrs.unplanned.saifi);
    toH('E', s.hrs.unplanned.saidi); same('F', s.hrs.total.saifi); toH('H', s.hrs.total.saidi);
    ws.mergeCells(`F${hrsRow}:G${hrsRow}`);
  } else {
    // Supply-hours totals (client: rows 163-165 after data to 162)
    const st = report.supplyTotals, n = report.rows.length;
    const r1 = last + 1, r2 = last + 2, r3 = last + 3;
    set(`AF${r1}`, { formula: `SUM(AF${first}:AF${last})`, result: st.dayMinutes }, bold);
    set(`AG${r1}`, { formula: `SUM(AG${first}:AG${last})`, result: st.minutes }, bold);
    set(`AH${r1}`, { formula: hhmmF(`AG${r1}`), result: hhmm(st.minutes) }, bold);
    for (const [col, val] of [[C.pF, t.plannedFreq], [C.pD, t.plannedDur], [C.uF, t.unplannedFreq], [C.uD, t.unplannedDur], [C.tF, t.totalFreq], [C.tD, t.totalDur]]) {
      set(`${c(col)}${r2}`, { formula: sub(col), result: val }, bold);
    }
    set(`AF${r2}`, { formula: `AF${r1}/${n}`, result: st.avgDayMinutes }, bold);
    set(`AG${r2}`, { formula: `AG${r1}/${n}`, result: st.avgMinutes }, bold);
    set(`AH${r2}`, { formula: hhmmF(`AG${r2}`), result: st.avgText }, bold);
    set(`O${r3}`, 'Total Consumer', bold);
    set(`P${r3}`, { formula: sub(C.cons), result: t.consumers }, bold);
    set(`Y${r3}`, 'Avg Supply Hrs', bold);
    set(`AH${r3}`, { formula: `AH${r2}`, result: st.avgText }, bold);
  }

  // Look: widths, borders on the table, hidden helper columns (the client hides the raw minutes)
  const widths = { 1: 7, 2: 18, 3: 18, 4: 18, 5: 30, 6: 9, 7: 28 };
  for (let n = 1; n <= lastCol; n++) ws.getColumn(n).width = widths[n] || 13;
  if (supply) ws.getColumn(8).width = 15;
  for (const col of [C.pMin, C.uMin, C.pSaidi, C.uSaidi, C.tSaidi]) ws.getColumn(c(col)).hidden = true;
  if (supply) { ws.getColumn('AF').hidden = true; ws.getColumn('AG').hidden = true; }
  const thin = { style: 'thin', color: { argb: 'FF9AA5B1' } };
  for (let r = 6; r <= last; r++) {
    for (let n = 1; n <= lastCol; n++) ws.getCell(r, n).border = { top: thin, left: thin, bottom: thin, right: thin };
  }
  ws.getRow(7).height = 32;
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  return wb.xlsx.writeBuffer();
}

export const dailyReportFileName = (report) =>
  `${report.date.split('-').reverse().join('-')}_${report.kind === 'supply-hours' ? 'DAY_SUPPLY_HRS' : 'DAY_SAIFI_SAIDI'}_OMS.xlsx`;
export { round2 };
