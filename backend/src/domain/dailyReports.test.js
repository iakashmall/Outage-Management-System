// node --test src/domain/dailyReports.test.js
// Durations are stored to the millisecond, the client's sheet to ~15 decimals: compared at 0.01 (Excel shows 2).
// Expected numbers are the client's own (UPCL SCADA day reports, Jan/Jul 2026), so these tests pin the formulas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDailyReport, summarize, hhmm, feederKey, substationKey, istDay, excelSerial, minutesInWindow } from './dailyReports.js';

const REG = [
  { circle: 'DEHRADUN URBAN', division: 'DEHRADUN NORTH', subdivision: 'ANARWALA', substation: '33/11KV Anarwala Substation', volt_level: '11Kv', feeder_name: '11KV KAULAGARH ', feeder_code: null, feeder_type: 'U', consumers: 2558 },
  { circle: 'DEHRADUN URBAN', division: 'DEHRADUN NORTH', subdivision: 'ANARWALA', substation: '33/11KV Anarwala Substation', volt_level: '11Kv', feeder_name: '11KV DEHRA ', feeder_code: null, feeder_type: 'U', consumers: 689 },
  { circle: 'DEHRADUN RURAL', division: 'RAIPUR', subdivision: 'ARAGHAR-1', substation: '33/11KV AJABPUR Substation', volt_level: '11Kv', feeder_name: '11KV MDDA ', feeder_code: '100050600053', feeder_type: 'R', consumers: 3425 },
  { circle: 'DEHRADUN URBAN', division: 'DEHRADUN SOUTH', subdivision: 'TURNER ROAD', substation: '33/11kv Turner Road Substation', volt_level: '11Kv', feeder_name: '11KV MDDA  ', feeder_code: null, feeder_type: 'U', consumers: 852 },
];
const at = (hhmmIst, date = '2026-01-09') => new Date(`${date}T${hhmmIst}:00+05:30`).toISOString();
const inc = (id, feeder, substation, from, minutes, extra = {}) => ({
  id, feeder, substation, type: 'Power Outage', status: 'resolved',
  opened_at: at(from), resolved_at: new Date(Date.parse(at(from)) + minutes * 60000).toISOString(), ...extra,
});

test('hhmm reproduces INT(m/60)&"h:"&ROUND(MOD(m,60),2)&"m"', () => {
  assert.equal(hhmm(7.0166668891906738), '0h:7.02m');
  assert.equal(hhmm(121.91666412353516), '2h:1.92m');
  assert.equal(hhmm(0), '0h:0m');
  assert.equal(hhmm(1418.0833339691162), '23h:38.08m');
  assert.equal(hhmm(1429.5829032126935), '23h:49.58m');
  assert.equal(hhmm(221585.34999796748), '3693h:5.35m');
});

test('keys: decorated spellings of the same feeder/substation meet', () => {
  assert.equal(feederKey('11KV DEFENCE COLONY '), feederKey('11KV DEFENCE COLONY FEEDER'));
  assert.equal(feederKey('11`KV JAKHAN '), 'JAKHAN');
  assert.equal(substationKey('33/11KV AJABPUR Substation'), substationKey('33/11 kV AJABPUR S/s'));
  assert.equal(substationKey('ARAGHAR Substation'), 'ARAGHAR');
});

test('istDay: 00:00-24:00 IST; Excel serial of the report date', () => {
  const d = istDay('2026-01-09');
  assert.equal(new Date(d.start).toISOString(), '2026-01-08T18:30:00.000Z');
  assert.equal(d.end - d.start, 86400000);
  assert.equal(excelSerial('2026-01-09'), 46031);   // the client's A4 cell
  assert.equal(excelSerial('2026-07-09'), 46212);
  assert.throws(() => istDay('9-1-2026'));
});

test('client row: Kaulagarh, 1 outage of 7.0167 min, 2,558 consumers', () => {
  const r = buildDailyReport('saifi-saidi', REG, [inc('A', 'KAULAGARH', 'Anarwala Substation', '10:00', 7.0166668891906738, { type: 'Scheduled' })], '2026-01-09');
  const row = r.rows[0];
  assert.equal(row.planned.count, 1);
  assert.equal(row.planned.minutesInt, 7);
  assert.equal(row.planned.seconds, 420);                  // K = J*60
  assert.equal(row.planned.saidiText, '0h:7.02m');
  assert.equal(row.weighted.plannedFreq, 2558);            // Y
  assert.ok(Math.abs(row.weighted.plannedDur - 17948.633902549744) < 0.01);   // Z
  assert.equal(row.total.saifi, 1);
  assert.equal(row.unplanned.count, 0);
});

test('client row: Dehra, 3 outages totalling 121.92 min, 689 consumers', () => {
  const r = buildDailyReport('saifi-saidi', REG, [
    inc('B1', '11KV DEHRA FEEDER', 'Anarwala', '01:00', 40, { type: 'Scheduled' }),
    inc('B2', '11KV DEHRA FEEDER', 'Anarwala', '05:00', 40, { type: 'Scheduled' }),
    inc('B3', '11KV DEHRA FEEDER', 'Anarwala', '09:00', 41.91666412353516, { type: 'Scheduled' }),
  ], '2026-01-09');
  const row = r.rows[1];
  assert.equal(row.planned.count, 3);
  assert.equal(row.planned.minutesInt, 121);
  assert.equal(row.planned.seconds, 7260);
  assert.equal(row.planned.saidiText, '2h:1.92m');
  assert.equal(row.weighted.plannedFreq, 2067);
  assert.ok(Math.abs(row.weighted.plannedDur - 84000.581581115723) < 0.01);
});

test('summary block reproduces the client totals (Jan sheet: 0.39 / 13.8 / 0.02 / 0.27 / 0.41 / 14.07)', () => {
  const s = summarize({ consumers: 206627, plannedFreq: 80082, plannedDur: 2851298.6752457619, unplannedFreq: 4708, unplannedDur: 55270.598976135254, totalFreq: 84790, totalDur: 2906569.2742218971 });
  assert.deepEqual(s.min, { planned: { saifi: 0.39, saidi: 13.8 }, unplanned: { saifi: 0.02, saidi: 0.27 }, total: { saifi: 0.41, saidi: 14.07 } });
  assert.deepEqual(s.hrs, { planned: { saifi: 0.39, saidi: 0.23 }, unplanned: { saifi: 0.02, saidi: 0 }, total: { saifi: 0.41, saidi: 0.23 } });
});

test('supply hours: client row MDDA (21.92 min out) and the average line', () => {
  const r = buildDailyReport('supply-hours', REG, [inc('C', '100050600053', null, '08:00', 21.916666030883789)], '2026-07-09'.replace('07', '01'));
  const row = r.rows[2];
  assert.equal(row.feederCode, '100050600053');
  assert.equal(row.unplanned.count, 1);
  assert.equal(row.supply.dayMinutes, 1440);
  assert.equal(row.supply.text, '23h:38.08m');
  assert.equal(r.supplyTotals.dayMinutes, 1440 * REG.length);
  assert.ok(Math.abs(r.supplyTotals.minutes - (1440 * REG.length - 21.916666030883789)) < 0.01);
});

test('same feeder name at two substations: matched by substation, never guessed', () => {
  const r = buildDailyReport('saifi-saidi', REG, [
    inc('D1', 'MDDA', 'Turner Road', '10:00', 5),
    inc('D2', 'MDDA', null, '11:00', 5),                 // ambiguous: two MDDA feeders, no substation
    inc('D3', 'NO SUCH FEEDER', 'Nowhere', '12:00', 5),
  ], '2026-01-09');
  assert.equal(r.rows[3].unplanned.count, 1);            // Turner Road MDDA
  assert.equal(r.rows[2].unplanned.count, 0);            // Ajabpur MDDA untouched
  assert.deepEqual(r.unmatched.map((u) => u.id), ['D2', 'D3']);
});

test('day boundaries: counted on the start day; minutes cut at midnight IST; cancelled left out', () => {
  const across = { id: 'E', feeder: 'KAULAGARH', substation: 'Anarwala', type: 'Power Outage', status: 'resolved',
    opened_at: at('23:00', '2026-01-08'), resolved_at: at('01:30', '2026-01-09') };
  const day1 = buildDailyReport('saifi-saidi', REG, [across], '2026-01-08').rows[0];
  const day2 = buildDailyReport('saifi-saidi', REG, [across], '2026-01-09').rows[0];
  assert.equal(day1.unplanned.count, 1); assert.equal(Math.round(day1.unplanned.saidi), 60);
  assert.equal(day2.unplanned.count, 0); assert.equal(Math.round(day2.unplanned.saidi), 90);
  const cancelled = buildDailyReport('saifi-saidi', REG, [inc('F', 'KAULAGARH', 'Anarwala', '10:00', 30, { status: 'cancelled' })], '2026-01-09');
  assert.equal(cancelled.rows[0].unplanned.count, 0);
});

test('an outage still open counts up to now', () => {
  const now = Date.parse(at('12:00'));
  const open = { id: 'G', feeder: 'KAULAGARH', substation: 'Anarwala', type: 'Power Outage', status: 'open', opened_at: at('11:00'), resolved_at: null };
  assert.equal(minutesInWindow(open, istDay('2026-01-09').start, istDay('2026-01-09').end, now), 60);
});

test('unknown kind -> null', () => assert.equal(buildDailyReport('nope', REG, [], '2026-01-09'), null));
