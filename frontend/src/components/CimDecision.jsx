// The two decisions on a CIM file. Approving changes the live electrical network, so the dialog says in numbers what
// will happen, and what is lost needs its own tick. Both dialogs stay open on an ordinary error; the caller closes them
// on success and on a 409. The typed text belongs to the caller, so closing a dialog does not lose it.
import { useId, useRef, useState } from 'react';
import { Icon, useDialog } from '../lib/ui.jsx';
import { inp } from './SwitchingPlan.jsx';
import { t, tOr, useT } from '../lib/i18n.js';
import { MESSAGE_MAX, MESSAGE_MIN, approveBlock, countOf, decisionBlock, messageOk, needsConfirm, seriousWarnings, totals } from '../lib/cimReview.js';
import { EDGE, SIGN, fmtN } from './CimChanges.jsx';

function Drawer({ title, onClose, busy, children, footer, describedBy }) {
  const dlg = useRef(null);
  const close = () => { if (!busy) onClose(); };
  useDialog(dlg, close);
  return (
    <>
      {/* Mouse-only backdrop; keyboard users close via Escape or the Close button. */}
      <div className="drawer-mask" aria-hidden="true" onClick={close} />
      <aside ref={dlg} tabIndex={-1} className="drawer cim-drawer" role="dialog" aria-modal="true" aria-label={title} aria-describedby={describedBy}>
        <div className="drawer-h">
          <div style={{ fontFamily: 'var(--disp)', fontSize: 18, fontWeight: 600 }}>{title}</div>
          <button type="button" className="iconbtn" aria-label={t('cim.close')} onClick={close}><Icon name="x" size={16} /></button>
        </div>
        <div className="drawer-b">{children}</div>
        <div className="cim-drawer-f">{footer}</div>
      </aside>
    </>
  );
}

const fileOf = (u) => u.file_name || t('cim.unnamed');

export function ApproveDialog({ upload, mustReview, note, onNote, onSubmit, onClose }) {
  useT();
  const [ticked, setTicked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const uid = useId();
  const sum = totals(upload.summary);
  const tick = needsConfirm(upload.summary);
  const why = approveBlock(upload, mustReview);
  const { shown, more } = seriousWarnings(upload.warnings);
  const eq = (c) => fmtN(countOf(upload.summary, 'equipment', c));
  const lost = ['removed', 'replaced', 'clears_values'].filter((c) => sum[c]).map((c) => t(`cim.a.lost.${c}`, { n: fmtN(sum[c]) })).join(', ');
  const submit = async () => {
    setBusy(true); setError(null);
    const e = await onSubmit({ confirm: tick ? ticked : true, note: note.trim() });
    if (e) { setError(e); setBusy(false); }
  };
  return (
    <Drawer title={t('cim.a.title')} onClose={onClose} busy={busy} describedBy={`${uid}-what`} footer={<>
      {(why || (tick && !ticked)) && <div className="cim-why" id={`${uid}-why`}>{why ? t(`cim.why.${why}`) : t('cim.a.confirmNeeded')}</div>}
      <button type="button" className="btn primary" disabled={!!why || busy || (tick && !ticked)} aria-describedby={`${uid}-why`} onClick={submit} data-testid="cim-approve-submit">
        <Icon name="check" size={15} /> {busy ? t('cim.a.busy') : t('cim.a.submit')}
      </button>
      <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('cim.cancel')}</button>
    </>}>
      <div id={`${uid}-what`}>
        <p style={{ marginTop: 0 }}>{t('cim.a.lead', { file: fileOf(upload), region: tOr(`cim.region.${upload.region}`, upload.region) })}</p>
        <ul className="cim-what">
          {['added', 'changed', 'replaced', 'removed', 'clears_values', 'unchanged'].filter((c) => sum[c] || c === 'removed').map((c) => (
            <li key={c} className={sum[c] ? `e-${EDGE[c]}` : ''}>
              <span className="cim-sign" aria-hidden="true">{SIGN[c]}</span><b>{fmtN(sum[c])}</b><span>{t(`cim.a.${c}`)}</span>
            </li>
          ))}
        </ul>
      </div>
      <p className="muted" style={{ fontSize: 12.5 }}>{t('cim.a.wiring', { added: eq('added'), changed: eq('changed'), replaced: eq('replaced'), removed: eq('removed') })}</p>
      <p style={{ fontSize: 13 }}>{t(`cim.kindHint.${upload.kind}`)}</p>
      <p style={{ fontSize: 13 }}>{t('cim.a.together')} <b>{t('cim.a.undo')}</b></p>
      {shown.length > 0 && (
        <div className="cim-box high col" style={{ marginBottom: 14 }} data-testid="cim-approve-warnings">
          <b>{t('cim.a.warnings', { n: fmtN(shown.length + more) })}</b>
          <ul className="cim-notes" style={{ maxHeight: 'none' }}>
            {shown.map((w, i) => <li key={i}>{w}</li>)}
            {more > 0 && <li>{t('cim.a.moreWarnings', { n: fmtN(more) })}</li>}
          </ul>
        </div>
      )}
      {tick && (
        <label className="cim-tick">
          <input type="checkbox" checked={ticked} disabled={busy} onChange={(e) => setTicked(e.target.checked)} data-testid="cim-confirm" />
          <span>{t('cim.a.confirm', { list: lost })}</span>
        </label>
      )}
      <label style={{ display: 'block', marginTop: 14 }}>
        <div className="eyebrow" style={{ marginBottom: 5 }}>{t('cim.a.note')}</div>
        <textarea style={inp} rows={2} maxLength={MESSAGE_MAX} value={note} onChange={(e) => onNote(e.target.value)} />
      </label>
      {error && <div className="cim-box crit" role="alert">{error}</div>}
    </Drawer>
  );
}

export function RejectDialog({ upload, mustReview, message, onMessage, onSubmit, onClose }) {
  useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const uid = useId();
  const why = decisionBlock(upload, mustReview);
  const ok = messageOk(message);
  const submit = async () => {
    setBusy(true); setError(null);
    const e = await onSubmit({ status_message: message.trim() });
    if (e) { setError(e); setBusy(false); }
  };
  return (
    <Drawer title={t('cim.r.title')} onClose={onClose} busy={busy} footer={<>
      {(why || !ok) && <div className="cim-why" id={`${uid}-why`}>{why ? t(`cim.why.${why}`) : t('cim.r.short', { n: MESSAGE_MIN })}</div>}
      <button type="button" className="btn danger" disabled={!!why || !ok || busy} aria-describedby={`${uid}-why`} onClick={submit} data-testid="cim-reject-submit">{busy ? t('cim.r.busy') : t('cim.r.submit')}</button>
      <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('cim.cancel')}</button>
    </>}>
      <p style={{ marginTop: 0 }}>{t('cim.r.lead', { file: fileOf(upload) })}</p>
      <label style={{ display: 'block' }}>
        <div className="eyebrow" style={{ marginBottom: 5 }}>{t('cim.r.message')}</div>
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the dialog has one field, and it is what the user opened it for */}
        <textarea autoFocus required style={inp} rows={6} maxLength={MESSAGE_MAX} value={message} aria-describedby={`${uid}-hint`} onChange={(e) => onMessage(e.target.value)} data-testid="cim-reject-text" />
      </label>
      <div id={`${uid}-hint`} style={{ fontSize: 12.5, color: 'var(--ink-2)', marginTop: 4 }}>{t('cim.r.hint')}</div>
      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>{t('cim.r.count', { n: fmtN(message.trim().length), max: fmtN(MESSAGE_MAX) })}</div>
      {error && <div className="cim-box crit" role="alert">{error}</div>}
    </Drawer>
  );
}
