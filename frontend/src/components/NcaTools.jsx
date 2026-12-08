// Maps tab: network tracing (NCA) tools, the trace result card, the switches that need an operator's decision, the
// guided tour for first-time users, and the network part of the map key. NetworkMap.jsx owns the map and the state;
// everything here is presentation plus the decision form's own calls.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { useT } from '../lib/i18n.js';

export const TRACE_COLOR = { upstream: '#ea580c', downstream: '#7c3aed', section: '#0d9488', between: '#2563eb', feeder: '#16a34a' };
export const DECISION_COLOR = '#e11d48';
// line colours in the decision view: line 1 (the likely supply side) blue, the others distinct and never blue
export const LINE_COLORS = ['#2563eb', '#e11d48', '#d97706', '#16a34a', '#7c3aed', '#0891b2', '#c026d3', '#65a30d'];
const SWITCH_CLASSES = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse', 'Disconnector', 'Switch', 'Recloser', 'Sectionaliser', 'Jumper']);
export const isSwitchClass = (c) => SWITCH_CLASSES.has(c);
const realName = (n) => (n == null || ['', '0', '1'].includes(String(n).trim()) ? null : n);
const label = (x) => `${x.class || ''} ${realName(x.name) || x.mrid}`.trim();
const fmtDay = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

const Ico = ({ children }) => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{children}</svg>);
export const ICONS = {
  upstream: <Ico><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></Ico>,
  downstream: <Ico><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" /></Ico>,
  section: <Ico><rect x="3" y="8" width="18" height="8" rx="2" /><path d="M7 8v8M17 8v8" /></Ico>,
  between: <Ico><circle cx="5" cy="12" r="2.2" /><circle cx="19" cy="12" r="2.2" /><path d="M7.5 12h9" /></Ico>,
  feeder: <Ico><path d="M3 12h4l3-8 4 16 3-8h4" /></Ico>,
};

// ---------------------------------------------------------------- trace tools (in a device's card)
export function NcaTraceTools({ sel, isFeeder, busy, picking, onRun, whatIfOpen, onToggleWhatIf }) {
  const { t } = useT();
  const isSw = isSwitchClass(sel.cls);
  const actions = isFeeder ? [['feeder', t('nca.feeder'), t('nca.feederSub')]] : [
    ['upstream', t('nca.up'), t('nca.upSub')],
    ['downstream', t('nca.down'), isSw ? t('nca.downSwitchSub') : t('nca.downSub')],
    ['section', t('nca.section'), t('nca.sectionSub')],
    ['between', t('nca.between'), t('nca.betweenSub')],
    ...(sel.feeder ? [['feeder', t('nca.feeder'), t('nca.feederSub')]] : []),
  ];
  return (
    <div className="nca-tools" data-testid="nca-tools">
      <div className="nca-tools-h">{t('nca.toolsTitle')}</div>
      <div className="nca-tools-sub">{t('nca.toolsHint')}</div>
      {actions.map(([k, text, sub]) => (
        <button key={k} type="button" className={`nca-act ${picking && k === 'between' ? 'on' : ''}`} style={{ '--c': TRACE_COLOR[k] }}
          disabled={!!busy} aria-pressed={k === 'between' ? !!picking : undefined} onClick={() => onRun(k)} data-nca={k}>
          <span className="nca-act-i">{ICONS[k]}</span>
          <span className="nca-act-t"><b>{busy === k ? t('nca.running') : text}</b><small>{sub}</small></span>
        </button>))}
      {isSw && !isFeeder && (
        <label className={`nca-whatif ${whatIfOpen ? 'on' : ''}`} title={whatIfOpen ? t('nca.assumedOpen') : t('nca.whatIfHint')}>
          <input type="checkbox" checked={whatIfOpen} onChange={onToggleWhatIf} data-testid="nca-whatif" />
          <span>{t('nca.assumeOpen')}</span>
        </label>)}
    </div>);
}

// ---------------------------------------------------------------- trace result
function downloadCsv(name, rows) {
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const text = ['mrid,class,name,feeder,fed_from', ...rows.map((e) => [e.mrid, e.class, realName(e.name) || '', e.feeder || '', (e.sources || []).join(' ')].map(esc).join(','))].join('\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

export function summaryOf(t, kind, d) {
  const n = d.elements.length, tx = d.transformers.count;
  const note = (d.notes || []).join(' ');
  if (kind === 'upstream') {
    if (/no source/.test(note)) return t('nca.s.upstreamNone');
    return t('nca.s.upstream', { n: Math.max(0, n - 1), src: d.elements[n - 1]?.mrid, sw: d.switches_on_path.filter((m) => m !== d.from).length });
  }
  if (kind === 'downstream') {
    if (/not energised/.test(note)) return t('nca.s.notEnergised');
    return n ? t('nca.s.downstream', { tx, n }) : t('nca.s.downstreamNone');
  }
  if (kind === 'section') return t('nca.s.section', { n, sw: (d.boundary_switches || []).length, tx });
  if (kind === 'between') return n ? t('nca.s.between', { n, sw: d.switches_on_path.length }) : t('nca.s.betweenNone');
  return t('nca.s.feeder', { n, tx, off: (d.not_energised || []).length });
}

export function NcaResultCard({ trace, pending, whatIfCount, onZoom, onClear, onFly }) {
  const { t } = useT();
  const [open, setOpen] = useState(null);
  if (trace.error) {
    return (
      <div className="nca-res err" role="alert" data-testid="nca-result">
        <div>{/no live network/.test(trace.error) ? t('nca.unsupported') : t('nca.failed', { why: trace.error })}</div>
        <button type="button" className="src-btn" onClick={onClear}>{t('nca.clear')}</button>
      </div>);
  }
  const d = trace.data, kind = trace.kind, color = TRACE_COLOR[kind];
  const byMrid = new Map(d.elements.map((e) => [e.mrid, e]));
  const switches = kind === 'section' ? (d.boundary_switches || []) : d.switches_on_path;
  const pendingHere = new Set([...d.elements.map((e) => e.mrid), d.from, d.to].filter((m) => m && pending.has(m))).size;
  const stats = [[d.transformers.count, t('nca.k.tx')], [d.elements.length, t('nca.k.elements')], [switches.length, t('nca.k.switches')]];
  if (d.substation_transformers.count) stats.push([d.substation_transformers.count, t('nca.k.subTx')]);
  const list = (key, title, ids) => ids.length > 0 && (
    <details className="nca-list" open={open === key} onToggle={(e) => setOpen(e.currentTarget.open ? key : null)}>
      <summary>{title}</summary>
      <ul>{ids.slice(0, 300).map((m) => { const e = byMrid.get(m) || { mrid: m }; return (
        <li key={m}><button type="button" className="nca-li" onClick={() => onFly(m)} title={t('nca.flyTo')}>
          <span>{realName(e.name) || m}</span><span className="mono">{m}</span></button></li>); })}
      {ids.length > 300 && <li className="nca-more">+ {ids.length - 300}</li>}</ul>
    </details>);
  return (
    <div className="nca-res" style={{ '--c': color }} data-testid="nca-result" data-kind={kind}>
      <div className="nca-res-h"><span className="nca-act-i">{ICONS[kind]}</span><h4>{t(`nca.t.${kind}`)}</h4></div>
      <p className="nca-res-s" data-testid="nca-summary">{summaryOf(t, kind, d)}</p>
      <div className="nca-stats">{stats.map(([v, k]) => <div key={k}><b>{Number(v).toLocaleString()}</b><span>{k}</span></div>)}</div>
      {d.sources_reaching?.length > 0 && <div className="nca-kv"><span>{t('nca.k.sources')}</span><span className="mono">{d.sources_reaching.join(', ')}</span></div>}
      {whatIfCount > 0 && <div className="nca-warn sim">{t('nca.warnWhatIf', { n: whatIfCount })}</div>}
      {pendingHere > 0 && <div className="nca-warn">{t('nca.warnPending', { n: pendingHere })}</div>}
      {d.geometry?.truncated && <div className="nca-note">{t('nca.noGeometry')}</div>}
      {list('tx', t('nca.listTx', { n: d.transformers.count }), d.transformers.list)}
      {list('sw', t('nca.listSw', { n: switches.length }), switches)}
      <div className="nca-res-b">
        <button type="button" className="src-btn primary" onClick={onZoom}>{t('nca.zoom')}</button>
        <button type="button" className="src-btn" onClick={() => downloadCsv(`trace-${kind}-${d.from}.csv`, d.elements)}>{t('nca.csv')}</button>
        <button type="button" className="src-btn" onClick={onClear} data-testid="nca-clear">{t('nca.clear')}</button>
      </div>
    </div>);
}

// ---------------------------------------------------------------- switches that need a decision (panel section)
const statusKey = (s) => `nca.st.${s}`;
export function NcaPanel({ data, onOpen, openMrid }) {
  const { t } = useT();
  const row = (s) => (
    <li key={s.mrid}>
      <button type="button" className={`nca-sw ${openMrid === s.mrid ? 'on' : ''}`} data-status={s.status} data-mrid={s.mrid} onClick={() => onOpen(s)}>
        <span className={`nca-badge b-${s.status}`}>{t(statusKey(s.status))}</span>
        <span className="nca-sw-n">{label(s)}</span>
        <span className="nca-sw-m mono">{s.mrid}{s.feeder ? ` · ${s.feeder}` : ''}</span>
      </button>
    </li>);
  return (
    <div className="nca-panel" data-testid="nca-panel">
      <p className="nca-intro">{t('nca.intro')}</p>
      <div className="nca-subh">{t('nca.decTitle')} {data && <span className="lp-count">{data.counts.pending}</span>}</div>
      {!data && <div className="lp-sub">{t('nca.loading')}</div>}
      {data && <>
        <p className="nca-intro sm">{t('nca.decIntro')}</p>
        {data.pending.length ? <ul className="nca-sws">{data.pending.map(row)}</ul> : <div className="lp-sub" data-testid="nca-none">{t('nca.decNone')}</div>}
        {data.decided.length > 0 && <details className="nca-list"><summary>{t('nca.decDone', { n: data.decided.length })}</summary><ul className="nca-sws">{data.decided.map(row)}</ul></details>}
        {data.obsolete.length > 0 && <details className="nca-list"><summary>{t('nca.decObsolete', { n: data.obsolete.length })}</summary>
          <p className="nca-intro sm">{t('nca.decObsoleteHint')}</p><ul className="nca-sws">{data.obsolete.map(row)}</ul></details>}
      </>}
    </div>);
}

// ---------------------------------------------------------------- one switch's decision form (detail panel)
export function SwitchDecision({ sw, region, canDecide, onDone, onShow }) {
  const { t } = useT();
  const initial = () => new Set((sw.decision?.downstream || []).filter((m) => sw.lines.some((l) => l.mrid === m)));
  const [pick, setPick] = useState(initial);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  useEffect(() => { setPick(initial()); setReason(''); setMsg(null); }, [sw.mrid, sw.status]); // eslint-disable-line react-hooks/exhaustive-deps
  const ok = pick.size >= 1 && pick.size < sw.lines.length && reason.trim().length > 0;
  const why = sw.status === 'tie' ? t('nca.decWhyTie') : sw.status === 'stale' ? t('nca.decWhyStale') : t('nca.decWhy');
  const save = async () => {
    setBusy(true); setMsg(null);
    try { await api.ncaDecide({ region, switch: sw.mrid, downstream: [...pick], reason: reason.trim() }); setMsg({ ok: true, text: t('nca.decSaved') }); onDone(); }
    catch (e) { setMsg({ ok: false, text: e.status === 403 ? t('nca.decLock') : e.data?.message || e.message }); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    setBusy(true); setMsg(null);
    try { await api.ncaClearDecision({ region, switch: sw.mrid, reason: reason.trim() }); setMsg({ ok: true, text: t('nca.decCleared') }); onDone(); }
    catch (e) { setMsg({ ok: false, text: e.status === 403 ? t('nca.decLock') : e.data?.message || e.message }); }
    finally { setBusy(false); }
  };
  const canClear = !!sw.decision && sw.status !== 'ambiguous' && sw.status !== 'tie';
  return (
    <div className="nca-dec" data-testid="nca-decision" data-mrid={sw.mrid}>
      <span className={`nca-badge b-${sw.status}`}>{t(statusKey(sw.status))}</span>
      <p className="nca-dec-why">{why}</p>
      {sw.decision && sw.status !== 'ambiguous' && sw.status !== 'tie' && (
        <p className="nca-note">{t('nca.decBy', { who: sw.decision.decidedBy, at: fmtDay(sw.decision.decidedAt), reason: sw.decision.reason })}</p>)}
      {sw.status !== 'obsolete' && <>
        <p className="nca-dec-ask"><b>{t('nca.decAsk')}</b></p>
        <ul className="nca-lines">
          {sw.lines.map((l, i) => {
            const id = `nca-line-${sw.mrid}-${i}`;
            return (
              <li key={l.mrid}>
                <input id={id} type="checkbox" checked={pick.has(l.mrid)} disabled={!canDecide || busy}
                  onChange={() => setPick((p) => { const n = new Set(p); if (n.has(l.mrid)) n.delete(l.mrid); else n.add(l.mrid); return n; })} />
                <label htmlFor={id}>
                  <span className="nca-line-n" style={{ background: LINE_COLORS[i % LINE_COLORS.length] }}>{i + 1}</span>
                  <span className="nca-line-t">{realName(l.name) || t('nca.decLine', { n: i + 1 })}<small className="mono">{l.mrid}{l.feeder ? ` · ${l.feeder}` : ''}</small>
                    {sw.likelyUpstream?.mrid === l.mrid && <em>{t('nca.decLikely')}</em>}
                    {sw.status === 'stale' && sw.decision?.downstream?.includes(l.mrid) && <em className="prev">{t('nca.decPrev')}</em>}</span>
                </label>
              </li>);
          })}
        </ul>
      </>}
      <button type="button" className="src-btn" onClick={onShow}>{t('nca.decShow')}</button>
      {!canDecide && <div className="lp-lock" role="note"><span aria-hidden="true">🔒</span><span>{t('nca.decLock')}</span></div>}
      {canDecide && <>
        <label className="nca-field"><span>{sw.status === 'obsolete' ? t('nca.decClearReason') : t('nca.decReason')}</span>
          <input className="src-field" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('nca.decReasonPh')} data-testid="nca-reason" /></label>
        <div className="nca-quick">{['nca.decQuick1', 'nca.decQuick2', 'nca.decQuick3'].map((k) => <button key={k} type="button" className="nm-mini" onClick={() => setReason(t(k))}>{t(k)}</button>)}</div>
        {sw.status !== 'obsolete' && pick.size > 0 && pick.size >= sw.lines.length && <div className="nca-warn">{t('nca.decNeedLine')}</div>}
        <div className="nca-res-b">
          {sw.status !== 'obsolete' && <button type="button" className="src-btn primary" disabled={!ok || busy} onClick={save} data-testid="nca-save">{busy ? t('nca.decSaving') : t('nca.decSave')}</button>}
          {canClear && <button type="button" className="src-btn" disabled={busy || !reason.trim()} onClick={clear} data-testid="nca-clear-decision">{t('nca.decClear')}</button>}
        </div>
      </>}
      {msg && <div className={`nca-msg ${msg.ok ? 'ok' : 'err'}`} role={msg.ok ? 'status' : 'alert'}>{msg.text}</div>}
    </div>);
}

// ---------------------------------------------------------------- guided tour
// steps: [{ sel: CSS selector or null (centred), title, body }]. Esc closes, arrow keys move.
export function MapTour({ steps, onClose }) {
  const { t } = useT();
  const [i, setI] = useState(0);
  const [rect, setRect] = useState(null);
  const cardRef = useRef(null);
  const step = steps[i];
  useLayoutEffect(() => {
    const measure = () => {
      const el = step.sel ? document.querySelector(step.sel) : null;
      const r = el?.getBoundingClientRect();
      setRect(r && r.width > 0 && r.height > 0 ? { top: r.top, left: r.left, width: r.width, height: r.height } : null);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [i]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { cardRef.current?.focus(); }, [i]);
  useEffect(() => {
    const k = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') setI((x) => Math.min(x + 1, steps.length - 1));
      else if (e.key === 'ArrowLeft') setI((x) => Math.max(x - 1, 0));
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [steps.length, onClose]);
  const pad = 6, W = 340;
  const vw = window.innerWidth, vh = window.innerHeight;
  let pos = { left: (vw - W) / 2, top: Math.max(24, vh / 2 - 120) };
  if (rect) {
    const big = rect.width > vw * 0.5 && rect.height > vh * 0.5; // the map itself: card in its centre
    if (big) pos = { left: rect.left + rect.width / 2 - W / 2, top: rect.top + rect.height / 2 - 100 };
    else if (rect.left + rect.width + W + 24 < vw) pos = { left: rect.left + rect.width + 16, top: Math.min(Math.max(12, rect.top), vh - 260) };
    else pos = { left: Math.min(Math.max(12, rect.left), vw - W - 12), top: Math.min(rect.top + rect.height + 14, vh - 260) };
  }
  const last = i === steps.length - 1;
  return (
    <div className="tour" role="presentation">
      {rect ? <div className="tour-hole" style={{ top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 }} />
        : <div className="tour-dim" />}
      <div className="tour-card" role="dialog" aria-modal="true" aria-labelledby="tour-t" aria-describedby="tour-b" tabIndex={-1} ref={cardRef}
        style={{ left: pos.left, top: pos.top, width: W }} data-testid="map-tour" data-step={i + 1}>
        <div className="tour-step">{t('tour.step', { i: i + 1, n: steps.length })}</div>
        <h3 id="tour-t">{step.title}</h3>
        <p id="tour-b">{step.body}</p>
        <div className="tour-dots" aria-hidden="true">{steps.map((_, k) => <span key={k} className={k === i ? 'on' : ''} />)}</div>
        <div className="tour-b">
          {!last && <button type="button" className="tour-skip" onClick={onClose}>{t('tour.skip')}</button>}
          <span className="tour-sp" />
          {i > 0 && <button type="button" className="src-btn" onClick={() => setI(i - 1)}>{t('tour.back')}</button>}
          <button type="button" className="src-btn primary" data-testid="tour-next" onClick={() => (last ? onClose() : setI(i + 1))}>{last ? t('tour.done') : t('tour.next')}</button>
        </div>
      </div>
    </div>);
}

// ---------------------------------------------------------------- the network part of the map key
export function NetworkKey() {
  const { t } = useT();
  const row = (sw, text) => <span className="lp-krow">{sw} {text}</span>;
  const line = (style) => <span className="key-line" style={style} aria-hidden="true" />;
  const dot = (c, r = 5) => <span className="key-dot" style={{ background: c, width: r * 2, height: r * 2 }} aria-hidden="true" />;
  return (<>
    <div className="lp-kt">{t('key.network')}</div>
    <div className="lp-kgrid key-net">
      {row(line({ background: 'linear-gradient(90deg,#3b82f6 0 33%,#0fb39d 33% 66%,#e0742b 66%)' }), t('key.line'))}
      {row(line({ background: 'repeating-linear-gradient(90deg,#8b5cf6 0 6px,transparent 6px 10px)' }), t('key.ug'))}
      {row(line({ background: '#111827', height: 5 }), t('key.busbar'))}
      {row(<span className="mk-ss-d key-ss" aria-hidden="true" />, t('key.ss'))}
      {row(dot('#3b82f6', 4), t('key.tx'))}
      {row(dot('#7c3aed', 5), t('key.sw'))}
      {row(dot('#ea8a12', 3.5), t('key.fuse'))}
      {row(line({ background: '#9ca3af' }), t('key.off'))}
    </div>
    <div className="lp-kt">{t('key.traces')}</div>
    <div className="lp-kgrid key-net">
      {Object.entries(TRACE_COLOR).map(([k, c]) => <span key={k} className="lp-krow">{line({ background: c, height: 5 })} {t(`nca.t.${k}`)}</span>)}
      {row(<span className="mk-origin key-mk" aria-hidden="true" />, t('key.origin'))}
      {row(<span className="mk-bound key-mk" aria-hidden="true" />, t('key.swMark'))}
      {row(<span className="mk-decide key-mk" aria-hidden="true">?</span>, t('key.decision'))}
    </div>
  </>);
}
