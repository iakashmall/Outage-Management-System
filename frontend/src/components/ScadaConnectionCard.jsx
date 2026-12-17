import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { tOr } from '../lib/i18n.js';

// Admin -> SCADA connection: live state of each OPC UA link (backend/config/opcua.json),
// refreshed every 5 s from GET /api/scada/links. Lets a connection test be watched on
// screen: connect, tags subscribed, values arriving, bad quality, reconnects, errors.
const ago = (iso, now) => {
  if (!iso) return '-';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s ago`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min ago`;
};
const inS = (iso, now) => (iso ? `in ${Math.max(0, Math.round((Date.parse(iso) - now) / 1000))} s` : '-');

export default function ScadaConnectionCard() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    let alive = true;
    const load = () => api.scadaLinks().then((s) => { if (alive) { setData(s); setErr(null); setNow(Date.now()); } })
      .catch((e) => alive && setErr(e.message || String(e)));
    load();
    const id = setInterval(load, 5000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { alive = false; clearInterval(id); clearInterval(tick); };
  }, []);
  const links = data?.opcua?.links || [];
  const mode = data?.opcua?.mode, active = data?.opcua?.activeServer, me = data?.opcua?.server;
  return (
    <div className="card" style={{ marginTop: 16 }} data-testid="scada-connection-card">
      <div className="card-h">
        <h3>{tOr('adm.scadaTitle', 'SCADA connection (OPC UA)')}</h3>
        <span className="eyebrow">{tOr('adm.scadaRefresh', 'live, every 5 s')}</span>
      </div>
      {err && <p className="scada-err">{tOr('adm.scadaLoadErr', 'Could not read the link status')}: {err}</p>}
      {data && mode && mode !== 'single' && (
        <p className="muted" data-testid="scada-link-where" style={{ padding: '10px 14px 0', margin: 0 }}>
          {mode === 'active'
            ? `${tOr('adm.scadaActive', 'This server holds the SCADA link')} (${me}). ${tOr('adm.scadaActiveNote', 'Another app server takes over if this one stops.')}`
            : active
              ? `${tOr('adm.scadaStandby', 'The SCADA link runs on')} ${active}. ${tOr('adm.scadaStandbyNote', 'This server')} (${me}) ${tOr('adm.scadaStandbyNote2', 'is standby and takes over if that one stops.')}`
              : `${tOr('adm.scadaStandbyNone', 'This server')} (${me}) ${tOr('adm.scadaStandbyNone2', 'is standby for the SCADA link, and no active server is reporting. It takes over within about a minute if none holds the link.')}`}
        </p>
      )}
      {data && !links.length && mode !== 'standby' && (
        <p className="muted" style={{ padding: '10px 14px', margin: 0 }}>
          {tOr('adm.scadaNone', 'No OPC UA feed configured (backend/config/opcua.json).')}
        </p>
      )}
      {links.map((l) => {
        const stale = l.connected && l.lastValueAt && now - Date.parse(l.lastValueAt) > 120000;
        const state = l.connected ? (stale ? 'No values for 2 min' : 'Connected') : (l.nextRetryAt ? 'Reconnecting' : 'Not connected');
        const ev = l.events || {}, tel = l.telemetry || {};
        const cells = [
          ['Status', state, l.connected && !stale ? 'ok' : 'bad'],
          ['Connected since', l.connected ? `${new Date(l.since).toLocaleString()} (${ago(l.since, now)})` : '-'],
          ['Endpoint', l.endpoint],
          ['Security', `${l.securityMode || '-'}${l.securityPolicy ? ` / ${l.securityPolicy}` : ''}`],
          ['Tags subscribed', `${l.tags} breakers, ${l.analogs} analogs`],
          ['Last value received', ago(l.lastValueAt, now), stale ? 'bad' : ''],
          ['Last breaker event', l.lastEvent ? `${l.lastEvent.tag || ''} ${l.lastEvent.event || ''} (${ago(l.lastEvent.at || l.lastEvent.ts, now)})` : '-'],
          ['Feeder samples', `${l.samplesWritten ?? 0} written, last ${ago(l.lastSampleAt, now)}${l.telemetryMs ? `, every ${Math.round(l.telemetryMs / 1000)} s` : ''}`],
          ['Bad-quality tags', String(l.badQualityTags ?? 0), l.badQualityTags ? 'bad' : ''],
          ['Unknown values', String(l.unknownValues ?? 0), l.unknownValues ? 'bad' : ''],
          ['Events waiting to store', String(ev.pending ?? 0), ev.pending ? 'bad' : ''],
          ['Samples waiting to store', String(tel.pending ?? 0), tel.pending ? 'bad' : ''],
          ['Reconnects', String(l.reconnects ?? 0)],
          ['Next retry', l.connected ? '-' : inS(l.nextRetryAt, now)],
        ];
        return (
          <div key={l.name} style={{ borderTop: '1px solid var(--line)' }}>
            <div style={{ padding: '10px 14px 0', fontWeight: 700 }}>{l.name}</div>
            <div className="scada-grid">
              {cells.map(([k, v, cls]) => (
                <div key={k}><span className="k">{k}</span><span className={`v ${cls || ''}`}>{v}</span></div>
              ))}
            </div>
            {!l.connected && l.error && <p className="scada-err">{tOr('adm.scadaLastErr', 'Last error')}: {l.error}</p>}
          </div>
        );
      })}
    </div>
  );
}
