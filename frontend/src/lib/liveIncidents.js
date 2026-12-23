// One live incident list for the whole app (Dashboard, Incidents, Dispatch, Map,
// TCS, the header search).
//
// Before: every screen downloaded the whole list on mount AND again on every
// oms.incident.* event. In a storm that is (events per second) x (open screens)
// full downloads -- the load the storm-size test (2 Dec 2026) showed the server
// cannot carry. Now:
//   - the list is fetched once and shared;
//   - oms.incident.created / .updated carry the full incident row: it is applied
//     in place (upsert by id), no download;
//   - updates are applied in one batch at most every FLUSH_MS, so a storm does
//     not re-render the screen hundreds of times a second;
//   - a full resync happens on (re)connect, when an event looks incomplete, and
//     every RESYNC_MS as a safety net (the server answers 304 when unchanged).
import { useEffect, useState } from 'react';
import { api, socket } from './api.js';
import { quiet } from './errorReport.js';
import { applyUpdates, isFullRow } from './liveCore.js';

const FLUSH_MS = 500;
const RESYNC_MS = 60000;

let list = [];           // newest first, like the server
let loaded = false;
let loading = null;
let pending = new Map(); // id -> row, waiting for the next flush
const pendingSeq = new Map(); // id -> sequence number of its latest event
let seq = 0;
let flushTimer = null;
let resyncTimer = null;
const listeners = new Set();

const emit = () => { for (const l of listeners) l(list); };

export function resync() {
  if (loading) return loading;
  const startSeq = seq;
  loading = api.incidents()
    .then((rows) => {
      list = Array.isArray(rows) ? rows : [];
      loaded = true;
      // Events from before this download are in it; events that arrived during it may not be: keep those.
      for (const id of [...pending.keys()]) if (pendingSeq.get(id) <= startSeq) { pending.delete(id); pendingSeq.delete(id); }
      emit();
      if (pending.size && !flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
    })
    .catch(quiet('live-incidents.load'))
    .finally(() => { loading = null; });
  return loading;
}

function flush() {
  flushTimer = null;
  if (!loaded || !pending.size) return; // before the first load: kept, applied after it

  list = applyUpdates(list, pending);
  pending = new Map();
  pendingSeq.clear();
  emit();
}

function onIncident(row) {
  // A full row has these; anything less, fetch the truth instead of guessing.
  if (!isFullRow(row)) { if (loaded) resync(); return; }
  pending.set(row.id, row);
  pendingSeq.set(row.id, ++seq);
  if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
}

let started = false;
function start() {
  if (started) return;
  started = true;
  socket.on('oms.incident.created', onIncident);
  socket.on('oms.incident.updated', onIncident);
  socket.on('connect', () => { if (loaded) resync(); }); // events may have been missed while away
  resyncTimer = setInterval(() => { if (listeners.size) resync(); }, RESYNC_MS);
  resync();
}

// The shared live list; re-renders when it changes.
export function useLiveIncidents() {
  const [rows, setRows] = useState(list);
  useEffect(() => {
    start();
    listeners.add(setRows);
    setRows(list);
    return () => { listeners.delete(setRows); };
  }, []);
  return rows;
}

// Test hook.
export const _liveIncidents = { get list() { return list; }, flush, onIncident, reset: () => { list = []; loaded = false; pending.clear(); pendingSeq.clear(); } };
