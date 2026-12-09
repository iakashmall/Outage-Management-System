// src/components/CrewLeadSignOff.js
// Final gate before a job can be marked complete: a crew member types
// their name and confirms the work was done safely and correctly.
import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { color, radius, shadow, sectionHeader } from "../ui/theme";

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
      <Text style={s.title}>Crew sign-off</Text>
      <Text style={s.label}>Crew member name</Text>
      <TextInput
        style={s.input}
        value={name}
        onChangeText={setName}
        placeholder="Enter full name"
        placeholderTextColor="#9aa8bb"
      />

      <Pressable style={s.checkRow} onPress={() => setConfirmed((v) => !v)}>
        <View style={[s.checkbox, confirmed && s.checkboxOn]}>
          {confirmed && <Text style={s.checkTick}>✓</Text>}
        </View>
        <Text style={s.checkLabel}>{confirmText}</Text>
      </Pressable>

      <View style={s.navRow}>
        <Pressable style={s.backBtn} onPress={onCancel}>
          <Text style={s.backBtnText}>Back</Text>
        </Pressable>
        <Pressable
          style={[s.nextBtn, !canSubmit && s.nextBtnOff]}
          disabled={!canSubmit}
          onPress={() => onComplete({ name: name.trim(), signedAt: new Date().toISOString() })}
        >
          <Text style={s.nextBtnText}>{submitLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.card, gap: 12, ...shadow.card },
  title: { fontSize: 17, fontWeight: "600", color: color.label },
  label: { ...sectionHeader, fontSize: 12 },
  input: {
    borderWidth: 1,
    borderColor: color.separator,
    borderRadius: radius.field,
    minHeight: 44,
    padding: 12,
    fontSize: 16,
    color: color.label,
  },
  checkRow: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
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
  navRow: { flexDirection: "row", gap: 10, marginTop: 6 },
  backBtn: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 50, padding: 12, borderRadius: radius.button, backgroundColor: color.fill },
  backBtnText: { color: color.tint, fontSize: 16, fontWeight: "600" },
  nextBtn: { flex: 2, alignItems: "center", justifyContent: "center", minHeight: 50, padding: 12, borderRadius: radius.button, backgroundColor: color.tint },
  nextBtnOff: { backgroundColor: color.gray },
  nextBtnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
});
