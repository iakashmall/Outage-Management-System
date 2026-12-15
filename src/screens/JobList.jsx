// Dashboard and Jobs tab pieces: work order card, job counters, job cards.
import { Text, View } from 'react-native';
import { dayJobs, summarize } from '../lib/workOrder';
import { Icon, IconCircle, PressableScale } from '../ui/kit';
import { color } from '../ui/theme';
import { styles } from '../ui/appStyles';
import { JOB_FILTERS, MONTHS, jobPlanLine, severityColors, statusTone } from './jobHelpers';

// OMS-03: the day's work order at a glance on the Dashboard; opens Today.
export function WorkOrderCard({ workOrder, jobs, date, onPress }) {
  const summary = summarize(dayJobs(jobs, date));
  const status = workOrder?.status || 'not_started';
  const text = status === 'not_started'
    ? 'Day not started. Tap to start your day.'
    : status === 'started'
      ? `${summary.done} of ${summary.total} jobs done today`
      : 'Day ended.';
  // Calendar tile (look only), from the work date 'YYYY-MM-DD'.
  const parsed = new Date(`${date}T00:00:00`);
  const day = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return (
    <PressableScale style={[styles.woCard, status === 'not_started' ? styles.woCardTodo : status === 'started' ? null : styles.woCardDone]} onPress={onPress} accessibilityRole="button" accessibilityLabel={`Today's work order. ${text}`}>
      <View style={styles.woRow}>
        <View style={styles.woCal}>
          <Text style={styles.woCalMonth}>{MONTHS[day.getMonth()]}</Text>
          <Text style={styles.woCalDay}>{day.getDate()}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.woCardTitle}>TODAY&apos;S WORK ORDER{workOrder?.pendingSync ? ' · WAITING TO SYNC' : ''}</Text>
          <Text style={styles.woCardText}>{text}</Text>
        </View>
        <Icon name={status === 'not_started' ? 'play-circle' : status === 'started' ? 'chevron-forward' : 'checkmark-circle'} size={status === 'started' ? 22 : 30} color="#fff" />
      </View>
      {status === 'started' && summary.total > 0 ? (
        <View style={styles.woProgress}>
          <View style={[styles.woProgressFill, { width: `${Math.round((summary.done / summary.total) * 100)}%` }]} />
        </View>
      ) : null}
    </PressableScale>
  );
}

export function JobStats({ jobs, active, onSelect }) {
  const count = (filter) => String(jobs.filter(JOB_FILTERS[filter].test).length);
  return (
    <View style={styles.stats}>
      <Stat value={count('all')} label="Total jobs" icon="briefcase" tone={color.tint} active={active === 'all'} onPress={() => onSelect('all')} />
      <Stat value={count('pending')} label="Pending jobs" icon="time" tone={color.orange} active={active === 'pending'} onPress={() => onSelect('pending')} />
      <Stat value={count('done')} label="Jobs done" icon="checkmark-done" tone={color.green} active={active === 'done'} onPress={() => onSelect('done')} />
    </View>
  );
}

export function NativeJobsPage({ jobs, filter, onFilter, onPressJob }) {
  const { section, empty, test } = JOB_FILTERS[filter] || JOB_FILTERS.all;
  const shown = jobs.filter(test);

  return (
    <>
      <Text style={styles.title}>Jobs</Text>
      <Text style={styles.subtitle}>Track every assignment and its current status.</Text>
      <JobStats jobs={jobs} active={filter} onSelect={onFilter} />
      <Text style={styles.section}>{section}</Text>
      {!shown.length ? <Text style={styles.mapEmpty}>{empty}</Text> : null}
      {shown.map((job) => (
        <JobCard key={job.id} job={job} onPress={() => onPressJob(job)} />
      ))}
    </>
  );
}

export function Stat({ value, label, active, onPress, tone, icon }) {
  const content = (
    <>
      {icon ? (
        <View style={styles.statIcon}>
          <IconCircle name={icon} tint={active ? '#fff' : tone || color.tint} fill={active ? 'rgba(255,255,255,0.18)' : undefined} />
        </View>
      ) : null}
      <Text style={[styles.statValue, active && styles.statValueActive]}>{value}</Text>
      <Text style={[styles.statLabel, active && styles.statLabelActive]}>{label}</Text>
    </>
  );
  if (!onPress) return <View style={styles.stat}>{content}</View>;
  return (
    <PressableScale
      outerStyle={{ flex: 1 }}
      style={[styles.stat, active && styles.statActive]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: !!active }}
      accessibilityLabel={`${label}: ${value}`}
    >
      {content}
    </PressableScale>
  );
}

export function JobCard({ job, onPress }) {
  const severity = job.severity || 'Medium';
  // The server may send 'critical' or 'CRITICAL'; the colour table is keyed 'Critical'.
  const severityKey = severity.charAt(0).toUpperCase() + severity.slice(1).toLowerCase();
  const sevColor = (severityColors && severityColors[severityKey]) || '#2f6fd6';
  return (
    <PressableScale accessibilityRole="button" accessibilityLabel={`${job.id || 'Job'}, ${severity}, ${job.status || 'unknown status'}. ${job.title || 'Untitled job'}, ${job.address || 'location not available'}`} accessibilityHint="Opens the job" onPress={onPress} style={styles.card}>
      <View style={[styles.severity, { backgroundColor: sevColor }]} />
      <View style={styles.cardBody}>
        <View style={styles.row}>
          <View style={[styles.severityBadge, { backgroundColor: `${sevColor}1F` }]}>
            <View style={[styles.severityDot, { backgroundColor: sevColor }]} />
            <Text style={[styles.severityBadgeText, { color: sevColor }]}>{severity.toUpperCase()}</Text>
          </View>
          <Text style={[styles.status, statusTone(job.status)]}>{job.status || 'Unknown status'}</Text>
        </View>
        <Text style={styles.jobTitle}>{job.title || 'Untitled job'}</Text>
        <View style={styles.iconLine}>
          <Icon name="location-outline" size={15} color={color.secondaryLabel} />
          <Text style={[styles.address, styles.iconLineText]}>{job.address || 'Location not available'}</Text>
        </View>
        {jobPlanLine(job) ? <Text style={styles.planLine}>{jobPlanLine(job)}</Text> : null}
        <View style={styles.cardFooter}>
          <Text style={styles.jobId}>{job.id || 'JOB-—'}</Text>
          <View style={styles.metaGroup}>
            <Icon name="navigate-outline" size={13} color={color.secondaryLabel} />
            <Text style={styles.meta}>{job.distance || 'Distance unknown'}</Text>
            <Icon name="people-outline" size={14} color={color.secondaryLabel} style={{ marginLeft: 8 }} />
            <Text style={styles.meta}>{job.customers ?? 0} customers</Text>
          </View>
        </View>
      </View>
      <Icon name="chevron-forward" size={20} color={color.tertiaryLabel} style={styles.cardChevron} />
    </PressableScale>
  );
}
