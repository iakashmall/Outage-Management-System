// src/components/PriorityChecklist.js
// Shows the pre-work checks a crew must review before heading to site,
// scaled to the incident's severity. Color coding:
//   High severity   -> orange
//   Medium severity  -> blue
//   Low severity     -> green
// (Critical reuses the High checklist with one extra escalation step, and
// keeps its own red badge to stay visually distinct from High.)
import { useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { color as theme, radius, shadow, tabular } from "../ui/theme";
import { CardHeader, CheckCircle, SegmentBar, Capsule } from "../ui/kit";

export const SEVERITY_COLORS = {
  Critical: "#d7382a",
  High: "#e08a1e",
  Medium: "#2f6fd6",
  Low: "#2a9d5c",
};

const CHECKLIST_ITEMS = {
  Critical: [
    "Notify control room / SCADA immediately",
    "Confirm outage isolated to feeder zone",
    "Check for critical infrastructure impact (hospitals, water, telecom)",
    "PPE Level 2 required",
    "Dispatch backup crew if ETA > 20 min",
  ],
  High: [
    "Notify control room / SCADA",
    "Confirm outage isolated to feeder zone",
    "Check for critical infrastructure impact (hospitals, water, telecom)",
    "PPE Level 2 required",
  ],
  Medium: [
    "Confirm feeder status with SCADA",
    "Verify standard PPE checked",
    "Update ETA to dispatch",
  ],
  Low: [
    "Log job details",
    "Verify standard PPE checked",
  ],
};

// onChange(allDone, items): items is [{ label, checked, at }], at = when that
// item was ticked (ISO string) or null. initial: items in that shape from an
// earlier visit (saved on the phone), ticked again by label.
export default function PriorityChecklist({ severity = "Medium", onChange, initial = null }) {
  const color = SEVERITY_COLORS[severity] || SEVERITY_COLORS.Medium;
  const items = CHECKLIST_ITEMS[severity] || CHECKLIST_ITEMS.Medium;
  // index -> the time it was ticked (truthy), or false
  const [checked, setChecked] = useState(() => {
    const done = {};
    if (Array.isArray(initial)) {
      items.forEach((label, i) => {
        const hit = initial.find((x) => x.label === label && x.checked);
        if (hit) done[i] = hit.at || true;
      });
    }
    return done;
  });

  const toggle = (i) => {
    const next = { ...checked, [i]: checked[i] ? false : new Date().toISOString() };
    setChecked(next);
    onChange?.(
      items.every((_, idx) => next[idx]),
      items.map((label, idx) => ({ label, checked: !!next[idx], at: next[idx] || null }))
    );
  };

  const doneCount = items.filter((_, i) => checked[i]).length;
  const allDone = doneCount === items.length;

  return (
    <View style={s.card}>
      <CardHeader
        icon={allDone ? "checkmark-done" : "list"}
        tint={allDone ? theme.greenSystem : color}
        title="Priority checklist"
        subtitle={allDone ? "All checks done. The job is unlocked." : "Complete every item before you can proceed with this job."}
        right={<Capsule text={severity?.toUpperCase()} tint={color} />}
      />
      <View style={s.progressRow}>
        <View style={{ flex: 1 }}><SegmentBar count={items.length} done={doneCount} tint={allDone ? theme.greenSystem : color} /></View>
        <Text style={s.progressText}>{doneCount}/{items.length}</Text>
      </View>
      <View style={s.list}>
        {items.map((item, i) => (
          <Pressable
            key={i}
            style={({ pressed }) => [s.row, i < items.length - 1 && s.rowDivider, pressed && { opacity: 0.6 }]}
            onPress={() => toggle(i)}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: !!checked[i] }}
          >
            <CheckCircle on={!!checked[i]} tint={color} />
            <Text style={[s.label, checked[i] && s.labelDone]}>{item}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: theme.surface, borderRadius: radius.tile + 4, gap: 14, ...shadow.card },
  progressRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  progressText: { fontSize: 13, fontWeight: "600", color: theme.secondaryLabel, ...tabular },
  list: { backgroundColor: theme.background, borderRadius: radius.card, paddingHorizontal: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 50, paddingVertical: 8 },
  rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.separator },
  label: { fontSize: 15, flex: 1, color: theme.label, lineHeight: 20 },
  labelDone: { color: theme.secondaryLabel },
});
