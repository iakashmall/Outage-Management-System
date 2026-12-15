// One SCADA event in from any source (the /scada/fault REST route, the live
// DNP3 link). Every source goes through here so they behave the same: input
// checks, then master's durable intake (infra/scadaIntake.js: collision-proof
// alarm id, idempotent on the sender's event id, alarm + queue item + audit row
// in one transaction), then the bus event for live screens.
import { bus, TOPICS } from '../domain/bus.js';
import { substationForFeeder } from '../domain/prediction.js';
import { buildScadaEvent, submitScadaEvent } from '../infra/scadaIntake.js';

export class ScadaEventError extends Error {}

// body: { tag, event: 'trip'|'reclose', condition?, limit_val?, customers?, feeder?,
//         substation?, lat?, lon?, cim_mrid?, message?, eventId? }
// Returns { duplicate, alarmId?, event? }.
export async function raiseScadaEvent(body, who, auditAction) {
  const b = body || {};
  const { tag, event = 'trip' } = b;
  let { feeder, substation } = b;
  if (!tag) throw new ScadaEventError('tag is required');
  if (!['trip', 'reclose'].includes(event)) throw new ScadaEventError("event must be 'trip' or 'reclose'");
  // A network.json feeder code without a substation: fill in the substation's
  // full name (the incidents.substation format) so dedup and grouping line up.
  // Also when the event carries lat/lon: the named feeder decides the
  // substation, not the nearest transformer (realtime/scada.js locateFromEvent).
  if (feeder && !substation) substation = substationForFeeder(feeder) || undefined;
  const evt = buildScadaEvent({ ...b, tag, event, feeder, substation });
  if (b.message) evt.message = b.message;
  const r = await submitScadaEvent(evt, { actor: who, auditAction });
  if (r.duplicate) return { duplicate: true, alarmId: r.alarmId };
  const { event_key: _k, ...published } = r.event;
  // queued: true tells the SCADA subscriber not to queue it a second time.
  bus.publish(TOPICS.ALARM_RAISED, { ...published, queued: true });
  return { duplicate: false, event: published };
}
