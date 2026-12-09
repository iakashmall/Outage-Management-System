// src/components/SafetyChecklist.js
// Native version of the web checklist. Blocks "Work Started" until every
// item is ticked.
import { useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { color, radius, shadow } from "../ui/theme";

const ITEMS = [
  "Line confirmed de-energised",
  "PPE worn",
  "Work area barricaded",
  "Permit verified",
];

// onPass(items): items is [{ label, checked, at }], at = when that item was ticked.
export default function SafetyChecklist({ onPass, onCancel }) {
  // index -> the time it was ticked (truthy), or false
  const [checked, setChecked] = useState({});
  const allDone = ITEMS.every((_, i) => checked[i]);

  return (
    <View style={s.card}>
      <Text style={s.title}>Safety checklist</Text>
      {ITEMS.map((item, i) => (
        <Pressable
          key={i}
          style={s.row}
          onPress={() => setChecked({ ...checked, [i]: checked[i] ? false : new Date().toISOString() })}
        >
          <View style={[s.box, checked[i] && s.boxOn]}>
            {checked[i] && <Text style={s.tick}>OK</Text>}
          </View>
          <Text style={s.label}>{item}</Text>
        </Pressable>
      ))}
      <Pressable
        disabled={!allDone}
        style={[s.btn, !allDone && s.btnOff]}
        onPress={() => onPass?.(ITEMS.map((label, i) => ({ label, checked: !!checked[i], at: checked[i] || null })))}
      >
        <Text style={s.btnText}>Confirm &amp; start work</Text>
      </Pressable>
      {onCancel && (
        <Pressable style={s.cancelBtn} onPress={onCancel}>
          <Text style={s.cancelText}>Cancel</Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.card, gap: 12, ...shadow.card },
  title: { fontSize: 17, fontWeight: "600", color: color.label },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 },
  box: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: color.tint,
    alignItems: "center",
    justifyContent: "center",
  },
  boxOn: { backgroundColor: color.tint },
  tick: { color: "#fff", fontSize: 11, fontWeight: "700" },
  label: { fontSize: 15, flex: 1, color: color.label },
  btn: {
    marginTop: 8,
    backgroundColor: color.tint,
    minHeight: 50,
    padding: 14,
    borderRadius: radius.button,
    alignItems: "center",
    justifyContent: "center",
  },
  btnOff: { backgroundColor: color.gray },
  btnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
  cancelBtn: { alignItems: "center", justifyContent: "center", minHeight: 44, paddingVertical: 6 },
  cancelText: { color: color.tint, fontWeight: "600", fontSize: 15 },
});
