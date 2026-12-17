import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

// Admin -> Network data (CIM): upload one substation file, see what it will change (a dry run in the worker),
// import it, and see the history. Plan: docs/CIM_IMPORT_SCREEN_PLAN.md. Backend: routes/networkCim.js.
const BUSY = new Set(['checking', 'importing']);
const STATUS = {
  checking: ['Checking the file...', ''],
  ready: ['Checked: ready to import', 'ok'],
  refused: ['Refused: nothing was written', 'bad'],
  skipped: ['Already imported', ''],
  failed: ['Failed: nothing was written', 'bad'],
  importing: ['Importing...', ''],
  imported: ['Imported', 'ok'],
};
const fmtTime = (t) => (t ? new Date(t).toLocaleString() : '-');
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const subName = (p) => (p?.substations?.length ? p.substations.map((s) => s.name || s.mrid || s).join(', ') : p?.scope || '-');

function CountsTable({ preview }) {
  const c = preview.counts || {}, b = preview.before || {};
  const rows = [
    ['Substations', b.substations, c.substations],
    ['Feeders', b.feeders, c.feeders],
    ['Equipment (breakers, switches, fuses, transformers, lines)', b.equipment, c.equipment],
    ['Connection points (terminals)', b.terminals, c.terminals],
    ['Connectivity nodes', b.nodes, c.nodes ?? c.connectivityNodes],
    ['Usage points (customers)', b.usagePoints, c.usagePoints],
  ];
  return (
    <table className="tbl" style={{ marginTop: 8 }}>
      <thead><tr><th>Item</th><th>Now in OMS</th><th>In this file</th></tr></thead>
      <tbody>
        {rows.map(([k, before, after]) => (
          <tr key={k}><td>{k}</td><td className="mono">{preview.kind === 'new' ? '-' : (before ?? '-')}</td><td className="mono">{after ?? '-'}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function UploadDetail({ u, onImport, busy }) {
  const [label, tone] = STATUS[u.status] || [u.status, ''];
  const p = u.preview;
  return (
    <div style={{ padding: '10px 14px', borderTop: '1px solid var(--line)' }} data-testid="cim-upload-detail">
      <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <b>{u.file_name}</b>
        <span className="muted">{u.region} · {mb(u.size_bytes)} · uploaded by {u.uploaded_by}, {fmtTime(u.uploaded_at)}</span>
        <span className={`v ${tone}`} style={{ fontWeight: 600, color: tone === 'ok' ? 'var(--live)' : tone === 'bad' ? 'var(--crit)' : undefined }}>
          {label}{BUSY.has(u.status) ? ' (this can take up to a minute)' : ''}
        </span>
      </div>
      {u.error && <p className="scada-err" style={{ margin: '8px 0 0' }}>{u.error}</p>}
      {p && u.status !== 'skipped' && (
        <>
          <p style={{ margin: '10px 0 0' }}>
            <b>{p.kind === 'replace' ? 'Replaces' : 'Adds'}</b> substation <b>{subName(p)}</b>
            {p.kind === 'replace' && p.previous && <> (now from {p.previous.file_name}, imported {fmtTime(p.previous.imported_at)})</>}.
            {p.deleted != null && p.kind === 'replace' && <> Rows removed because they are not in the new file: <b className="mono">{typeof p.deleted === 'object' ? Object.values(p.deleted).reduce((a, n) => a + (Number(n) || 0), 0) : p.deleted}</b>.</>}
          </p>
          <CountsTable preview={p} />
          {p.warnings?.length > 0 && (
            <details style={{ marginTop: 8 }} open={p.warnings.length <= 3}>
              <summary>{p.warnings.length} warning{p.warnings.length > 1 ? 's' : ''} (the import is still allowed)</summary>
              <ul style={{ margin: '6px 0 0 18px' }}>{p.warnings.slice(0, 50).map((w, i) => <li key={i}>{String(w)}</li>)}</ul>
            </details>
          )}
        </>
      )}
      {u.status === 'imported' && u.result && !u.result.recovered && (
        <p style={{ margin: '8px 0 0' }}>Import {u.result.runId} by {u.imported_by}, {fmtTime(u.imported_at)}. The Map shows the new version; feeder names used by SCADA and complaints were refreshed.</p>
      )}
      {u.status === 'ready' && (
        <div style={{ marginTop: 10 }}>
          <button className="btn primary" disabled={busy} onClick={() => onImport(u)} data-testid="cim-import-btn">
            Import {subName(p)}
          </button>
          <span className="muted" style={{ marginLeft: 10 }}>Take a database backup first if this replaces a substation (undo comes in a later release).</span>
        </div>
      )}
    </div>
  );
}

export default function CimImportCard() {
  const [regions, setRegions] = useState([]);
  const [region, setRegion] = useState('');
  const [file, setFile] = useState(null);
  const [uploads, setUploads] = useState([]);
  const [current, setCurrent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const fileRef = useRef(null);

  const loadList = () => api.cimUploads().then((d) => setUploads(d.uploads)).catch((e) => setErr(e.message));
  useEffect(() => {
    api.cimRegions().then((d) => { setRegions(d.regions); setRegion((r) => r || d.regions[0] || ''); }).catch((e) => setErr(e.message));
    loadList();
  }, []);
  // Follow the upload being checked or imported until the worker is done.
  useEffect(() => {
    if (!current || !BUSY.has(current.status)) return undefined;
    const id = setInterval(() => api.cimUpload(current.id).then((d) => {
      setCurrent(d.upload);
      if (!BUSY.has(d.upload.status)) loadList();
    }).catch(() => {}), 2000);
    return () => clearInterval(id);
  }, [current?.id, current?.status]);

  const upload = async () => {
    if (!file || !region) return;
    setBusy(true); setErr(null);
    try {
      const d = await api.uploadCim(region, file);
      setCurrent(d.upload); setFile(null);
      if (fileRef.current) fileRef.current.value = '';
      loadList();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const doImport = async (u) => {
    const what = `${u.preview?.kind === 'replace' ? 'Replace' : 'Add'} substation ${subName(u.preview)} in ${u.region} from ${u.file_name}?`;
    if (!window.confirm(what)) return;
    setBusy(true); setErr(null);
    try { const d = await api.cimImport(u.id); setCurrent(d.upload); loadList(); } catch (e) { setErr(e.data?.message || e.message); } finally { setBusy(false); }
  };

  return (
    <div className="card" style={{ marginTop: 16 }} data-testid="cim-import-card">
      <div className="card-h">
        <h3>Network data (CIM): import a substation file</h3>
        <span className="eyebrow">one file per substation, from GIS</span>
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '12px 14px' }}>
        <label>Region{' '}
          <select value={region} onChange={(e) => setRegion(e.target.value)} aria-label="Region">
            {regions.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
        <input ref={fileRef} type="file" accept=".xml,application/xml,text/xml" onChange={(e) => setFile(e.target.files?.[0] || null)} aria-label="CIM file" />
        <button className="btn primary" disabled={!file || !region || busy} onClick={upload}>Upload and check</button>
        <span className="muted">Nothing is written until you press Import after the check.</span>
      </div>
      {err && <p className="scada-err">{err}</p>}
      {current && <UploadDetail u={current} onImport={doImport} busy={busy} />}
      <div style={{ padding: '6px 14px 12px', borderTop: '1px solid var(--line)' }}>
        <div style={{ fontWeight: 700, margin: '6px 0' }}>History</div>
        {!uploads.length ? <p className="muted" style={{ margin: 0 }}>No files uploaded yet.</p> : (
          <table className="tbl">
            <thead><tr><th>Uploaded</th><th>File</th><th>Region</th><th>Substation</th><th>Status</th><th>By</th><th>Imported</th><th /></tr></thead>
            <tbody>
              {uploads.map((u) => (
                <tr key={u.id}>
                  <td>{fmtTime(u.uploaded_at)}</td>
                  <td>{u.file_name}{!u.file_kept && <span className="muted"> (file not kept)</span>}</td>
                  <td>{u.region}</td>
                  <td>{u.preview ? subName(u.preview) : (u.scope || '-')}</td>
                  <td>{(STATUS[u.status] || [u.status])[0]}</td>
                  <td>{u.uploaded_by}</td>
                  <td>{u.imported_at ? `${fmtTime(u.imported_at)} by ${u.imported_by}` : '-'}</td>
                  <td><button className="btn sm" onClick={() => setCurrent(u)}>Details</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
