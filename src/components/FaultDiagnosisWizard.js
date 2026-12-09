// src/components/FaultDiagnosisWizard.js
// A 3-step wizard the crew works through before closing out a job:
// symptom -> likely cause -> recommended action. Produces a small
// diagnosis summary that gets attached to the completion record.
// "Other" on any step opens a box for the reason (required); the last step
// also takes optional remarks. Sent as { symptom, cause, action,
// symptomOther?, causeOther?, actionOther?, remarks? }.
import { useState } from "react";
import { View, Text, Pressable, TextInput, StyleSheet } from "react-native";
import { color, radius, shadow, tabular, sectionHeader } from "../ui/theme";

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
      <View style={s.headerRow}>
        <Text style={s.title}>Fault diagnosis</Text>
        <Text style={s.stepCount}>{stepIndex + 1} / {STEPS.length}</Text>
      </View>
      <Text style={s.question}>{step.question}</Text>
      {step.options.map((option) => (
        <Pressable
          key={option}
          style={[s.option, selected === option && s.optionOn]}
          onPress={() => choose(option)}
        >
          <Text style={[s.optionText, selected === option && s.optionTextOn]}>{option}</Text>
        </Pressable>
      ))}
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
        <Pressable style={s.backBtn} onPress={back}>
          <Text style={s.backBtnText}>{stepIndex === 0 ? "Cancel" : "Back"}</Text>
        </Pressable>
        <Pressable style={[s.nextBtn, !canNext && s.nextBtnOff]} disabled={!canNext} onPress={next}>
          <Text style={s.nextBtnText}>{isLast ? "Confirm diagnosis" : "Next"}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: { padding: 16, backgroundColor: color.surface, borderRadius: radius.card, gap: 12, ...shadow.card },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  title: { fontSize: 17, fontWeight: "600", color: color.label },
  stepCount: { fontSize: 13, color: color.secondaryLabel, fontWeight: "500", ...tabular },
  question: { fontSize: 15, color: color.label, fontWeight: "600", marginBottom: 2 },
  option: { borderWidth: 1.5, borderColor: "transparent", backgroundColor: color.fill, borderRadius: radius.button, minHeight: 44, justifyContent: "center", padding: 12 },
  optionOn: { borderColor: color.tint, backgroundColor: color.tintFill },
  optionText: { fontSize: 15, color: color.label },
  optionTextOn: { color: color.tint, fontWeight: "600" },
  label: { ...sectionHeader, fontSize: 12, marginTop: 4 },
  input: { borderWidth: 1, borderColor: color.separator, borderRadius: radius.field, padding: 12, fontSize: 16, color: color.label, minHeight: 44, textAlignVertical: "top" },
  remarks: { minHeight: 70 },
  navRow: { flexDirection: "row", gap: 10, marginTop: 6 },
  backBtn: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 50, padding: 12, borderRadius: radius.button, backgroundColor: color.fill },
  backBtnText: { color: color.tint, fontSize: 16, fontWeight: "600" },
  nextBtn: { flex: 2, alignItems: "center", justifyContent: "center", minHeight: 50, padding: 12, borderRadius: radius.button, backgroundColor: color.tint },
  nextBtnOff: { backgroundColor: color.gray },
  nextBtnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
});
