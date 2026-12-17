import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { Icon, timeAgo, useLiveRefresh } from '../lib/ui.jsx';
import { useT } from '../lib/i18n.js';
import FeederRatingsCard from '../components/FeederRatingsCard.jsx';
import FeederManagersCard from '../components/FeederManagersCard.jsx';
import UptimeCard from '../components/UptimeCard.jsx';
import ScadaConnectionCard from '../components/ScadaConnectionCard.jsx';
import CimImportCard from '../components/CimImportCard.jsx';

export default function Admin() {
  const { t } = useT();
  const [audit, setAudit] = useState([]);

  const load = () => api.audit().then(setAudit);
  useEffect(() => { load(); }, []);
  useLiveRefresh(['oms.incident.created', 'oms.incident.updated', 'scada.alarm.acked', 'crew.job.updated'], load);

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">{t('adm.eyebrow')}</div>
          <h2>{t('adm.title')}</h2>
          <p>{t('adm.intro')}</p>
        </div>
      </div>

      <ScadaConnectionCard />
      <CimImportCard />
      <UptimeCard />
      <FeederManagersCard />
      <FeederRatingsCard />

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-h"><h3>{t('adm.audit')}</h3><span className="eyebrow">{t('adm.nEntries', { n: audit.length })}</span></div>
        <div className="card-b" style={{ padding: 0 }}>
          <table className="tbl">
            <thead><tr><th>{t('adm.time')}</th><th>{t('adm.actor')}</th><th>{t('adm.action')}</th><th>{t('adm.target')}</th></tr></thead>
            <tbody>
              {audit.map((a) => (
                <tr key={a.id}>
                  <td className="muted">{timeAgo(a.ts)}</td>
                  <td><Icon name="user" size={13} /> {a.actor}</td>
                  <td><span className="chip chip-soft">{a.action}</span></td>
                  <td className="mono">{a.target}</td>
                </tr>
              ))}
              {!audit.length && <tr><td colSpan={4} className="empty">{t('adm.noAudit')}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
