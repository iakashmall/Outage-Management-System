// src/components/PlannedOutagePanel.js
// OMS-01: the planned-outage part of a job — switching steps in order (own
// steps actionable, control-room steps read-only), and the work permit.
// Shown in JobDetail only for planned jobs; fault jobs never render it.
//
// What the crew sees is the SERVER's state. A step done with no signal is
// stored by safetyStore.js and shown as NOT SENT (never green) until the
// server acknowledges it; nothing after it unlocks meanwhile. Permit
// request/return need a connection: there is no offline version.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { getPlannedOutage, requestPermit, withdrawPermit, returnPermit, sendCrewReport, newReportId } from '../lib/api';
import { recordConfirmation, pendingConfirmations, flushSafety, discardRejected } from '../lib/safetyStore';
import { stepUiState, isUnreachable } from '../lib/plannedOutage';
import { getLocation } from '../lib/location';
import { color, radius, shadow, tabular, sectionHeader } from '../ui/theme';
import { quiet } from '../lib/errorLog';

const POLL_MS = 10000;
const ACTION_TEXT = {
  open: 'OPEN', close: 'CLOSE', rack_out: 'Rack out', rack_in: 'Rack in', test_dead: 'Test dead',
  earth_apply: 'Apply earth', earth_remove: 'Remove earth', tag_apply: 'Apply danger tag', tag_remove: 'Remove danger tag',
};
const hhmm = (iso) => (iso ? new Date(iso).toTimeString().slice(0, 5) : '');
// Outage states in which the crew can send a site or delay report (server: DELAY_STATES).
const REPORT_STATES = ['notified', 'isolating', 'in_progress', 'restoring'];
const DELAY_CHOICES = [[30, '+30 min'], [60, '+1 h'], [120, '+2 h'], [240, '+4 h']];
const notSent = (err) => (isUnreachable(err)
  ? 'NOT SENT - no connection. The control room has NOT received this.'
  : `Refused by the control room: ${err.message}`);

export default function PlannedOutagePanel({ job }) {
  const [view, setView] = useState(null);
  const [loadedAt, setLoadedAt] = useState(null);
  const [offline, setOffline] = useState(false);
  const [pending, setPending] = useState([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [returning, setReturning] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    // Send anything stored first, so the view below already includes it.
    await flushSafety().catch(quiet('planned.flushSafety'));
    try {
      const v = await getPlannedOutage(job.id);
      if (!alive.current) return;
      setView(v); setLoadedAt(new Date()); setOffline(false);
      setPending(await pendingConfirmations(v.plannedOutageId).catch(() => []));
    } catch (err) {
      if (!alive.current) return;
      setOffline(isUnreachable(err));
      if (!isUnreachable(err)) setMessage(err.message);
      if (view?.plannedOutageId) setPending(await pendingConfirmations(view.plannedOutageId).catch(() => []));
    }
  }, [job.id, view?.plannedOutageId]);

  useEffect(() => {
    alive.current = true;
    load();
    const t = setInterval(load, POLL_MS);
    return () => { alive.current = false; clearInterval(t); };
  }, [load]);

  const confirmStep = (step) => {
    const what = `${ACTION_TEXT[step.action] || step.action} ${step.deviceLabel}\nat ${step.location}`;
    Alert.alert('Confirm switching step', `${what}\n\nOnly confirm after you have actually done it.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Done', style: 'destructive', onPress: async () => {
          setBusy(true);
          try {
            const loc = await getLocation().catch(() => ({}));
            await recordConfirmation({ plannedOutageId: view.plannedOutageId, stepId: step.id, stepLabel: `${ACTION_TEXT[step.action]} ${step.deviceLabel}`, lat: loc.lat, lon: loc.lon });
            await load();
          } finally { setBusy(false); }
        },
      },
    ]);
  };

  const permitAction = async (fn, okText) => {
    setBusy(true); setMessage('');
    try { await fn(); if (okText) setMessage(okText); } catch (err) { setMessage(notSent(err)); }
    await load(); setBusy(false);
  };

  if (!view) {
    return (
      <View style={styles.card}>
        <Text style={styles.title}>PLANNED OUTAGE</Text>
        {offline
          ? <Text style={styles.warn}>Needs a connection to load the switching plan and permit from the control room.</Text>
          : <ActivityIndicator color="#1F3864" />}
        {message ? <Text style={styles.warn}>{message}</Text> : null}
      </View>
    );
  }

  const unsynced = pending.filter((p) => !p.last_code);
  const rejected = pending.filter((p) => p.last_code);
  const permit = view.permit;
  const workNotStarted = ['Pending Acceptance', 'Acknowledged', 'En Route', 'On Site'].includes(job.status);
  const ownIsolationDone = view.steps.filter((s) => s.phase === 'isolate' && s.mine).every((s) => s.state === 'confirmed');
  const canRequest = !offline && ownIsolationDone && !pending.length && ['isolating', 'in_progress'].includes(view.status)
    && (!permit || ['refused', 'withdrawn', 'returned'].includes(permit.state)) && permit?.state !== 'returned';

  return (
    <View style={styles.card}>
      <Text style={styles.title}>PLANNED OUTAGE · {String(view.statusLabel || view.status).toUpperCase()}</Text>
      <Text style={styles.meta}>{view.workDescription}</Text>
      <Text style={styles.meta}>Supply off {new Date(view.windowStart).toLocaleString()} - {hhmm(view.windowEnd)}</Text>

      {offline && (
        <Text style={styles.warn}>No connection to the control room. Showing what was known at {hhmm(loadedAt?.toISOString())}. Permit actions need a connection.</Text>
      )}
      {unsynced.length > 0 && (
        <View style={styles.unsyncedBanner}>
          <Text style={styles.unsyncedTitle}>{unsynced.length} SWITCHING STEP{unsynced.length > 1 ? 'S' : ''} NOT SENT</Text>
          <Text style={styles.unsyncedText}>The control room does NOT know about {unsynced.map((p) => p.step_label).join(', ')}. It sends by itself when there is signal. Nothing else unlocks until it does.</Text>
        </View>
      )}
      {rejected.map((p) => (
        <View key={p.client_confirmation_id} style={styles.rejectedBanner}>
          <Text style={styles.unsyncedTitle}>REFUSED: {p.step_label}</Text>
          <Text style={styles.unsyncedText}>{p.last_error} ({p.last_code}). Call the control room now.</Text>
          <Pressable accessibilityRole="button" style={styles.smallBtn} onPress={() => Alert.alert('Remove from phone?', 'Only after you have spoken to the control room about this step.', [
            { text: 'Keep', style: 'cancel' },
            { text: 'Remove', style: 'destructive', onPress: async () => { await discardRejected(p.client_confirmation_id); load(); } },
          ])}>
            <Text style={styles.smallBtnText}>I called the control room - remove</Text>
          </Pressable>
        </View>
      ))}

      {['isolate', 'restore'].map((phase) => (
        <View key={phase} style={{ marginTop: 10 }}>
          <Text style={styles.section}>{phase === 'isolate' ? 'ISOLATE' : 'RESTORE'}</Text>
          {view.steps.filter((s) => s.phase === phase).map((s) => {
            const ui = stepUiState(s, view, pending);
            return (
              <View key={s.id} style={[styles.step, styles[`step_${ui}`]]}>
                <Text style={styles.stepSeq}>{s.seq}</Text>
                <View style={{ flex: 1 }}>
                  <Text style={styles.stepText}><Text style={{ fontWeight: '800' }}>{ACTION_TEXT[s.action] || s.action}</Text> {s.deviceLabel}</Text>
                  <Text style={styles.stepSub}>{s.location} · {s.mine ? 'your step' : s.assignee === 'crew' ? `crew ${s.assigneeCrewId}` : 'control room'}</Text>
                  {ui === 'confirmed' && <Text style={styles.okText}>✓ Confirmed by {s.confirmedBy} {hhmm(s.performedAt)}</Text>}
                  {ui === 'unsynced' && <Text style={styles.badText}>NOT SENT - control room does not know</Text>}
                  {ui === 'rejected' && <Text style={styles.badText}>REFUSED - call the control room</Text>}
                </View>
                {ui === 'actionable' && (
                  <Pressable accessibilityRole="button" style={styles.confirmBtn} disabled={busy} onPress={() => confirmStep(s)}>
                    <Text style={styles.confirmText}>Confirm done</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>
      ))}

      <Text style={[styles.section, { marginTop: 12 }]}>WORK PERMIT</Text>
      {!permit || ['refused', 'withdrawn'].includes(permit.state) ? (
        <View>
          {permit?.state === 'refused' && <Text style={styles.warn}>Permit {permit.permit_no} was refused: {permit.refusal_reason}</Text>}
          <Pressable accessibilityRole="button" style={[styles.primary, !canRequest && styles.disabled]} disabled={!canRequest || busy}
            onPress={() => permitAction(() => requestPermit(job.id), 'Permit requested. Waiting for the control room.')}>
            <Text style={styles.primaryText}>Request work permit</Text>
          </Pressable>
          {!ownIsolationDone && <Text style={styles.stepSub}>Available once your isolation steps are confirmed by the control room.</Text>}
        </View>
      ) : permit.state === 'requested' ? (
        <View>
          <View style={styles.waiting}><ActivityIndicator color="#1F3864" /><Text style={styles.stepText}>  {permit.permit_no}: waiting for the control room to issue it…</Text></View>
          <Pressable accessibilityRole="button" style={styles.smallBtn} disabled={busy || offline} onPress={() => permitAction(() => withdrawPermit(permit.id))}>
            <Text style={styles.smallBtnText}>Withdraw request</Text>
          </Pressable>
        </View>
      ) : permit.state === 'issued' ? (
        <View style={styles.permitCard}>
          <Text style={styles.permitNo}>{permit.permit_no} · ISSUED</Text>
          <Text style={styles.stepSub}>by {permit.issued_by} at {hhmm(permit.issued_at)}</Text>
          <Text style={styles.stepText}>Isolated at: {permit.isolation_points}</Text>
          <Text style={styles.stepText}>Earths at: {permit.earthing_points}</Text>
          {returning
            ? <ReturnForm busy={busy || offline} onCancel={() => setReturning(false)} onSubmit={(d) => permitAction(() => returnPermit(permit.id, d), 'Permit returned to the control room.').then(() => setReturning(false))} />
            : workNotStarted
              ? (
                // Returning ends the work under this permit, so before Work
                // Started it is only for cancelled work and must not look like
                // the next step.
                <View>
                  <Text style={styles.okText}>Next: tap "Work Started →" below to start work.</Text>
                  <Pressable accessibilityRole="button" style={styles.smallBtn} onPress={() => Alert.alert('Work not started yet', 'Return the permit only if this work is cancelled. After returning it you can NOT start work under this permit.', [
                    { text: 'Keep permit', style: 'cancel' },
                    { text: 'Work cancelled - return', style: 'destructive', onPress: () => setReturning(true) },
                  ])}>
                    <Text style={styles.smallBtnText}>Work cancelled? Return permit</Text>
                  </Pressable>
                </View>
              )
              : <Pressable accessibilityRole="button" style={styles.primary} onPress={() => setReturning(true)}><Text style={styles.primaryText}>Return permit</Text></Pressable>}
        </View>
      ) : (
        <Text style={styles.okText}>{permit.permit_no} returned at {hhmm(permit.returned_at)} - the line is handed back to the control room.</Text>
      )}
      {message ? <Text style={styles.warn}>{message}</Text> : null}

      {(REPORT_STATES.includes(view.status) || view.reports?.length > 0) && (
        <CrewReports job={job} view={view} offline={offline} onSent={load} />
      )}
    </View>
  );
}

// Site report (preliminary info) and delay report to the control room.
// Online only. A delay report changes nothing by itself: the control room
// applies it (and notifies customers) or dismisses it.
function CrewReports({ job, view, offline, onSent }) {
  const [draft, setDraft] = useState(null); // { kind, note, addMin, clientReportId }
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const active = REPORT_STATES.includes(view.status);
  // One id per draft: a retry after a lost reply is the same report.
  const open = (kind) => { setMessage(''); setDraft({ kind, note: '', addMin: kind === 'delay' ? 60 : null, clientReportId: newReportId() }); };
  const expectedEnd = draft?.kind === 'delay' ? new Date(new Date(view.windowEnd).getTime() + draft.addMin * 60000) : null;

  const send = async () => {
    setBusy(true); setMessage('');
    try {
      await sendCrewReport(job.id, {
        kind: draft.kind, note: draft.note.trim(), clientReportId: draft.clientReportId,
        ...(expectedEnd ? { expectedEnd: expectedEnd.toISOString() } : {}),
      });
      setMessage(draft.kind === 'delay'
        ? 'Delay reported. The window and customers are NOT changed until the control room applies it.'
        : 'Site report sent to the control room.');
      setDraft(null);
      await onSent();
    } catch (err) {
      setMessage(notSent(err)); // the draft stays, with the same id, for a retry
    } finally { setBusy(false); }
  };

  return (
    <View style={{ marginTop: 12 }}>
      <Text style={styles.section}>REPORTS TO THE CONTROL ROOM</Text>
      {(view.reports || []).map((r) => (
        <Text key={r.id} style={styles.stepSub}>
          {hhmm(r.reportedAt)} · {r.kind === 'delay' ? `Delay to ${hhmm(r.expectedEnd)} - ${r.state === 'pending' ? 'waiting for the control room' : r.state === 'applied' ? `applied, new end ${hhmm(r.appliedEnd)}` : `${r.state}${r.resolutionNote ? `: ${r.resolutionNote}` : ''}`}` : 'Site report'}: {r.note}
        </Text>
      ))}
      {active && !draft && (
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Pressable accessibilityRole="button" style={[styles.smallBtn, { flex: 1 }]} disabled={offline} onPress={() => open('site_report')}>
            <Text style={styles.smallBtnText}>Send site report</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={[styles.smallBtn, { flex: 1 }]} disabled={offline} onPress={() => open('delay')}>
            <Text style={styles.smallBtnText}>Report delay</Text>
          </Pressable>
        </View>
      )}
      {draft && (
        <View style={styles.permitCard}>
          <Text style={styles.stepText}>{draft.kind === 'delay' ? 'Report a delay' : 'Site report (men on site, conditions, what you found)'}</Text>
          {draft.kind === 'delay' && (
            <View>
              <Text style={styles.stepSub}>Window ends {hhmm(view.windowEnd)}. Expected finish:</Text>
              <View style={{ flexDirection: 'row', gap: 6, marginTop: 4 }}>
                {DELAY_CHOICES.map(([min, label]) => (
                  <Pressable accessibilityRole="button" key={min} style={[styles.chip, draft.addMin === min && styles.chipOn]} onPress={() => setDraft({ ...draft, addMin: min })}>
                    <Text style={[styles.chipText, draft.addMin === min && { color: '#FFFFFF' }]}>{label}</Text>
                  </Pressable>
                ))}
              </View>
              <Text style={styles.stepText}>New finish: {hhmm(expectedEnd.toISOString())}</Text>
            </View>
          )}
          <TextInput style={styles.input} multiline maxLength={500} value={draft.note} onChangeText={(note) => setDraft({ ...draft, note })}
            placeholder={draft.kind === 'delay' ? 'Why (e.g. bushing flange seized)' : 'e.g. 4 men on site, area barricaded'} />
          <Pressable accessibilityRole="button" style={[styles.primary, (!draft.note.trim() || busy || offline) && styles.disabled]} disabled={!draft.note.trim() || busy || offline} onPress={send}>
            <Text style={styles.primaryText}>{busy ? 'Sending…' : 'Send to control room'}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.smallBtn} disabled={busy} onPress={() => setDraft(null)}><Text style={styles.smallBtnText}>Cancel</Text></Pressable>
        </View>
      )}
      {offline && active && <Text style={styles.stepSub}>Reports need a connection.</Text>}
      {message ? <Text style={styles.warn}>{message}</Text> : null}
    </View>
  );
}

// The crew's declaration. All three must be switched on before it can be sent.
function ReturnForm({ busy, onCancel, onSubmit }) {
  const [d, setD] = useState({ menWithdrawn: false, earthsRemoved: false, toolsClear: false });
  const row = (key, label) => (
    <View style={styles.declRow} key={key}>
      <Switch value={d[key]} onValueChange={(v) => setD({ ...d, [key]: v })} />
      <Text style={styles.stepText}>  {label}</Text>
    </View>
  );
  const ready = d.menWithdrawn && d.earthsRemoved && d.toolsClear;
  return (
    <View style={{ marginTop: 8 }}>
      {row('menWithdrawn', 'All men withdrawn from the line')}
      {row('earthsRemoved', 'All working earths removed')}
      {row('toolsClear', 'All tools and materials clear')}
      <Pressable accessibilityRole="button" style={[styles.primary, (!ready || busy) && styles.disabled]} disabled={!ready || busy}
        onPress={() => Alert.alert('Return the permit?', 'The control room may re-energise the line after this.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Return permit', style: 'destructive', onPress: () => onSubmit(d) },
        ])}>
        <Text style={styles.primaryText}>Return permit</Text>
      </Pressable>
      <Pressable accessibilityRole="button" style={styles.smallBtn} onPress={onCancel}><Text style={styles.smallBtnText}>Cancel</Text></Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: color.surface, borderRadius: radius.tile + 4, padding: 16, ...shadow.card },
  title: { ...sectionHeader, color: color.tint },
  meta: { color: color.secondaryLabel, fontSize: 14, marginTop: 3 },
  section: { ...sectionHeader, fontSize: 12, marginBottom: 6 },
  warn: { color: '#8A4B00', backgroundColor: '#FFF4E5', borderRadius: 8, padding: 8, marginTop: 8, fontSize: 13 },
  unsyncedBanner: { backgroundColor: '#B42318', borderRadius: 10, padding: 10, marginTop: 10 },
  rejectedBanner: { backgroundColor: '#7A1A12', borderRadius: 10, padding: 10, marginTop: 10 },
  unsyncedTitle: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
  unsyncedText: { color: '#FFE4E1', fontSize: 13, marginTop: 3 },
  step: { flexDirection: 'row', alignItems: 'center', borderRadius: 10, borderWidth: 1, padding: 9, marginBottom: 6 },
  step_confirmed: { backgroundColor: '#E7F6EC', borderColor: '#2A9D5C' },
  step_unsynced: { backgroundColor: '#FFF4E5', borderColor: '#B42318', borderStyle: 'dashed', borderWidth: 2 },
  step_rejected: { backgroundColor: '#FDECEA', borderColor: '#B42318', borderWidth: 2 },
  step_actionable: { backgroundColor: '#FFFFFF', borderColor: '#1F3864', borderWidth: 2 },
  step_control_room: { backgroundColor: '#F2F4F7', borderColor: '#E1E5EB' },
  step_pending: { backgroundColor: '#FFFFFF', borderColor: '#E1E5EB' },
  stepSeq: { width: 22, color: color.secondaryLabel, fontWeight: '600', ...tabular },
  stepText: { color: color.label, fontSize: 15 },
  stepSub: { color: color.secondaryLabel, fontSize: 13, marginTop: 2 },
  okText: { color: '#1E7B46', fontSize: 12.5, marginTop: 3, fontWeight: '600' },
  badText: { color: '#B42318', fontSize: 12.5, marginTop: 3, fontWeight: '800' },
  confirmBtn: { backgroundColor: color.tint, borderRadius: radius.button, minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, paddingVertical: 9, marginLeft: 8 },
  confirmText: { color: '#FFFFFF', fontWeight: '600', fontSize: 15 },
  primary: { backgroundColor: color.tint, borderRadius: radius.button, minHeight: 50, paddingVertical: 14, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  primaryText: { color: '#FFFFFF', fontWeight: '600', fontSize: 17 },
  disabled: { opacity: 0.45 },
  smallBtn: { minHeight: 44, paddingVertical: 10, alignItems: 'center', justifyContent: 'center', marginTop: 6, borderRadius: radius.button, backgroundColor: color.tintFill },
  smallBtnText: { color: color.tint, fontWeight: '600', fontSize: 15 },
  waiting: { flexDirection: 'row', alignItems: 'center', padding: 12, backgroundColor: color.fill, borderRadius: radius.field },
  permitCard: { backgroundColor: '#EEF6FF', borderRadius: 10, padding: 10, borderWidth: 1, borderColor: '#9DB8DB' },
  permitNo: { color: '#1F3864', fontWeight: '800', fontSize: 15 },
  declRow: { flexDirection: 'row', alignItems: 'center', marginTop: 6 },
  input: { backgroundColor: color.surface, borderWidth: 1, borderColor: color.separator, borderRadius: radius.field, padding: 12, marginTop: 8, minHeight: 60, fontSize: 16, textAlignVertical: 'top', color: color.label },
  chip: { borderRadius: radius.pill, paddingHorizontal: 12, paddingVertical: 7, backgroundColor: color.fill },
  chipOn: { backgroundColor: color.tint },
  chipText: { color: color.tint, fontWeight: '600', fontSize: 13 },
});
