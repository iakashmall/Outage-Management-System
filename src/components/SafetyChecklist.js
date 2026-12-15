// src/components/SafetyChecklist.js
// Native version of the web checklist. Blocks "Work Started" until every
// item is ticked.
import { useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { color, radius, shadow } from "../ui/theme";
import { Icon, CardHeader, CheckCircle, SegmentBar, Capsule } from "../ui/kit";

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

  const doneCount = ITEMS.filter((_, i) => checked[i]).length;

  return (
    <View style={s.card}>
      <CardHeader icon="shield-checkmark" tint={color.orangeSystem} title="Safety checklist" subtitle="Every item must be true before work starts." right={<Capsule text={`${doneCount}/${ITEMS.length}`} tint={allDone ? color.green : color.orange} />} />
      <SegmentBar count={ITEMS.length} done={doneCount} tint={allDone ? color.greenSystem : color.orangeSystem} />
      <View style={s.list}>
        {ITEMS.map((item, i) => (
          <Pressable
            key={i}
            style={({ pressed }) => [s.row, i < ITEMS.length - 1 && s.rowDivider, pressed && { opacity: 0.6 }]}
            onPress={() => setChecked({ ...checked, [i]: checked[i] ? false : new Date().toISOString() })}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: !!checked[i] }}
          >
            <CheckCircle on={!!checked[i]} tint={color.greenSystem} />
            <Text style={[s.label, checked[i] && s.labelDone]}>{item}</Text>
          </Pressable>
        ))}
      </View>
      <Pressable accessibilityRole="button"
        disabled={!allDone}
        style={({ pressed }) => [s.btn, !allDone && s.btnOff, pressed && { transform: [{ scale: 0.98 }] }]}
        onPress={() => onPass?.(ITEMS.map((label, i) => ({ label, checked: !!checked[i], at: checked[i] || null })))}
      >
        <Icon name="construct" size={20} color="#fff" style={{ marginRight: 8 }} />
        <Text style={s.btnText}>Confirm &amp; start work</Text>
      </Pressable>
      {onCancel && (
        <Pressable accessibilityRole="button" style={s.cancelBtn} onPress={onCancel}>
          <Text style={s.cancelText}>Cancel</Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.tile + 4, gap: 14, ...shadow.card },
  list: { backgroundColor: color.background, borderRadius: radius.card, paddingHorizontal: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 50, paddingVertical: 8 },
  rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.separator },
  label: { fontSize: 15, flex: 1, color: color.label },
  labelDone: { color: color.secondaryLabel },
  btn: { flexDirection: "row", backgroundColor: color.tint, minHeight: 52, padding: 14, borderRadius: radius.tile, alignItems: "center", justifyContent: "center", ...shadow.floating },
  btnOff: { backgroundColor: color.gray, boxShadow: "none" },
  btnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
  cancelBtn: { alignItems: "center", justifyContent: "center", minHeight: 44, marginTop: -6 },
  cancelText: { color: color.tint, fontWeight: "600", fontSize: 16 },
});
