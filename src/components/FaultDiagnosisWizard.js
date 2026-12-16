// src/components/FaultDiagnosisWizard.js
// A 3-step wizard the crew works through before closing out a job:
// symptom -> likely cause -> recommended action. Produces a small
// diagnosis summary that gets attached to the completion record.
// "Other" on any step opens a box for the reason (required); the last step
// also takes optional remarks. Sent as { symptom, cause, action,
// symptomOther?, causeOther?, actionOther?, remarks? }.
import { useState } from "react";
import { View, Text, Pressable, TextInput, StyleSheet } from "react-native";
import { color, radius, shadow, sectionHeader } from "../ui/theme";
import { Icon, CardHeader, Capsule, SegmentBar } from "../ui/kit";

const STEP_ICONS = { symptom: "pulse", cause: "search", action: "build" };

const OTHER = "Other";

const STEPS = [
  {
    key: "symptom",
    question: "What was the primary symptom?",
    options: [
      "No power at all",
      "Partial outage",
      "Flickering / voltage fluctuation",
      "Visible equipment damage",
      "Other",
    ],
  },
  {
    key: "cause",
    question: "What was the likely cause?",
    options: [
      "Blown fuse",
      "Transformer failure",
      "Line down / broken conductor",
      "Loose connection",
      "Weather damage",
      "Unknown — needs further inspection",
      OTHER,
    ],
  },
  {
    key: "action",
    question: "What action was taken?",
    options: [
      "Replaced fuse",
      "Replaced / repaired transformer",
      "Repaired / reconnected line",
      "Tightened / replaced connection",
      "Escalated to specialist crew",
      OTHER,
    ],
  },
];

export default function FaultDiagnosisWizard({ onComplete, onCancel }) {
  const [stepIndex, setStepIndex] = useState(0);
  const [answers, setAnswers] = useState({});

  const step = STEPS[stepIndex];
  const selected = answers[step.key];
  const isLast = stepIndex === STEPS.length - 1;
  const otherKey = `${step.key}Other`;
  const needsReason = selected === OTHER;
  const reason = answers[otherKey] || "";
  const canNext = !!selected && (!needsReason || reason.trim().length > 1);

  const choose = (option) => setAnswers((prev) => ({ ...prev, [step.key]: option }));
  const setText = (key, text) => setAnswers((prev) => ({ ...prev, [key]: text }));

  const next = () => {
    if (!canNext) return;
    if (isLast) {
      // Only the reasons for steps answered "Other"; blank remarks left out.
      const result = {};
      for (const { key } of STEPS) {
        result[key] = answers[key];
        if (answers[key] === OTHER) result[`${key}Other`] = answers[`${key}Other`].trim();
      }
      if (answers.remarks?.trim()) result.remarks = answers.remarks.trim();
      onComplete(result);
      return;
    }
    setStepIndex((i) => i + 1);
  };

  const back = () => {
    if (stepIndex === 0) {
      onCancel?.();
      return;
    }
    setStepIndex((i) => i - 1);
  };

  return (
    <View style={s.card}>
      <CardHeader icon={STEP_ICONS[step.key]} tint={color.redSystem} title="Fault diagnosis" subtitle={step.question} right={<Capsule text={`${stepIndex + 1} of ${STEPS.length}`} />} />
      <SegmentBar count={STEPS.length} done={stepIndex + 1} />
      <View style={s.list}>
        {step.options.map((option, i) => (
          <Pressable
            key={option}
            style={({ pressed }) => [s.option, i < step.options.length - 1 && s.optionDivider, pressed && { backgroundColor: color.fill }]}
            onPress={() => choose(option)}
            accessibilityRole="radio"
            accessibilityState={{ selected: selected === option }}
          >
            <Text style={[s.optionText, selected === option && s.optionTextOn]}>{option}</Text>
            {selected === option ? <Icon name="checkmark" size={22} color={color.tint} /> : null}
          </Pressable>
        ))}
      </View>
      {needsReason && (
        <TextInput
          style={s.input}
          value={reason}
          onChangeText={(text) => setText(otherKey, text)}
          placeholder="Type the reason (required)"
          placeholderTextColor="#9aa8bb"
          multiline
          autoFocus
          maxLength={300}
        />
      )}
      {isLast && (
        <>
          <Text style={s.label}>REMARKS (OPTIONAL)</Text>
          <TextInput
            style={[s.input, s.remarks]}
            value={answers.remarks || ""}
            onChangeText={(text) => setText("remarks", text)}
            placeholder="Anything the control room should know about this fault"
            placeholderTextColor="#9aa8bb"
            multiline
            maxLength={1000}
          />
        </>
      )}
      <View style={s.navRow}>
        <Pressable accessibilityRole="button" style={s.backBtn} onPress={back}>
          <Text style={s.backBtnText}>{stepIndex === 0 ? "Cancel" : "Back"}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={[s.nextBtn, !canNext && s.nextBtnOff]} disabled={!canNext} onPress={next}>
          <Text style={s.nextBtnText}>{isLast ? "Confirm diagnosis" : "Next"}</Text>
          <Icon name={isLast ? "checkmark" : "chevron-forward"} size={18} color="#fff" style={{ marginLeft: 4 }} />
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.tile + 4, gap: 14, ...shadow.card },
  list: { backgroundColor: color.background, borderRadius: radius.card, overflow: "hidden" },
  option: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 50, paddingHorizontal: 14, paddingVertical: 10 },
  optionDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.separator },
  optionText: { fontSize: 16, color: color.label, flex: 1 },
  optionTextOn: { color: color.tint, fontWeight: "600" },
  label: { ...sectionHeader, fontSize: 12, marginTop: 4 },
  input: { backgroundColor: color.background, borderWidth: 1, borderColor: color.separator, borderRadius: radius.field, padding: 12, fontSize: 16, color: color.label, minHeight: 44, textAlignVertical: "top" },
  remarks: { minHeight: 70 },
  navRow: { flexDirection: "row", gap: 10, marginTop: 2 },
  backBtn: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 52, padding: 12, borderRadius: radius.tile, backgroundColor: color.fill },
  backBtnText: { color: color.tint, fontSize: 16, fontWeight: "600" },
  nextBtn: { flex: 2, flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 52, padding: 12, borderRadius: radius.tile, backgroundColor: color.tint, ...shadow.floating },
  nextBtnOff: { backgroundColor: color.gray, boxShadow: "none" },
  nextBtnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
});
