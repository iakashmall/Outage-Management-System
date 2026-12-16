// Job status, filter and colour helpers shared by the crew app screens.
import { awaitingVerification } from '../lib/jobFlow';
import { color } from '../ui/theme';

// The app's last step is 'Work Finished'; the server stores it as
// 'Work Complete', and dashboard-closed jobs come back Completed/Closed.
export const DONE_STATUSES = ['work finished', 'work complete', 'completed', 'closed'];
// A finished fault job counts as done only once the control room verified it.
export const isJobDone = (job) => DONE_STATUSES.includes(String(job.status).toLowerCase()) && !awaitingVerification(job);

// Pending = still to do, so Total = Pending + Done.
export const JOB_FILTERS = {
  all: { section: 'ALL JOBS', empty: 'No jobs assigned.', test: () => true },
  pending: { section: 'PENDING JOBS', empty: 'No pending jobs.', test: (job) => !isJobDone(job) },
  done: { section: 'JOBS DONE', empty: 'No jobs done yet.', test: isJobDone },
};

// Severity color coding: High -> orange, Medium -> blue, Low -> green,
// Critical -> red. Kept local (not imported) so this file can never crash
// due to a missing/misnamed export in another file.
export const severityColors = { Critical: '#d7382a', High: '#e08a1e', Medium: '#2f6fd6', Low: '#2a9d5c' };
export const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// OMS-03 planning info from dispatch: priority and estimated duration.
export function jobPlanLine(job) {
  const parts = [];
  if (job.priority) parts.push(`Priority: ${job.priority}${job.medical ? ' (Medical)' : ''}`);
  if (job.estimatedDurationMin) parts.push(`Est. ${job.estimatedDurationMin} min`);
  return parts.join(' · ');
}

// Look only: tinted capsule colours for a job's status.
export function statusTone(status) {
  const s = String(status || '').toLowerCase();
  if (DONE_STATUSES.includes(s)) return { backgroundColor: color.greenFill, color: color.green };
  if (s === 'requires revisit') return { backgroundColor: color.redFill, color: color.red };
  if (s === 'en route') return { backgroundColor: color.tintFill, color: color.tint };
  if (s === 'on site' || s === 'work started') return { backgroundColor: color.orangeFill, color: color.orange };
  return null;
}
