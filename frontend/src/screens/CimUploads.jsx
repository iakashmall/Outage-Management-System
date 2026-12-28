// CIM approvals: files the GIS team sent through the CIM upload API. A file changes the live network only after it is
// approved here. The list on the left refreshes by itself without touching the selected file, the scroll position or
// typed text; the file itself is components/CimUploadDetail.jsx. API: docs/CIM_UPLOAD_API.md.
import { useCallback, useEffect, useRef, useState } from 'react';
import { cimApi } from '../lib/cimApi.js';
import { quiet } from '../lib/errorReport.js';
import { hhmm, timeAgo, toast } from '../lib/ui.jsx';
import { when } from '../components/SwitchingPlan.jsx';
import { t, tOr, useT } from '../lib/i18n.js';
import { LIST_PAGE, mergePages, totalChanges, totals } from '../lib/cimReview.js';
import CimUploadDetail, { CimStatus, LoadError, statusText, usePoll } from '../components/CimUploadDetail.jsx';
import { EDGE, SIGN, fmtN } from '../components/CimChanges.jsx';

export default function CimUploads() {
  useT();
  const [filter, setFilter] = useState('open');   // open | done | all
  const [pages, setPages] = useState(1);
  const [data, setData] = useState(null);         // { filter, uploads, total, pending }
  const [error, setError] = useState(null);
  const [loadedAt, setLoadedAt] = useState(null);
  const [sel, setSel] = useState(null);
  const seq = useRef(0);
  const wrap = useRef(null);

  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const got = await Promise.all(Array.from({ length: pages }, (_, i) => cimApi.list({ status: filter, limit: LIST_PAGE, offset: i * LIST_PAGE })));
      if (n !== seq.current) return;
      setData({ filter, uploads: mergePages(got), total: got[0].total, pending: got[0].pending });
      setError(null); setLoadedAt(new Date().toISOString());
    } catch (e) { if (n === seq.current) setError(e); }
  }, [filter, pages]);
  useEffect(() => { load(); return () => { seq.current += 1; }; }, [load]);
  usePoll(load, 10000);

  // Files this user approved: followed until they are applied or sent back, also after another file is selected.
  const following = useRef(new Map());
  usePoll(() => {
    for (const [id, file] of following.current) {
      cimApi.get(id).then(({ upload: u }) => {
        if (u.status === 'approved' || !following.current.delete(id)) return;
        if (u.status === 'applied') toast(t('cim.applied', { file }), 'ok', 8000);
        else toast(t('cim.notApplied', { file, why: statusText(u) }), 'err', 9000);
        load();
      }).catch(quiet('cim-follow'));
    }
  }, 3000);

  const list = data?.filter === filter ? data : null;
  // A file opens at its top, also when the previous one was scrolled down.
  const select = (id) => { setSel(id); if (id !== sel) wrap.current?.closest('main')?.scrollTo(0, 0); };
  const back = () => { const id = sel; setSel(null); requestAnimationFrame(() => wrap.current?.querySelector(`[data-upload="${id}"]`)?.focus()); };

  return (
    <div className={`cim-wrap ${sel ? 'has-sel' : ''}`} ref={wrap}>
      <div className="card cim-list">
        <div className="card-h" style={{ flexWrap: 'wrap' }}>
          <div>
            <h3>{t('cim.title')}</h3>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>{t('cim.intro')}</div>
          </div>
          <div className="cim-listbar">
            <div className="seg" role="group" aria-label={t('cim.filter')}>
              {['open', 'done', 'all'].map((f) => <button key={f} type="button" className={filter === f ? 'on' : ''} aria-pressed={filter === f} onClick={() => { setFilter(f); setPages(1); }}>{t(`cim.f.${f}`)}</button>)}
            </div>
            {data && <span className={`chip ${data.pending ? 'chip-major' : 'chip-muted'}`} role="status">{data.pending ? t('cim.pendingN', { n: fmtN(data.pending) }) : t('cim.pendingNone')}</span>}
          </div>
        </div>
        <div className="cim-items">
          {error && !list && <LoadError error={error} onRetry={load} />}
          {error && list && <div className="cim-box high" role="status"><span>{t('cim.listFailed', { t: hhmm(loadedAt) })}</span><button type="button" className="btn sm" onClick={load}>{t('cim.retry')}</button></div>}
          {!list && !error && <div className="empty">{t('cim.loading')}</div>}
          {list && !list.uploads.length && <div className="empty"><span className="disp">{t(`cim.none.${filter}`)}</span>{filter === 'open' && t('cim.none.openHint')}</div>}
          {list?.uploads.length > 0 && <ul>{list.uploads.map((u) => <li key={u.id}><Item u={u} on={sel === u.id} onOpen={() => select(u.id)} /></li>)}</ul>}
          {list && list.uploads.length < list.total && <button type="button" className="btn sm" style={{ justifySelf: 'center' }} onClick={() => setPages((n) => n + 1)}>{t('cim.more', { n: fmtN(list.uploads.length), total: fmtN(list.total) })}</button>}
        </div>
      </div>
      {sel ? <CimUploadDetail key={sel} id={sel} onChanged={load} onApproved={(id, file) => following.current.set(id, file)} onBack={back} />
        : <div className="card cim-none"><div className="card-b empty"><span className="disp">{t('cim.select')}</span>{t('cim.selectHint')}</div></div>}
    </div>
  );
}

function Item({ u, on, onOpen }) {
  const s = totals(u.summary);
  const has = totalChanges(u.summary) > 0;
  return (
    <button type="button" className={`cim-card ${on ? 'on' : ''}`} aria-current={on || undefined} onClick={onOpen} data-upload={u.id} data-status={u.status}>
      <span className="cim-card-h"><b>{u.file_name || t('cim.unnamed')}</b><CimStatus status={u.status} /></span>
      <span className="muted">{tOr(`cim.region.${u.region}`, u.region)} · {t(`cim.kind.${u.kind}`)} · {u.key_name || u.key_id}</span>
      <span className="muted" title={when(u.received_at)}>{when(u.received_at)} ({timeAgo(u.received_at)})</span>
      {has && (
        <span className="cim-counts">
          <span className="sr-only">{t('cim.listCounts', { added: s.added, changed: s.changed, replaced: s.replaced, removed: s.removed, clears: s.clears_values })}</span>
          {['added', 'changed', 'replaced', 'removed', 'clears_values'].filter((c) => s[c]).map((c) => <span key={c} aria-hidden="true" title={t(`cim.c.${c}`)} className={`e-${EDGE[c]}`}><span className="cim-sign">{SIGN[c]}</span>{fmtN(s[c])}</span>)}
        </span>
      )}
      <span className="cim-msg">{statusText(u)}</span>
    </button>
  );
}
