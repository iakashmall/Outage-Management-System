// What a CIM file changes: the totals (they are the filters) and the changes one by one, old value beside new value.
// The server filters and pages: a file can have 20,000 changes, the browser holds one page.
import { Fragment, useEffect, useRef, useState } from 'react';
import { cimApi } from '../lib/cimApi.js';
import { inp } from './SwitchingPlan.jsx';
import { locale, t, tOr, useT } from '../lib/i18n.js';
import {
  CHANGES, PAGE_SIZE, countOf, defaultType, fieldRows, formatValue, isEmpty, isFinal, offsetOfPage, oneSide, pageInfo, rawFieldName, totals, typeForChange, typesPresent,
} from '../lib/cimReview.js';

export const SIGN = { added: '+', changed: '≠', replaced: '⇄', removed: '−', clears_values: '∅', unchanged: '=' };
export const EDGE = { added: 'ok', changed: 'minor', replaced: 'major', removed: 'crit', clears_values: 'major', unchanged: 'neutral' };
export const fmtN = (n) => Number(n || 0).toLocaleString(locale());
const LONG = 140;      // characters of a value shown before "show the full value"
const MAX_LINES = 8;   // fields of one item shown before "show more"
const words = () => ({ yes: t('cim.v.yes'), no: t('cim.v.no'), open: t('cim.v.open'), closed: t('cim.v.closed'), points: (n) => t('cim.v.points', { n }), routeChanged: (n) => t('cim.v.routeChanged', { n }) });
const fieldLabel = (f) => rawFieldName(f) ?? tOr(`cim.fld.${f}`, f);

export default function CimChanges({ upload }) {
  useT();
  const { id, revision, summary } = upload;
  const [change, setChange] = useState('');           // '' | added | changed | replaced | removed | clears_values
  const [type, setType] = useState(() => defaultType(summary));
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState(null);             // { total, changes }
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(true);
  const [again, setAgain] = useState(0);
  const box = useRef(null);

  // Typing searches on the server after a short pause.
  useEffect(() => {
    if (text.trim() === q) return undefined;
    const x = setTimeout(() => { setQ(text.trim()); setOffset(0); }, 350);
    return () => clearTimeout(x);
  }, [text, q]);
  // A new comparison: keep the filters, but not a type that has nothing any more.
  const shownRevision = useRef(revision);
  useEffect(() => {
    if (shownRevision.current === revision) return;
    shownRevision.current = revision;
    setOffset(0);
    if (type && !countOf(summary, type, '')) setType(defaultType(summary));
  }, [revision]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let alive = true;
    setBusy(true);
    const clears = change === 'clears_values';
    cimApi.changes(id, { change: clears ? '' : change, clears, item_type: type, q, limit: PAGE_SIZE, offset })
      .then((out) => { if (alive) { setData(out); setError(null); if (box.current) box.current.scrollTop = 0; } })
      .catch((e) => { if (alive) setError(e); })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [id, revision, change, type, q, offset, again]);

  const sum = totals(summary);
  const pickType = (ty) => { setType(ty); setOffset(0); };
  const pick = (c) => {
    const next = c === change ? '' : c;
    setChange(next);
    // How many items of a type lose a value is not known per type: show all types.
    pickType(next === 'clears_values' ? '' : typeForChange(summary, next, type));
  };
  const reset = () => { setChange(''); pickType(''); setText(''); setQ(''); };
  const filtered = !!(change || type || q);
  const present = typesPresent(summary);
  const total = data?.total ?? 0;
  const p = pageInfo(total, offset);
  const itemsGone = data && !total && !q && isFinal(upload.status);

  return (
    <div className="card">
      <div className="card-h"><h3>{t('cim.totals')}</h3><span className="muted" style={{ fontSize: 12 }}>{t('cim.totalsHint')}</span></div>
      <div className="card-b">
        <div className="cim-tiles" role="group" aria-label={t('cim.totals')}>
          {[...CHANGES, 'clears_values'].map((c) => {
            const eq = countOf(summary, 'equipment', c);
            return (
              <button key={c} type="button" className={`stat cim-tile prio-${EDGE[c]} ${change === c ? 'on' : ''}`} aria-pressed={change === c} disabled={!sum[c]} onClick={() => pick(c)} data-tile={c}>
                <span className="stat-n">{fmtN(sum[c])}</span>
                <span className="stat-l"><span className="cim-sign" aria-hidden="true">{SIGN[c]}</span>{t(`cim.c.${c}`)}</span>
                <span className="cim-foot">{c === 'clears_values' ? t('cim.clearsFoot') : t('cim.split', { eq: fmtN(eq), other: fmtN(sum[c] - eq) })}</span>
              </button>
            );
          })}
          <div className="stat cim-tile prio-neutral">
            <span className="stat-n">{fmtN(sum.unchanged)}</span>
            <span className="stat-l"><span className="cim-sign" aria-hidden="true">{SIGN.unchanged}</span>{t('cim.c.unchanged')}</span>
            <span className="cim-foot">{t('cim.stays')}</span>
          </div>
        </div>

        <h4 className="cim-h4">{t('cim.list')}</h4>
        <div className="cim-filters">
          <div className="cim-pills" role="group" aria-label={t('cim.typeFilter')}>
            {[...present, ''].map((ty) => {
              const n = change === 'clears_values' ? null : countOf(summary, ty, change);
              return (
                <button key={ty || 'all'} type="button" className={`pill ${type === ty ? 'on' : ''}`} aria-pressed={type === ty} onClick={() => pickType(ty)} data-type={ty || 'all'}>
                  {t(`cim.t.${ty || 'all'}`)}{n != null && <span className="cim-n">{fmtN(n)}</span>}
                </button>
              );
            })}
          </div>
          <div className="cim-search">
            <input type="search" style={inp} value={text} maxLength={128} placeholder={t('cim.searchPh')} aria-label={t('cim.search')} onChange={(e) => setText(e.target.value)} />
          </div>
        </div>

        {error && (
          <div className="cim-box crit" role="alert">
            <span>{t('cim.changesFailed', { why: error.message })}</span>
            <button type="button" className="btn sm" onClick={() => setAgain((n) => n + 1)}>{t('cim.retry')}</button>
          </div>
        )}
        {!data && !error && <div className="empty">{t('cim.loading')}</div>}
        {data && total === 0 && !error && (
          <div className="empty" aria-busy={busy}>
            <span className="disp">{itemsGone ? t('cim.itemsGone') : t('cim.noMatch')}</span>
            {itemsGone ? t('cim.itemsGoneHint') : t('cim.noMatchHint')}
            {!itemsGone && filtered && <div style={{ marginTop: 10 }}><button type="button" className="btn sm" onClick={reset}>{t('cim.clearFilters')}</button></div>}
          </div>
        )}
        {data && total > 0 && (
          <>
            {/* data-tgate-rows: the table gate (lib/tableGate.js) steps row by row, also through rows without a button. */}
            <div className="cim-scroll" ref={box} role="region" tabIndex={0} aria-label={t('cim.list')} aria-busy={busy} data-tgate-rows="1" style={{ opacity: busy ? 0.55 : 1 }}>
              <table className="tbl cim-tbl">
                <thead><tr>{['item', 'change', 'field', 'now', 'after'].map((c) => <th key={c} scope="col" className={`c-${c}`}>{t(`cim.col.${c}`)}</th>)}</tr></thead>
                <tbody>{data.changes.map((c) => <ChangeRows key={c.id ?? `${c.item_type}:${c.mrid}`} c={c} />)}</tbody>
              </table>
            </div>
            <Pager p={p} total={total} busy={busy} onOffset={setOffset} />
          </>
        )}
      </div>
    </div>
  );
}

function Pager({ p, total, busy, onOffset }) {
  const [text, setText] = useState(String(p.page));
  useEffect(() => { setText(String(p.page)); }, [p.page]);
  const go = () => { const o = offsetOfPage(text, total); if (o == null) setText(String(p.page)); else { onOffset(o); setText(String(o / PAGE_SIZE + 1)); } };
  return (
    <div className="cim-pager">
      <span className="muted" role="status">{t('cim.range', { from: fmtN(p.from), to: fmtN(p.to), total: fmtN(total) })}</span>
      {p.pages > 1 && (
        <span className="cim-pages">
          <button type="button" className="btn sm" disabled={p.page <= 1 || busy} onClick={() => onOffset((p.page - 2) * PAGE_SIZE)}>{t('cim.prev')}</button>
          <label>{t('cim.page')} <input style={{ ...inp, width: 58, padding: '4px 6px', textAlign: 'center' }} inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') go(); }} onBlur={go} /> {t('cim.ofPages', { n: fmtN(p.pages) })}</label>
          <button type="button" className="btn sm" disabled={p.page >= p.pages || busy} onClick={() => onOffset(p.page * PAGE_SIZE)}>{t('cim.next')}</button>
        </span>
      )}
    </div>
  );
}

function Val({ field, value }) {
  const [open, setOpen] = useState(false);
  const s = formatValue(field, value, words(), locale());
  if (s.length <= LONG) return <span className="cim-val">{s}</span>;
  return (
    <span className="cim-val">{open ? s : `${s.slice(0, LONG)}…`}{' '}
      <button type="button" className="cim-link" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? 'cim.v.less' : 'cim.v.more')}</button>
    </span>
  );
}
const Empty = () => <span className="muted">{t('cim.v.empty')}</span>;
const Cleared = () => <span className="cim-cleared"><span aria-hidden="true">{SIGN.clears_values} </span>{t('cim.v.cleared')}</span>;
const ItemRef = ({ name, mrid }) => <span className="cim-val">{name && <><b>{name}</b><br /></>}<span className="mono">{mrid}</span></span>;
const Values = ({ list }) => (
  <dl className="cim-values">{list.map(({ field, value }) => <div key={field}><dt>{fieldLabel(field)}</dt><dd><Val field={field} value={value} /></dd></div>)}</dl>
);

// One item: one table row per changed field, with the item and the kind of change spanning them.
function ChangeRows({ c }) {
  const [open, setOpen] = useState(false);
  const newName = c.new_values?.name;
  const oldName = c.old_values?.name ?? (c.change === 'replaced' ? c.name : null);
  const toggle = (label) => <button type="button" className="cim-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('cim.showFewer') : label}</button>;

  let lines;
  if (c.change === 'added' || c.change === 'removed') {
    const all = oneSide(c.change === 'added' ? c.new_values : c.old_values);
    const main = all.filter(({ field }) => !['name', 'cim_class', 'path'].includes(field) && !field.startsWith('attrs.')).slice(0, 6);
    const shown = open ? all : main;
    const values = <>{shown.length > 0 && <Values list={shown} />}{all.length > main.length && toggle(t('cim.showAll', { n: all.length }))}</>;
    lines = [c.change === 'added'
      ? { field: '', now: <span className="muted">{t('cim.v.notThere')}</span>, after: values }
      : { field: '', now: values, after: <b className="cim-gone">{t('cim.v.removed')}</b> }];
  } else {
    const all = fieldRows(c);
    const diff = all.filter((r) => r.state !== 'same');
    const main = diff.slice(0, MAX_LINES);
    const hidden = (c.change === 'replaced' ? all.length : diff.length) - main.length;
    lines = (open ? (c.change === 'replaced' ? all : diff) : main).map((r) => ({
      field: fieldLabel(r.field), state: r.state,
      now: isEmpty(r.old) ? <Empty /> : <Val field={r.field} value={r.old} />,
      after: r.state === 'cleared' ? <Cleared /> : isEmpty(r.next) ? <Empty /> : <Val field={r.field} value={r.next} />,
    }));
    if (c.change === 'replaced') lines.unshift({ field: t('cim.fld.item'), now: <ItemRef name={oldName} mrid={c.mrid} />, after: <ItemRef name={newName} mrid={c.replaced_by_mrid} /> });
    if (!lines.length) lines.push({ field: '', now: '—', after: '—' });
    if (hidden > 0) lines.push({ toggle: toggle(t('cim.showSame', { n: hidden })) });
  }
  const span = lines.length;
  return lines.map((l, i) => (
    <tr key={l.toggle ? 'toggle' : i} className={`${i === 0 ? 'cim-first' : ''} ${l.state === 'cleared' ? 'cim-row-cleared' : ''}`}>
      {i === 0 && (
        <Fragment>
          <td rowSpan={span} className="cim-item">
            <b>{c.name || newName || c.mrid}</b>
            <span className="mono">{c.mrid}</span>
            <span className="muted">{[c.cim_class || t(`cim.t1.${c.item_type}`), c.feeder && c.item_type !== 'feeder' ? t('cim.ofFeeder', { f: c.feeder }) : null].filter(Boolean).join(' · ')}</span>
          </td>
          <td rowSpan={span}>
            <span className={`chip chip-${EDGE[c.change]}`}><span className="cim-sign" aria-hidden="true">{SIGN[c.change]}</span>{t(`cim.c.${c.change}`)}</span>
            {c.clears_values && <span className="chip cim-chip-clear"><span className="cim-sign" aria-hidden="true">{SIGN.clears_values}</span>{t('cim.c.clears_values')}</span>}
          </td>
        </Fragment>
      )}
      {l.toggle ? <td colSpan={3}>{l.toggle}</td> : (
        <>
          <td className="cim-field">{l.field}</td>
          <td className="cim-now" data-label={t('cim.col.now')}>{l.now}</td>
          <td className="cim-after" data-label={t('cim.col.after')}>{l.after}</td>
        </>
      )}
    </tr>
  ));
}
