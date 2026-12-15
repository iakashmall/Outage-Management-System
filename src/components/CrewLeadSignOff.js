// src/components/CrewLeadSignOff.js
// Final gate before a job can be marked complete: a crew member types
// their name and confirms the work was done safely and correctly.
import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { color, radius, shadow, sectionHeader } from "../ui/theme";
import { Icon, CardHeader, CheckCircle } from "../ui/kit";

// confirmText / submitLabel let the end-of-day report (DailyWorkOrder.js) reuse it.
export default function CrewLeadSignOff({
  defaultName = "",
  onComplete,
  onCancel,
  confirmText = "I confirm the work described above was completed safely and correctly, and the site has been left in a safe condition.",
  submitLabel = "Sign off & complete job",
}) {
  const [name, setName] = useState(defaultName);
  const [confirmed, setConfirmed] = useState(false);

  const canSubmit = name.trim().length > 1 && confirmed;

  return (
    <View style={s.card}>
      <CardHeader icon="create" tint={color.greenSystem} title="Crew sign-off" subtitle="Last step. Type your name and confirm." />
      <Text style={s.label}>Crew member name</Text>
      <TextInput
        style={s.input}
        value={name}
        onChangeText={setName}
        placeholder="Enter full name"
        placeholderTextColor={color.tertiaryLabel}
      />

      <Pressable style={[s.checkRow, confirmed && s.checkRowOn]} onPress={() => setConfirmed((v) => !v)} accessibilityRole="checkbox" accessibilityState={{ checked: confirmed }}>
        <CheckCircle on={confirmed} tint={color.greenSystem} />
        <Text style={s.checkLabel}>{confirmText}</Text>
      </Pressable>

      <View style={s.navRow}>
        <Pressable accessibilityRole="button" style={s.backBtn} onPress={onCancel}>
          <Text style={s.backBtnText}>Back</Text>
        </Pressable>
        <Pressable accessibilityRole="button"
          style={[s.nextBtn, !canSubmit && s.nextBtnOff]}
          disabled={!canSubmit}
          onPress={() => onComplete({ name: name.trim(), signedAt: new Date().toISOString() })}
        >
          <Icon name="checkmark-circle" size={20} color="#fff" style={{ marginRight: 6 }} />
          <Text style={s.nextBtnText} numberOfLines={2}>{submitLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.tile + 4, gap: 12, ...shadow.card },
  label: { ...sectionHeader, fontSize: 12 },
  input: {
    backgroundColor: color.background,
    borderWidth: 1,
    borderColor: color.separator,
    borderRadius: radius.field,
    minHeight: 44,
    padding: 12,
    fontSize: 16,
    color: color.label,
  },
  checkRow: { flexDirection: "row", gap: 12, alignItems: "flex-start", backgroundColor: color.background, borderRadius: radius.card, padding: 12 },
  checkRowOn: { backgroundColor: color.greenFill },
  checkbox: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: color.tint,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  checkboxOn: { backgroundColor: color.tint },
  checkTick: { color: "#fff", fontSize: 12, fontWeight: "700" },
  checkLabel: { flex: 1, fontSize: 14, color: color.label, lineHeight: 20 },
  navRow: { flexDirection: "row", gap: 10, marginTop: 2 },
  backBtn: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 52, padding: 12, borderRadius: radius.tile, backgroundColor: color.fill },
  backBtnText: { color: color.tint, fontSize: 16, fontWeight: "600" },
  nextBtn: { flex: 2, flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 52, padding: 12, borderRadius: radius.tile, backgroundColor: color.tint, ...shadow.floating },
  nextBtnOff: { backgroundColor: color.gray, boxShadow: "none" },
  nextBtnText: { color: "#fff", fontSize: 16, fontWeight: "600", flexShrink: 1, textAlign: "center" },
});
