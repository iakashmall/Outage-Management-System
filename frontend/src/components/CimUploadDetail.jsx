// One CIM file for the approver: its state, what stands in the way, what it changes, and the decision. The approver
// decides on the comparison on screen: `seen` is its revision and goes with every decision. When another comparison
// replaces it, the screen says so and waits until the approver has looked again.
import { useCallback, useEffect, useRef, useState } from 'react';
import { cimApi } from '../lib/cimApi.js';
import { Icon, hhmm, toast } from '../lib/ui.jsx';
import { when } from './SwitchingPlan.jsx';
import { locale, t, tOr, useT } from '../lib/i18n.js';
import { STATUS_CHIP, approveBlock, comparisonReplaced, decisionBlock, fmtBytes, isFinal, noteText, pollMs, statusMessageKey, totalChanges } from '../lib/cimReview.js';
import CimChanges from './CimChanges.jsx';
import { ApproveDialog, RejectDialog } from './CimDecision.jsx';

export const statusText = (u) => { const k = statusMessageKey(u); return k ? t(k.key, k.vars) : u.status_message; };
export const CimStatus = ({ status }) => <span className={`chip ${STATUS_CHIP[status] || 'chip-muted'}`}>{t(`cim.st.${status}`)}</span>;
export const LoadError = ({ error, onRetry }) => (
  <div className="cim-box crit" role="alert">
    <span><b>{t('cim.loadFailed')}</b><br />{error.message}</span>
    <button type="button" className="btn sm" onClick={onRetry}>{t('cim.retry')}</button>
  </div>
);
const TONE = { waiting: '', checking: '', approved: '', no_changes: '', pending_approval: 'high', applied: 'ok', rejected: 'crit', refused: 'crit', failed: 'crit' };

// Runs fn every `ms` while the tab is visible, and at once when the user comes back to it.
export function usePoll(fn, ms) {
  const f = useRef(fn);
  f.current = fn;
  useEffect(() => {
    const run = () => { if (!document.hidden) f.current(); };
    const x = setInterval(run, ms);
    document.addEventListener('visibilitychange', run);
    return () => { clearInterval(x); document.removeEventListener('visibilitychange', run); };
  }, [ms]);
}

export default function CimUploadDetail({ id, onChanged, onApproved, onBack }) {
  useT();
  const [data, setData] = useState(null);        // { upload, history }
  const [error, setError] = useState(null);      // the last refresh failed; older data stays on screen
  const [loadedAt, setLoadedAt] = useState(null);
  const [seen, setSeen] = useState(0);
  const [dialog, setDialog] = useState(null);    // null | 'approve' | 'reject'
  const [note, setNote] = useState('');
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState(null);    // { title, text, now, status } after a 409
  const [busy, setBusy] = useState(null);        // null | 'recheck' | 'file'
  const seq = useRef(0);
  const statusRef = useRef(null);
  const backRef = useRef(null);
  // In a narrow window the list, and the focused file in it, is hidden now: go on from the button that leads back.
  const loaded = !!data;
  useEffect(() => { if (backRef.current?.offsetParent) backRef.current.focus({ preventScroll: true }); }, [loaded]);

  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const out = await cimApi.get(id);
      if (n !== seq.current) return null;        // a newer request, or a decision, overtook this one
      setData(out); setError(null); setLoadedAt(new Date().toISOString());
      setSeen((s) => s || out.upload.revision);
      return out.upload;
    } catch (e) {
      if (n === seq.current) setError(e);
      return null;
    }
  }, [id]);
  useEffect(() => { load(); return () => { seq.current += 1; }; }, [load]);
  const upload = data?.upload;
  usePoll(load, pollMs(upload?.status));

  if (!upload) {
    return (
      <div className="card"><div className="card-b">
        <button type="button" className="btn sm cim-back" ref={backRef} onClick={onBack}>‹ {t('cim.back')}</button>
        {error ? <LoadError error={error} onRetry={load} /> : <div className="empty">{t('cim.loading')}</div>}
      </div></div>
    );
  }

  const u = upload;
  const mustReview = u.status === 'pending_approval' && comparisonReplaced(seen, u.revision);
  const file = u.file_name || t('cim.unnamed');
  const whyNot = approveBlock(u, mustReview);
  const noDecision = decisionBlock(u, mustReview);
  const blockers = u.blockers || [], warnings = u.warnings || [];

  const took = (row) => {
    seq.current += 1;                            // a poll sent before the decision must not bring the old state back
    setData((d) => ({ ...d, upload: { ...d.upload, ...row } }));
    setNotice(null); setDialog(null);
    load(); onChanged();
    requestAnimationFrame(() => statusRef.current?.focus());
  };
  // 409: somebody else was faster, or the live network changed. Show the state as it is now, and the server's words.
  const conflict = async (e, title) => {
    setDialog(null);
    const now = await load();
    onChanged();
    const status = now && t(`cim.st.${now.status}`);
    const other = !!now?.decided_at && now.decided_at !== u.decided_at;
    setNotice({ title, text: e.message, status: now?.status, now: now && (other ? t('cim.conflictOther', { who: now.decided_by, when: when(now.decided_at), status }) : t('cim.conflictNow', { status })) });
  };
  // Returns the text the dialog shows when it stays open.
  const decide = async (call, done) => {
    try { const row = await call(); took(row); toast(done); return null; }
    catch (e) {
      if (e.status === 409) { await conflict(e, t('cim.conflict')); return null; }
      if (e.status) return e.message;
      load(); onChanged();
      return t('cim.noAnswer');
    }
  };
  const approve = (body) => decide(async () => { const row = await cimApi.approve(id, { revision: seen, ...body }); onApproved(id, file); return row; }, t('cim.a.done'));
  const reject = (body) => decide(() => cimApi.reject(id, { revision: seen, ...body }), t('cim.r.done'));
  const recheck = async () => {
    setBusy('recheck');
    try { took(await cimApi.recheck(id)); toast(t('cim.recheckDone')); }
    catch (e) { if (e.status === 409) await conflict(e, t('cim.conflictRecheck')); else toast(e.message, 'err', 9000); }
    finally { setBusy(null); }
  };
  const downloadFile = async () => {
    setBusy('file');
    try { await cimApi.file(id, u.file_name); } catch (e) { toast(e.message, 'err', 9000); } finally { setBusy(null); }
  };

  return (
    <div className="cim-detail">
      <div className="card">
        <div className="card-h cim-head">
          <div style={{ minWidth: 0 }}>
            <button type="button" className="btn sm cim-back" ref={backRef} onClick={onBack}>‹ {t('cim.back')}</button>
            <h3 className="cim-title">{file}</h3>
            <div className="muted" style={{ fontSize: 12.5 }}>{tOr(`cim.region.${u.region}`, u.region)} · {t(`cim.kind.${u.kind}`)} · {u.key_name || u.key_id} · {when(u.received_at)}</div>
          </div>
          <CimStatus status={u.status} />
        </div>
        <div className="card-b" style={{ display: 'grid', gap: 12 }}>
          {error && <div className="cim-box high" role="status"><span>{t('cim.detailFailed', { t: hhmm(loadedAt) })}</span><button type="button" className="btn sm" onClick={load}>{t('cim.retry')}</button></div>}
          {notice && (
            <div className="cim-box crit" role="alert" data-testid="cim-notice">
              <span><b>{notice.title}</b><br />{notice.text}{notice.now && notice.status === u.status && <><br />{notice.now}</>}</span>
              <button type="button" className="btn sm" onClick={() => setNotice(null)}>{t('cim.dismiss')}</button>
            </div>
          )}
          {mustReview && (
            <div className="cim-box high" role="alert" data-testid="cim-review">
              <span><b>{t('cim.reviewTitle')}</b><br />{t('cim.reviewBody', { n: u.revision })}</span>
              <button type="button" className="btn sm" onClick={() => { setSeen(u.revision); setNotice(null); requestAnimationFrame(() => statusRef.current?.focus()); }}>{t('cim.reviewSeen')}</button>
            </div>
          )}

          <div className={`cim-status ${TONE[u.status] || ''}`} ref={statusRef} tabIndex={-1} role="status" data-testid="cim-status">{statusText(u)}</div>

          <div>
            <div className="cim-actions">
              <button type="button" className="btn primary" disabled={!!whyNot} aria-describedby={whyNot ? 'cim-whynot' : undefined} onClick={() => setDialog('approve')} data-testid="cim-approve"><Icon name="check" size={15} /> {t('cim.approve')}</button>
              <button type="button" className="btn danger" disabled={!!noDecision} aria-describedby={noDecision ? 'cim-whynot' : undefined} onClick={() => setDialog('reject')} data-testid="cim-reject">{t('cim.reject')}</button>
              <button type="button" className="btn" disabled={u.status !== 'pending_approval' || !!busy} title={t('cim.recheckTitle')} onClick={recheck} data-testid="cim-recheck">{t('cim.recheck')}</button>
              <button type="button" className="btn" disabled={busy === 'file'} onClick={downloadFile} data-testid="cim-file">{busy === 'file' ? t('cim.downloading') : t('cim.download')}</button>
            </div>
            {whyNot && <div className="cim-why" id="cim-whynot" data-testid="cim-whynot">{t(`cim.why.${whyNot}`)}</div>}
          </div>

          {blockers.length > 0 && (
            <div className="cim-box crit col" data-testid="cim-blockers">
              <b>{t('cim.blockersTitle', { n: blockers.length })}</b>
              <ul className="cim-notes">{blockers.map((b, i) => <li key={i}>{b?.mrid && <b className="mono">{b.mrid}</b>} {noteText(b)}</li>)}</ul>
              <span style={{ fontSize: 12.5 }}>{t('cim.blockersBody')}</span>
            </div>
          )}
          {warnings.length > 0 && (
            <div className="cim-box high col" data-testid="cim-warnings">
              <b>{t('cim.warningsTitle', { n: warnings.length })}</b>
              <ul className="cim-notes">{warnings.map((w, i) => <li key={i}>{noteText(w)}</li>)}</ul>
            </div>
          )}
        </div>
      </div>

      {u.revision > 0 && totalChanges(u.summary) > 0 && <CimChanges upload={u} />}
      <div className="cim-two">
        <Facts u={u} />
        <div className="card">
          <div className="card-h"><h3>{t('cim.history')}</h3></div>
          <div className="card-b">
            {!data.history?.length ? <div className="muted">{t('cim.historyNone')}</div> : (
              <ol className="timeline">
                {data.history.map((h, i) => (
                  <li key={h.id ?? i}>
                    <span className="node" aria-hidden="true" />
                    <div className="k">{t(`cim.st.${h.new_status}`)}</div>
                    <div className="n">{statusText({ status: h.new_status, status_message: h.status_message })}</div>
                    <div className="t">{t('cim.by', { when: when(h.changed_at), who: h.changed_by })}</div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      </div>

      {dialog === 'approve' && <ApproveDialog upload={u} mustReview={mustReview} note={note} onNote={setNote} onSubmit={approve} onClose={() => setDialog(null)} />}
      {dialog === 'reject' && <RejectDialog upload={u} mustReview={mustReview} message={message} onMessage={setMessage} onSubmit={reject} onClose={() => setDialog(null)} />}
    </div>
  );
}

function Facts({ u }) {
  const removals = u.removals || [], replacements = Object.entries(u.replacements || {});
  const rows = [
    ['region', tOr(`cim.region.${u.region}`, u.region)], ['kind', t(`cim.kind.${u.kind}`)],
    ['key', <>{u.key_name} <span className="mono">{u.key_id}</span></>], ['received', when(u.received_at)],
    u.checked_at && ['checked', when(u.checked_at)], ['size', fmtBytes(u.bytes, locale())],
    u.substation && ['substation', <span className="mono">{u.substation}</span>], u.scope && ['scope', <span className="mono">{u.scope}</span>],
    u.revision > 0 && ['revision', u.revision],
    u.decided_at && ['decided', t('cim.by', { when: when(u.decided_at), who: u.decided_by })], u.decision_note && ['note', u.decision_note],
    u.applied_at && isFinal(u.status) && ['applied', when(u.applied_at)],
    ['sha256', <span className="mono">{u.sha256}</span>], ['id', <span className="mono">{u.id}</span>],
  ].filter(Boolean);
  return (
    <div className="card">
      <div className="card-h"><h3>{t('cim.facts')}</h3></div>
      <div className="card-b">
        <p className="muted" style={{ margin: '0 0 8px', fontSize: 12.5 }}>{t(`cim.kindHint.${u.kind}`)}</p>
        <dl className="cim-facts">{rows.map(([k, v]) => <div className="kv-row" key={k}><dt className="k">{t(`cim.k.${k}`)}</dt><dd className="v">{v}</dd></div>)}</dl>
        {removals.length > 0 && <details className="cim-asked"><summary>{t('cim.askedRemove', { n: removals.length })}</summary><ul className="cim-notes mono">{removals.map((m) => <li key={m}>{m}</li>)}</ul></details>}
        {replacements.length > 0 && <details className="cim-asked"><summary>{t('cim.askedReplace', { n: replacements.length })}</summary><ul className="cim-notes mono">{replacements.map(([o, n]) => <li key={o}>{o} → {n}</li>)}</ul></details>}
      </div>
    </div>
  );
}
