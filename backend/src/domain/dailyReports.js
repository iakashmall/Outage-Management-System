// Daily per-feeder reports in the client's (UPCL SCADA) formats. Pure: no database, no Excel.
//
//   saifi-saidi   "SAIFI SAIDI Report / Through Scada System" (DAY SAIFI SAIDI_SCADA.xlsx)
//   supply-hours  "SUPPLY_HRS Report / Through Scada System"  (DAY_SUPPLY_HRS_SCADA.xlsx)
//
// One row per feeder of the feeder register (infra/feederRegister.js, imported from the client's own sheet), in
// the register's order. For one calendar day in India time (00:00-24:00 IST, UTC+5:30, no DST):
//   - an outage COUNTS on the day it started;
//   - its MINUTES count on every day it overlaps, cut at midnight (a supply-hours day never exceeds 1,440);
//   - planned = incidents.type 'Scheduled' (OMS-01 planned outages); everything else is unplanned;
//   - cancelled incidents (false alarms) are left out; an outage still open is counted up to now.
// Figures follow the client's sheet formulas exactly (see the sheet columns noted below):
//   per feeder: saifi = outage count, saidi = minutes; Freq*consumers = count * consumers; Duration*consumers =
//   minutes * consumers; the "Duration (Seconds)" column is INT(minutes) * 60; "hh;mm" text is
//   INT(m/60) & "h:" & ROUND(MOD(m,60),2) & "m".
//   summary: SAIFI = ROUND(sum(Freq*consumers) / sum(consumers), 2); SAIDI (min) = ROUND(sum(Duration*consumers)
//   / sum(consumers), 2); the "Hrs." row: SAIFI unchanged, SAIDI = ROUND(min / 60, 2).
//   supply hours: 1440 - total outage minutes; average = sum / number of feeders.

export const DAILY_REPORTS = {
  'saifi-saidi': 'SAIFI SAIDI Report',
  'supply-hours': 'SUPPLY_HRS Report',
};

const IST_OFFSET_MS = (5 * 60 + 30) * 60000;
export const DAY_MINUTES = 1440;

// [start, end) of the IST calendar day 'YYYY-MM-DD', in epoch ms.
export function istDay(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) throw new RangeError('date must be YYYY-MM-DD');
  const start = Date.UTC(+m[1], +m[2] - 1, +m[3]) - IST_OFFSET_MS;
  if (Number.isNaN(start)) throw new RangeError('date must be YYYY-MM-DD');
  return { start, end: start + 86400000 };
}

// Excel's day number for the date (the client's sheet keeps the report date as one in A4).
export const excelSerial = (date) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return (Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000;
};

const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
// INT(m/60) & "h:" & ROUND(MOD(m,60),2) & "m"  (Excel prints 7.02, 0, 1.9 without trailing zeros)
export const hhmm = (min) => `${Math.floor(min / 60)}h:${round2(min - 60 * Math.floor(min / 60))}m`;

// Matching outages to register feeders. Names in the two worlds differ in decoration only:
// "11KV DEFENCE COLONY " / "11KV DEFENCE COLONY FEEDER" / "Defence Colony"; "33/11KV AJABPUR Substation" /
// "AJABPUR Substation" / "33/11 kV AJABPUR S/s". Keys drop voltage prefixes, the words feeder/substation, S/s
// and every non-letter/digit, so those spellings meet.
export function feederKey(name) {
  return String(name || '').toUpperCase()
    .replace(/\b\d+\s*\/\s*\d+\W{0,2}K\s*V\b|\b\d+\W{0,2}K\s*V\b/g, ' ')
    .replace(/\bFEEDER\b|\bF\/?D\b/g, ' ')
    .replace(/[^A-Z0-9]/g, '');
}
export function substationKey(name) {
  return String(name || '').toUpperCase()
    .replace(/\b\d+\s*\/\s*\d+\W{0,2}K\s*V\b|\b\d+\W{0,2}K\s*V\b/g, ' ')
    .replace(/\bSUB\s*-?\s*STATION\b|\bS\s*\/\s*S\b|\bSS\b/g, ' ')
    .replace(/[^A-Z0-9]/g, '');
}

// Index the register for matching: by feeder code, by substation+feeder, and by feeder name alone when that
// name is unique across the register (incidents often carry only the feeder).
export function registerIndex(register) {
  const byCode = new Map(), bySubFeeder = new Map(), byFeederCount = new Map(), byFeeder = new Map(), byAlias = new Map();
  for (const f of register) {
    if (f.feeder_code) byCode.set(String(f.feeder_code).trim().toUpperCase(), f);
    bySubFeeder.set(`${substationKey(f.substation)}|${feederKey(f.feeder_name)}`, f);
    const k = feederKey(f.feeder_name);
    byFeederCount.set(k, (byFeederCount.get(k) || 0) + 1);
    byFeeder.set(k, f);
    for (const a of f.aliases || []) byAlias.set(String(a).trim().toUpperCase(), f);
  }
  return {
    match(inc) {
      const raw = String(inc.feeder || '').trim().toUpperCase();
      if (raw && byAlias.has(raw)) return byAlias.get(raw);
      if (raw && byCode.has(raw)) return byCode.get(raw);
      const fk = feederKey(inc.feeder);
      if (!fk) return null;
      const sk = substationKey(inc.substation);
      if (sk && bySubFeeder.has(`${sk}|${fk}`)) return bySubFeeder.get(`${sk}|${fk}`);
      if (byFeederCount.get(fk) === 1) return byFeeder.get(fk);
      return null;
    },
  };
}

// Minutes of [opened, resolved or now) inside [start, end).
export function minutesInWindow(inc, start, end, now = Date.now()) {
  const a = Date.parse(inc.opened_at);
  const b = inc.resolved_at ? Date.parse(inc.resolved_at) : now;
  if (!Number.isFinite(a)) return 0;
  const lo = Math.max(a, start), hi = Math.min(Number.isFinite(b) ? b : now, end);
  return hi > lo ? (hi - lo) / 60000 : 0;
}

const zeroBucket = () => ({ count: 0, minutes: 0 });

// The report for one day. register: rows of feeder_register (in order); incidents: any incidents (those
// outside the day contribute nothing). Returns rows (one per register feeder), totals, the summary block and
// the outages that could not be put on a register feeder.
export function buildDailyReport(kind, register, incidents, date, { now = Date.now() } = {}) {
  if (!DAILY_REPORTS[kind]) return null;
  const { start, end } = istDay(date);
  const idx = registerIndex(register);
  const acc = new Map(register.map((f) => [f, { planned: zeroBucket(), unplanned: zeroBucket() }]));
  const unmatched = [];
  for (const inc of incidents) {
    if (inc.status === 'cancelled') continue;
    const mins = minutesInWindow(inc, start, end, now);
    const opened = Date.parse(inc.opened_at);
    const startedToday = opened >= start && opened < end;
    if (!mins && !startedToday) continue;
    const f = idx.match(inc);
    if (!f) {
      unmatched.push({ id: inc.id, feeder: inc.feeder || null, substation: inc.substation || null, type: inc.type, opened_at: inc.opened_at, minutes: round2(mins) });
      continue;
    }
    const b = acc.get(f)[inc.type === 'Scheduled' ? 'planned' : 'unplanned'];
    if (startedToday) b.count += 1;
    b.minutes += mins;
  }

  const rows = register.map((f, i) => {
    const { planned: p, unplanned: u } = acc.get(f);
    const consumers = Number(f.consumers) || 0;
    const totalCount = p.count + u.count, totalMin = p.minutes + u.minutes;
    const row = {
      srNo: i + 1, circle: f.circle, division: f.division, subdivision: f.subdivision, substation: f.substation,
      voltLevel: f.volt_level, feeder: f.feeder_name, feederCode: f.feeder_code || null, feederType: f.feeder_type,
      planned: { count: p.count, minutesInt: Math.floor(p.minutes), seconds: Math.floor(p.minutes) * 60, saifi: p.count, saidi: p.minutes, saidiText: hhmm(p.minutes) },
      unplanned: { count: u.count, minutesInt: Math.floor(u.minutes), seconds: Math.floor(u.minutes) * 60, saifi: u.count, saidi: u.minutes, saidiText: hhmm(u.minutes) },
      total: { saifi: totalCount, saidi: totalMin, saidiText: hhmm(totalMin) },
      consumers,
      weighted: {
        plannedFreq: p.count * consumers, plannedDur: p.minutes * consumers,
        unplannedFreq: u.count * consumers, unplannedDur: u.minutes * consumers,
        totalFreq: totalCount * consumers, totalDur: totalMin * consumers,
      },
    };
    if (kind === 'supply-hours') {
      const supply = Math.max(0, DAY_MINUTES - totalMin);
      row.supply = { dayMinutes: DAY_MINUTES, minutes: supply, text: hhmm(supply) };
    }
    return row;
  });

  const sum = (fn) => rows.reduce((s, r) => s + fn(r), 0);
  const totals = {
    consumers: sum((r) => r.consumers),
    plannedFreq: sum((r) => r.weighted.plannedFreq), plannedDur: sum((r) => r.weighted.plannedDur),
    unplannedFreq: sum((r) => r.weighted.unplannedFreq), unplannedDur: sum((r) => r.weighted.unplannedDur),
    totalFreq: sum((r) => r.weighted.totalFreq), totalDur: sum((r) => r.weighted.totalDur),
  };
  const summary = summarize(totals);
  const out = { kind, title: DAILY_REPORTS[kind], date, rows, totals, summary, unmatched };
  if (kind === 'supply-hours') {
    const n = rows.length || 1;
    const dayTotal = sum((r) => r.supply.dayMinutes), supplyTotal = sum((r) => r.supply.minutes);
    out.supplyTotals = {
      dayMinutes: dayTotal, minutes: supplyTotal, text: hhmm(supplyTotal),
      avgDayMinutes: dayTotal / n, avgMinutes: supplyTotal / n, avgText: hhmm(supplyTotal / n),
    };
  }
  return out;
}

// The block under the table: "Min" row and "Hrs." row, Planned / UnPlanned / Total.
export function summarize(t) {
  const c = t.consumers || 0;
  const r = (x) => (c ? round2(x / c) : 0);
  const min = {
    planned: { saifi: r(t.plannedFreq), saidi: r(t.plannedDur) },
    unplanned: { saifi: r(t.unplannedFreq), saidi: r(t.unplannedDur) },
    total: { saifi: r(t.totalFreq), saidi: r(t.totalDur) },
  };
  const hrs = Object.fromEntries(Object.entries(min).map(([k, v]) => [k, { saifi: v.saifi, saidi: round2(v.saidi / 60) }]));
  return { min, hrs };
}
