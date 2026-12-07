// Daily reports in the client's formats (UPCL SCADA day reports): SAIFI/SAIDI and supply hours.
// One row per feeder of the feeder register; the table mirrors the client's columns; "Download Excel" gives the
// client's own layout (backend: domain/dailyReports.js, infra/dailyReportXlsx.js).
import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { toast } from '../lib/ui.jsx';
import { useT } from '../lib/i18n.js';

// Yesterday in India time: the usual day to report on.
const yesterdayIst = () => new Date(Date.now() + 5.5 * 3600e3 - 86400e3).toISOString().slice(0, 10);
const n2 = (x) => (Number.isFinite(x) ? (Math.round(x * 100) / 100).toLocaleString('en-IN') : '');
const int = (x) => (Number.isFinite(x) ? x.toLocaleString('en-IN') : '');

export default function DailyReports() {
  const { t } = useT();
  const [kind, setKind] = useState('saifi-saidi');
  const [date, setDate] = useState(yesterdayIst());
  const [info, setInfo] = useState(null);
  const [rep, setRep] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [onlyOutages, setOnlyOutages] = useState(false);

  useEffect(() => { api.dailyReportsInfo().then(setInfo).catch((e) => setErr(e.message)); }, []);
  useEffect(() => {
    let alive = true;
    setRep(null); setErr(null);
    api.dailyReport(kind, date).then((r) => alive && setRep(r)).catch((e) => alive && setErr(e.data?.code === 'NO_REGISTER' ? t('dr.noRegister') : e.message));
    return () => { alive = false; };
  }, [kind, date]); // eslint-disable-line

  const download = async () => {
    setBusy(true);
    try { await api.exportDailyReport(kind, date); } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  };

  const supply = kind === 'supply-hours';
  // Only data of the report on screen: right after a switch the previous report's data is still in state
  // until the new one arrives, and SAIFI/SAIDI rows have no supply-hours fields.
  const cur = rep && rep.kind === kind && rep.date === date ? rep : null;
  const rows = (cur?.rows || []).filter((r) => !onlyOutages || r.total.saifi > 0 || r.total.saidi > 0);
  const withOutages = (cur?.rows || []).filter((r) => r.total.saifi > 0 || r.total.saidi > 0).length;
  const s = cur?.summary;

  return (
    <div className="card" data-testid="daily-reports">
      <div className="card-h" style={{ flexWrap: 'wrap', gap: 10 }}>
        <h3>{t('dr.title')}</h3>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="seg">
            <button className={kind === 'saifi-saidi' ? 'on' : ''} onClick={() => setKind('saifi-saidi')}>{t('dr.saifiSaidi')}</button>
            <button className={kind === 'supply-hours' ? 'on' : ''} onClick={() => setKind('supply-hours')}>{t('dr.supplyHours')}</button>
          </div>
          <label className="muted" style={{ fontSize: 13 }}>{t('dr.date')}{' '}
            <input type="date" value={date} max={new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)} onChange={(e) => e.target.value && setDate(e.target.value)} />
          </label>
          <button className="btn btn-primary" disabled={!cur || busy} onClick={download} data-testid="daily-download">
            {busy ? t('dr.preparing') : t('dr.download')}
          </button>
        </div>
      </div>
      <div className="card-b">
        {info?.register && (
          <p className="muted" style={{ margin: '0 0 10px', fontSize: 12.5 }}>
            {t('dr.registerLine', { n: info.register.feeders, c: int(Number(info.register.consumers)), f: info.register.source_file || '—' })}
          </p>)}
        {err && <div className="lp-lock" role="alert">{err}</div>}
        {!cur && !err && <p className="muted">{t('dr.loading')}</p>}
        {cur && (<>
          {/* Summary block, as at the bottom of the client's sheet */}
          {!supply && s && (
            <table className="tbl" style={{ maxWidth: 560, marginBottom: 12 }} data-testid="daily-summary">
              <thead>
                <tr><th></th><th colSpan={2}>{t('dr.planned')}</th><th colSpan={2}>{t('dr.unplanned')}</th><th colSpan={2}>{t('dr.total')}</th></tr>
                <tr><th></th><th>SAIFI</th><th>SAIDI</th><th>SAIFI</th><th>SAIDI</th><th>SAIFI</th><th>SAIDI</th></tr>
              </thead>
              <tbody>
                <tr><td><b>Min</b></td><td>{s.min.planned.saifi}</td><td>{s.min.planned.saidi}</td><td>{s.min.unplanned.saifi}</td><td>{s.min.unplanned.saidi}</td><td>{s.min.total.saifi}</td><td>{s.min.total.saidi}</td></tr>
                <tr><td><b>Hrs.</b></td><td>{s.hrs.planned.saifi}</td><td>{s.hrs.planned.saidi}</td><td>{s.hrs.unplanned.saifi}</td><td>{s.hrs.unplanned.saidi}</td><td>{s.hrs.total.saifi}</td><td>{s.hrs.total.saidi}</td></tr>
              </tbody>
            </table>)}
          {supply && cur.supplyTotals && (
            <p style={{ margin: '0 0 12px' }} data-testid="daily-avg-supply"><b>{t('dr.avgSupply')}:</b> {cur.supplyTotals.avgText}</p>)}
          <p className="muted" style={{ margin: '0 0 8px', fontSize: 12.5 }}>
            {t('dr.counts', { n: cur.rows.length, o: withOutages, c: int(cur.totals.consumers) })}{' '}
            <label style={{ marginLeft: 10 }}><input type="checkbox" checked={onlyOutages} onChange={() => setOnlyOutages((v) => !v)} /> {t('dr.onlyOutages')}</label>
          </p>
          {cur.unmatched?.length > 0 && (
            <div className="lp-lock" role="note" data-testid="daily-unmatched">
              <span aria-hidden="true">⚠</span>
              <span>{t('dr.unmatched', { n: cur.unmatched.length })}{' '}
                {cur.unmatched.slice(0, 8).map((u) => `${u.id} (${u.feeder || '—'}${u.substation ? ', ' + u.substation : ''})`).join('; ')}
                {cur.unmatched.length > 8 ? ' …' : ''}</span>
            </div>)}
          <div style={{ overflow: 'auto', maxHeight: '60vh', border: '1px solid var(--line)', borderRadius: 10 }}>
            <table className="tbl" style={{ fontSize: 12, whiteSpace: 'nowrap' }} data-testid="daily-table">
              <thead>
                <tr>
                  <th colSpan={supply ? 9 : 8}></th>
                  <th colSpan={2}>PLANNED</th><th colSpan={2}>UNPLANNED</th>
                  <th rowSpan={2}>Total Number of Consumers</th>
                  <th colSpan={2}>Planned</th><th colSpan={2}>UnPlanned</th><th colSpan={2}>Total</th>
                  <th colSpan={2}>Planned</th><th colSpan={2}>UnPlanned</th><th colSpan={2}>Total</th>
                  {supply && <th rowSpan={2}>Supply Hrs hh;mm</th>}
                </tr>
                <tr>
                  <th>Sr.No.</th><th>CircleName</th><th>Division Name</th><th>Sub-division Name</th><th>Substation Name</th>
                  <th>Volt Level</th><th>Name Of Feeder</th>{supply && <th>Feeder Code</th>}<th>Feeder Type (U/R/M)</th>
                  <th>Outages Count</th><th>Duration (Seconds)</th><th>Outages Count</th><th>Duration (Seconds)</th>
                  <th>saifi</th><th>saidi hh;mm</th><th>saifi</th><th>saidi hh;mm</th><th>saifi</th><th>saidi hh;mm</th>
                  <th>Freq * consumer Count</th><th>Duration * consumer Count</th><th>Freq * consumer Count</th><th>Duration * consumer Count</th>
                  <th>Freq * consumer Count</th><th>Duration * consumer Count</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.srNo} className={r.total.saifi || r.total.saidi ? '' : 'row-ack'}>
                    <td>{r.srNo}</td><td>{r.circle}</td><td>{r.division}</td><td>{r.subdivision}</td><td>{r.substation}</td>
                    <td>{r.voltLevel}</td><td>{r.feeder}</td>{supply && <td className="mono">{r.feederCode || ''}</td>}<td>{r.feederType}</td>
                    <td>{r.planned.count}</td><td>{int(r.planned.seconds)}</td><td>{r.unplanned.count}</td><td>{int(r.unplanned.seconds)}</td>
                    <td>{int(r.consumers)}</td>
                    <td>{r.planned.saifi}</td><td>{r.planned.saidiText}</td><td>{r.unplanned.saifi}</td><td>{r.unplanned.saidiText}</td>
                    <td>{r.total.saifi}</td><td>{r.total.saidiText}</td>
                    <td>{int(r.weighted.plannedFreq)}</td><td>{n2(r.weighted.plannedDur)}</td><td>{int(r.weighted.unplannedFreq)}</td>
                    <td>{n2(r.weighted.unplannedDur)}</td><td>{int(r.weighted.totalFreq)}</td><td>{n2(r.weighted.totalDur)}</td>
                    {supply && <td>{r.supply?.text ?? ''}</td>}
                  </tr>))}
                {!rows.length && <tr><td colSpan={supply ? 28 : 26} className="empty">{t('dr.noRows')}</td></tr>}
              </tbody>
            </table>
          </div>
        </>)}
      </div>
    </div>
  );
}
