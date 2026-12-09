// src/components/PartsPicker.js
// Lets the crew log which parts/materials were used to close out a job,
// with a simple +/- quantity stepper per part.
import { useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { color, radius, shadow, tabular } from "../ui/theme";

const CATALOG = [
  { id: "fuse-11kv", name: "11kV fuse" },
  { id: "transformer", name: "Distribution transformer" },
  { id: "conductor", name: "ACSR conductor (per meter)" },
  { id: "insulator", name: "Insulator" },
  { id: "jumper", name: "Jumper cable" },
  { id: "breaker", name: "Circuit breaker" },
];

export default function PartsPicker({ onComplete, onCancel }) {
  const [qty, setQty] = useState({});

  const change = (id, delta) =>
    setQty((prev) => ({ ...prev, [id]: Math.max(0, (prev[id] || 0) + delta) }));

  const usedParts = CATALOG.filter((p) => qty[p.id] > 0).map((p) => ({ name: p.name, qty: qty[p.id] }));

  return (
    <View style={s.card}>
      <Text style={s.title}>Parts used</Text>
      {CATALOG.map((part) => (
        <View key={part.id} style={s.row}>
          <Text style={s.partName}>{part.name}</Text>
          <View style={s.stepper}>
            <Pressable style={s.stepBtn} onPress={() => change(part.id, -1)}>
              <Text style={s.stepBtnText}>−</Text>
            </Pressable>
            <Text style={s.stepValue}>{qty[part.id] || 0}</Text>
            <Pressable style={s.stepBtn} onPress={() => change(part.id, 1)}>
              <Text style={s.stepBtnText}>+</Text>
            </Pressable>
          </View>
        </View>
      ))}
      <View style={s.navRow}>
        <Pressable style={s.backBtn} onPress={onCancel}>
          <Text style={s.backBtnText}>Back</Text>
        </Pressable>
        <Pressable style={s.nextBtn} onPress={() => onComplete(usedParts)}>
          <Text style={s.nextBtnText}>
            {usedParts.length ? `Confirm ${usedParts.length} part(s)` : "No parts used — continue"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.card, gap: 12, ...shadow.card },
  title: { fontSize: 17, fontWeight: "600", color: color.label },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", minHeight: 44 },
  partName: { fontSize: 15, color: color.label, flex: 1, paddingRight: 10 },
  stepper: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: color.fill, borderRadius: radius.button, padding: 2 },
  stepBtn: { width: 36, height: 32, borderRadius: 8, backgroundColor: color.surface, alignItems: "center", justifyContent: "center" },
  stepBtnText: { color: color.tint, fontSize: 18, fontWeight: "600", lineHeight: 20 },
  stepValue: { minWidth: 22, textAlign: "center", fontSize: 15, fontWeight: "600", color: color.label, ...tabular },
  navRow: { flexDirection: "row", gap: 10, marginTop: 6 },
  backBtn: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 50, padding: 12, borderRadius: radius.button, backgroundColor: color.fill },
  backBtnText: { color: color.tint, fontSize: 16, fontWeight: "600" },
  nextBtn: { flex: 2, alignItems: "center", justifyContent: "center", minHeight: 50, padding: 12, borderRadius: radius.button, backgroundColor: color.tint },
  nextBtnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
});
