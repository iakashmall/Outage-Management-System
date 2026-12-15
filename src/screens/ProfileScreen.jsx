import { Text, View } from 'react-native';
import { Icon, IconTile, PressableScale } from '../ui/kit';
import { color } from '../ui/theme';
import { styles } from '../ui/appStyles';
import { isJobDone } from './jobHelpers';

// One row of an iOS grouped list (look only).
export function ProfileRow({ icon, tint, label, value, last }) {
  return (
    <View style={styles.groupRow}>
      <IconTile name={icon} tint={tint} size={28} />
      <View style={[styles.groupRowBody, !last && styles.groupRowDivider]}>
        <Text style={styles.groupRowLabel}>{label}</Text>
        <Text style={styles.groupRowValue} numberOfLines={2}>{value}</Text>
      </View>
    </View>
  );
}

export function ProfileScreen({ crew, jobs, onLogout }) {
  const activeJobs = jobs.filter((job) => !isJobDone(job));
  return (
    <View>
      <Text style={styles.title}>My profile</Text>
      <Text style={styles.subtitle}>Crew identity and field assignment details.</Text>
      <View style={styles.profilePanel}>
        <View style={styles.profileAvatar}><Text style={styles.profileAvatarText}>{crew.name?.charAt(5) || 'C'}</Text></View>
        <Text style={styles.profileName}>{crew.name}</Text>
        <Text style={styles.profileRole}>{crew.role} · {crew.id}</Text>
        <Text style={styles.profileLead}>Lead: {crew.lead || 'Assigned crew lead'}</Text>
      </View>
      <Text style={styles.groupHeader}>ASSIGNMENT</Text>
      <View style={styles.group}>
        <ProfileRow icon="time" tint={color.orangeSystem} label="Shift" value={crew.shift || 'Day shift'} />
        <ProfileRow icon="briefcase" tint={color.tint} label="Active jobs" value={String(activeJobs.length)} last />
      </View>
      <Text style={styles.groupHeader}>CREW DETAILS</Text>
      <View style={styles.group}>
        <ProfileRow icon="construct" tint={color.purple} label="Skills" value={(crew.skills || ['Field operations']).join(', ')} />
        <ProfileRow icon="checkmark-circle" tint={color.greenSystem} label="Status" value="Ready for assignment" />
        <ProfileRow icon="cloud-offline" tint={color.secondaryLabel} label="Session" value="Offline capable" last />
      </View>
      <PressableScale style={styles.logoutBtn} onPress={onLogout} accessibilityRole="button" accessibilityLabel="Sign out">
        <Icon name="log-out-outline" size={18} color={color.red} style={{ marginRight: 6 }} />
        <Text style={styles.logoutBtnText}>Sign out</Text>
      </PressableScale>
    </View>
  );
}
