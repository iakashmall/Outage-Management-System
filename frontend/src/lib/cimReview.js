// Rules of the CIM approval screen, without React or network calls so `node --test` can check them:
// when a file may be approved, which items the table starts with, and how old and new values are paired.

export const PAGE_SIZE = 100;
export const LIST_PAGE = 50;
export const MESSAGE_MIN = 3;
export const MESSAGE_MAX = 1000;

// The server's order. Nodes and terminals are the wiring between equipment: thousands per file, last on purpose.
export const ITEM_TYPES = ['equipment', 'feeder', 'substation', 'usage_point', 'connectivity_node', 'terminal'];
export const CHANGES = ['added', 'changed', 'replaced', 'removed'];

export const STATUS_CHIP = {
  waiting: 'chip-muted', checking: 'chip-minor', pending_approval: 'chip-major', approved: 'chip-minor', applied: 'chip-ok',
  no_changes: 'chip-muted', rejected: 'chip-crit', refused: 'chip-crit', failed: 'chip-crit',
};
const FINAL = ['refused', 'failed', 'no_changes', 'rejected', 'applied'];
export const isFinal = (status) => FINAL.includes(status);
// The worker is busy with the file: look again soon. Everything else changes only when somebody decides.
export const pollMs = (status) => (['waiting', 'checking', 'approved'].includes(status) ? 3000 : 10000);

const num = (v) => Number(v) || 0;
export const totals = (summary) => Object.fromEntries([...CHANGES, 'unchanged', 'clears_values'].map((k) => [k, num(summary?.[k])]));
export const totalChanges = (summary) => CHANGES.reduce((n, c) => n + num(summary?.[c]), 0);
// Removed, replaced or emptied: data that exists today is lost, so the approver confirms it separately (the server insists too).
export const needsConfirm = (summary) => num(summary?.removed) + num(summary?.replaced) + num(summary?.clears_values) > 0;

// Items of one type ('' = all) with one kind of change ('' = any).
export function countOf(summary, type, change) {
  const s = type ? summary?.by_type?.[type] : summary;
  return change ? num(s?.[change]) : CHANGES.reduce((n, c) => n + num(s?.[c]), 0);
}
export const typesPresent = (summary) => ITEM_TYPES.filter((ty) => countOf(summary, ty, '') > 0);
// The table opens on the equipment; on the first type that has changes when the equipment has none.
export const defaultType = (summary) => typesPresent(summary)[0] || '';
// A filter for a change that the shown type does not have moves to a type that has it, never to an empty table.
export function typeForChange(summary, change, type) {
  if (!change || !type || countOf(summary, type, change) > 0) return type;
  return ITEM_TYPES.find((ty) => countOf(summary, ty, change) > 0) || '';
}

// Why a decision is not possible now: null, or a key under 'cim.why.'.
export function decisionBlock(upload, mustReview) {
  if (upload.status !== 'pending_approval') return `status.${upload.status}`;
  if (mustReview) return 'review';
  return null;
}
export function approveBlock(upload, mustReview) {
  const why = decisionBlock(upload, mustReview);
  if (why) return why;
  if (upload.blockers?.length) return 'blocked';
  if (upload.current === false) return 'notCurrent';
  return null;
}
export const messageOk = (text) => { const n = String(text || '').trim().length; return n >= MESSAGE_MIN && n <= MESSAGE_MAX; };

// The comparison on screen was replaced by another one (a recheck, or the live network changed). The first comparison
// of a file (0 -> 1) replaces nothing.
export const comparisonReplaced = (seenRevision, revision) => num(seenRevision) > 0 && num(revision) !== num(seenRevision);

// ---- values ----
export const isEmpty = (v) => v === null || v === undefined || v === '';
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// Most useful first; raw attributes of the file (attrs.*) last.
const FIELD_ORDER = ['name', 'code', 'cim_class', 'asset_class', 'kind', 'feeder', 'substation', 'rated_voltage_v', 'secondary_voltage_v', 'rated_s', 'length_m', 'underground',
  'normal_open', 'phase_code', 'consumer_type', 'location', 'path', 'service_location', 'equipment', 'connectivity_node', 'sequence_number', 'equipment_not_defined_yet', 'connectivity_node_not_defined_yet'];
// A terminal that waited for an item and is now connected to it: empty afterwards, but nothing is lost.
const WAITING_FOR = ['equipment_not_defined_yet', 'connectivity_node_not_defined_yet'];
const rank = (f) => { const i = FIELD_ORDER.indexOf(f); return i >= 0 ? i : f.startsWith('attrs.') ? 200 : 100; };
const sortFields = (list) => list.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

// One line per field: { field, old, next, state }, state = cleared | set | changed | same.
export function fieldRows(change) {
  const o = change.old_values || {}, n = change.new_values || {};
  return sortFields([...new Set([...Object.keys(o), ...Object.keys(n)])]).map((field) => {
    const old = o[field], next = n[field];
    const state = isEmpty(old) && isEmpty(next) ? 'same' : isEmpty(next) ? (WAITING_FOR.includes(field) ? 'changed' : 'cleared') : isEmpty(old) ? 'set' : same(old, next) ? 'same' : 'changed';
    return { field, old, next, state };
  }).filter((r) => !(isEmpty(r.old) && isEmpty(r.next)));
}
// An added or a removed item has one side only: its filled values, in the same order.
export const oneSide = (values) => sortFields(Object.keys(values || {}).filter((k) => !isEmpty(values[k]))).map((field) => ({ field, value: values[field] }));

const UNIT = { rated_voltage_v: 'V', secondary_voltage_v: 'V', length_m: 'm' };
// words: { yes, no, open, closed, points(n), routeChanged(n) } in the user's language; locale for the digits.
export function formatValue(field, v, words, locale = 'en-IN') {
  if (isEmpty(v)) return '';
  if (typeof v === 'boolean') return field === 'normal_open' ? (v ? words.open : words.closed) : v ? words.yes : words.no;
  if (typeof v === 'number') {
    const s = v.toLocaleString(locale, { maximumFractionDigits: 6 });
    return UNIT[field] ? `${s} ${UNIT[field]}` : s;
  }
  if (typeof v === 'object') {
    if (typeof v.points === 'number') { // a line route: { points, changed?, coordinates: [[lat, lon], ...] }
      const at = (v.coordinates || []).map((p) => p.join(', ')).join('; ');
      return (v.changed ? words.routeChanged : words.points)(v.points.toLocaleString(locale)) + (at && `: ${at}`);
    }
    if (typeof v.resource === 'string' && Object.keys(v).length === 1) return v.resource;
    return JSON.stringify(v);
  }
  return String(v);
}
// 'attrs.cim:Conductor.length' -> 'Conductor.length'; null for a field with a translated label.
export const rawFieldName = (field) => (field.startsWith('attrs.') ? field.slice(6).replace(/(^|\.)[a-z]+:/gi, '$1') : null);

export function pageInfo(total, offset, limit = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(pages, Math.floor(offset / limit) + 1);
  return { page, pages, from: total ? (page - 1) * limit + 1 : 0, to: Math.min(total, page * limit) };
}
// What was typed in the page box -> an offset inside the list, or null when it is not a page number.
export function offsetOfPage(text, total, limit = PAGE_SIZE) {
  const n = Number(String(text).trim());
  if (!Number.isInteger(n) || n < 1) return null;
  return (Math.min(n, pageInfo(total, 0, limit).pages) - 1) * limit;
}

export function fmtBytes(n, locale = 'en-IN') {
  const f = (v, d) => v.toLocaleString(locale, { maximumFractionDigits: d });
  if (n >= 1048576) return `${f(n / 1048576, 1)} MB`;
  return n >= 1024 ? `${f(n / 1024, 0)} KB` : `${f(num(n), 0)} B`;
}

// The server's fixed status messages are English; the screen shows them in the user's language. Anything else (an
// importer's refusal, the approver's own words) is shown as it is.
const STANDARD = {
  'File received. Waiting to be checked.': 'waiting',
  'The file is being compared with the live network.': 'checking',
  'Checked. Waiting for approval.': 'pending_approval',
  'Checked. The live network already matches this file; there is nothing to apply.': 'no_changes',
  'Approved. The changes are being applied.': 'approved',
  'Applied to the live network.': 'applied',
  'Waiting to be compared again with the live network.': 'recheck',
  'The live network changed after the comparison; the file is being compared again.': 'networkChanged',
  'The stored copy of the file is damaged; it is being checked again.': 'damaged',
  'The comparison gives another result than the approved one; the file is being compared again.': 'otherResult',
  'The check was interrupted; the file is waiting to be checked again.': 'interrupted',
  'The file could not be checked because of a server problem.': 'checkFailed',
  'The file takes too long to check.': 'tooLong',
  'The changes could not be applied because of a server problem (tried 3 times). Nothing was changed.': 'applyFailed',
};
export function statusMessageKey({ status, status_message: text }) {
  if (!text || status === 'rejected') return null; // the approver's own words
  if (STANDARD[text]) return { key: `cim.msg.${STANDARD[text]}` };
  const m = /^Checked, but it cannot be approved yet: (\d+) item\(s\) are still in use\.$/.exec(text);
  return m ? { key: 'cim.msg.blocked', vars: { n: m[1] } } : null;
}

// Warnings and blockers are strings or { mrid, message }.
export const noteText = (w) => (typeof w === 'string' ? w : w?.message || JSON.stringify(w));
// What the approve dialog repeats: the warnings about the live network. The importer's routine ones, which every real
// file has, start with "check:"; they stay on the page behind the dialog.
export function seriousWarnings(warnings, max = 10) {
  const all = (warnings || []).map(noteText).filter((w) => !w.startsWith('check:'));
  return { shown: all.slice(0, max), more: Math.max(0, all.length - max) };
}

// Pages of the list, fetched together, as one list (an upload can move from one page to the next in between).
export function mergePages(pages) {
  const seen = new Set();
  return pages.flatMap((p) => p.uploads || []).filter((u) => !seen.has(u.id) && seen.add(u.id));
}
