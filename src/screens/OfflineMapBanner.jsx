// Dashboard reminder: the offline map is missing, still downloading, or does not cover some of the crew's jobs.
// With no signal the Map tab is blank wherever there is no offline map, so the crew is told before leaving.
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Icon } from '../ui/kit';
import { color, radius } from '../ui/theme';

export function OfflineMapBanner({ status, busy, onDownload }) {
  if (!status) return null;
  const missing = status.missing || [];
  let title;
  let text;
  if (status.region === 'none') {
    title = 'Offline map not downloaded';
    text = 'With no signal the map will be blank. Download it now, best on Wi-Fi, before you leave.';
  } else if (status.region === 'downloading') {
    title = `Offline map downloading… ${status.percent || 0}%`;
    text = 'Keep the app open until it finishes. Tap to continue it if it stopped.';
  } else if (missing.length) {
    const ids = missing.slice(0, 3).join(', ') + (missing.length > 3 ? ` and ${missing.length - 3} more` : '');
    title = `No offline map yet for ${missing.length === 1 ? 'one job' : `${missing.length} jobs`}`;
    text = `${ids}. Tap to download the map around ${missing.length === 1 ? 'it' : 'them'} now (a few MB).`;
  } else {
    return null;
  }
  return (
    <Pressable
      style={({ pressed }) => [s.banner, pressed && { opacity: 0.85 }]}
      onPress={onDownload}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${text}`}
      accessibilityState={{ busy: !!busy }}
    >
      <Icon name="map" size={22} color={color.orange} />
      <View style={{ flex: 1 }}>
        <Text style={s.title}>{title}</Text>
        <Text style={s.text}>{text}</Text>
      </View>
      {busy ? <ActivityIndicator color={color.orange} /> : <Icon name="cloud-download" size={22} color={color.orange} />}
    </Pressable>
  );
}

const s = StyleSheet.create({
  banner: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: color.orangeFill, borderRadius: radius.card, padding: 14, marginBottom: 16 },
  title: { color: color.label, fontSize: 15, fontWeight: '700' },
  text: { color: color.secondaryLabel, fontSize: 13, marginTop: 2, lineHeight: 18 },
});
