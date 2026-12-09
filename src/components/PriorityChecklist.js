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
import { color, radius, shadow } from "../ui/theme";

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

  return (
    <View style={[s.card, { borderColor: color }]}>
      <View style={s.headerRow}>
        <Text style={s.title}>Priority checklist</Text>
        <View style={[s.badge, { backgroundColor: color }]}>
          <Text style={s.badgeText}>{severity?.toUpperCase()}</Text>
        </View>
      </View>
      <Text style={s.hint}>Complete every item before you can proceed with this job.</Text>
      {items.map((item, i) => (
        <Pressable
          key={i}
          style={s.row}
          onPress={() => toggle(i)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: !!checked[i] }}
        >
          <View style={[s.box, { borderColor: color }, checked[i] && { backgroundColor: color }]}>
            {checked[i] && <Text style={s.tick}>✓</Text>}
          </View>
          <Text style={s.label}>{item}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  card: {
    padding: 16,
    backgroundColor: color.surface,
    borderRadius: radius.card,
    borderWidth: 1.5,
    gap: 12,
    ...shadow.card,
  },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  title: { fontSize: 17, fontWeight: "600", color: color.label },
  hint: { fontSize: 12, color: color.secondaryLabel },
  badge: { borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 },
  badgeText: { color: "#fff", fontSize: 11, fontWeight: "700", letterSpacing: 0.4 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 },
  box: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  tick: { color: "#fff", fontSize: 12, fontWeight: "700" },
  label: { fontSize: 15, flex: 1, color: color.label },
});
