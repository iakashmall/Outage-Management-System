// src/components/PartsPicker.js
// Lets the crew log which parts/materials were used to close out a job,
// with a simple +/- quantity stepper per part.
import { useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { color, radius, shadow, tabular } from "../ui/theme";
import { Icon, CardHeader, Capsule } from "../ui/kit";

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
      <CardHeader icon="cube" tint={color.orangeSystem} title="Parts used" subtitle="Tap + for each part or material used." right={usedParts.length ? <Capsule text={`${usedParts.length} selected`} /> : null} />
      <View style={s.list}>
        {CATALOG.map((part, i) => (
          <View key={part.id} style={[s.row, i < CATALOG.length - 1 && s.rowDivider]}>
            <Text style={[s.partName, qty[part.id] > 0 && s.partNameOn]}>{part.name}</Text>
            <View style={s.stepper}>
              <Pressable style={({ pressed }) => [s.stepBtn, pressed && { opacity: 0.5 }]} onPress={() => change(part.id, -1)} accessibilityRole="button" accessibilityLabel={`Less ${part.name}`}>
                <Icon name="remove" size={18} color={qty[part.id] > 0 ? color.tint : color.tertiaryLabel} />
              </Pressable>
              <View style={s.stepDivider} />
              <Text style={[s.stepValue, qty[part.id] > 0 && { color: color.tint }]}>{qty[part.id] || 0}</Text>
              <View style={s.stepDivider} />
              <Pressable style={({ pressed }) => [s.stepBtn, pressed && { opacity: 0.5 }]} onPress={() => change(part.id, 1)} accessibilityRole="button" accessibilityLabel={`More ${part.name}`}>
                <Icon name="add" size={18} color={color.tint} />
              </Pressable>
            </View>
          </View>
        ))}
      </View>
      <View style={s.navRow}>
        <Pressable accessibilityRole="button" style={s.backBtn} onPress={onCancel}>
          <Text style={s.backBtnText}>Back</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={s.nextBtn} onPress={() => onComplete(usedParts)}>
          <Text style={s.nextBtnText}>
            {usedParts.length ? `Confirm ${usedParts.length} part(s)` : "No parts used — continue"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.tile + 4, gap: 14, ...shadow.card },
  list: { backgroundColor: color.background, borderRadius: radius.card, paddingHorizontal: 12 },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", minHeight: 54, paddingVertical: 8 },
  rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.separator },
  partName: { fontSize: 15, color: color.label, flex: 1, paddingRight: 10 },
  partNameOn: { fontWeight: "600" },
  stepper: { flexDirection: "row", alignItems: "center", backgroundColor: color.fill, borderRadius: 9, height: 36 },
  stepBtn: { width: 44, height: 36, alignItems: "center", justifyContent: "center" },
  stepDivider: { width: StyleSheet.hairlineWidth, height: 18, backgroundColor: color.separator },
  stepValue: { minWidth: 30, textAlign: "center", fontSize: 15, fontWeight: "700", color: color.label, ...tabular },
  navRow: { flexDirection: "row", gap: 10, marginTop: 2 },
  backBtn: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 52, padding: 12, borderRadius: radius.tile, backgroundColor: color.fill },
  backBtnText: { color: color.tint, fontSize: 16, fontWeight: "600" },
  nextBtn: { flex: 2, flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 52, padding: 12, borderRadius: radius.tile, backgroundColor: color.tint, ...shadow.floating },
  nextBtnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
});
