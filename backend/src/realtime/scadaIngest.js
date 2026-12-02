// One SCADA event in from any source (the /scada/fault REST route, the live
// DNP3 link): store it as an alarm, publish it on scada.alarm.raised for the
// SCADA consumer (scada.js: detect, dedup, classify, create/restore the
// incident) and audit it. Every source goes through here so they behave the same.
import { bus, TOPICS } from '../domain/bus.js';
import { repo } from '../infra/repo.js';
import { substationForFeeder } from '../domain/prediction.js';

export class ScadaEventError extends Error {}

// body: { tag, event: 'trip'|'reclose', condition?, limit_val?, customers?, feeder?,
//         substation?, lat?, lon?, cim_mrid?, message? }
export async function raiseScadaEvent(body, who, auditAction) {
  const { tag, event = 'trip', customers, lat, lon, cim_mrid } = body || {};
  let { feeder, substation } = body || {};
  if (!tag) throw new ScadaEventError('tag is required');
  if (!['trip', 'reclose'].includes(event)) throw new ScadaEventError("event must be 'trip' or 'reclose'");
  const reclose = event === 'reclose';
  const condition = body.condition || (reclose ? 'NORMAL' : 'CRITICAL');
  const limit_val = body.limit_val || (reclose ? 'CLOSED' : 'TRIP');
  // A network.json feeder code without a substation: fill in the substation's
  // full name (the incidents.substation format) so dedup and grouping line up.
  if (feeder && !substation && typeof lat !== 'number') substation = substationForFeeder(feeder) || undefined;
  const evt = {
    id: 'ALM-' + Math.random().toString(36).slice(2, 7),
    tag, event, condition, limit_val,
    priority: reclose ? 3 : condition === 'CRITICAL' ? 1 : condition === 'MAJOR' ? 2 : 3,
    customers, feeder, substation, lat, lon, cim_mrid,
    message: body.message || (reclose ? `${tag} reclosed` : `${condition} on ${tag}`),
    ts: new Date().toISOString(), ack: 0,
  };
  await repo.createAlarm({ id: evt.id, tag: evt.tag, condition: evt.condition, limit_val: evt.limit_val, priority: evt.priority, message: evt.message, ts: evt.ts, ack: reclose ? 1 : 0 });
  bus.publish(TOPICS.ALARM_RAISED, evt);
  await repo.audit(who, auditAction, `${tag}:${event}`);
  return evt;
}
