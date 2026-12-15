// src/components/QrScanner.js
import { CameraView, useCameraPermissions } from "expo-camera";
import { useState, useEffect, useRef } from "react";
import { View, Text, Pressable, TextInput, StyleSheet } from "react-native";
import { color, radius } from "../ui/theme";

export default function QrScanner({ onScan, onClose, visible = true }) {
  const [perm, requestPerm] = useCameraPermissions();
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [manualValue, setManualValue] = useState("");
  const [detectedValue, setDetectedValue] = useState("");
  const wasVisible = useRef(visible);
  const scanLockRef = useRef(false);

  useEffect(() => {
    if (visible && !wasVisible.current) {
      resetScanner();
    }
    wasVisible.current = visible;
  }, [visible]);

  function resetScanner() {
    scanLockRef.current = false;
    setDone(false);
    setError("");
    setManualValue("");
    setDetectedValue("");
  }

  if (!visible) return null;

  if (!perm) return <Text>Loading camera…</Text>;
  if (!perm.granted) {
    return (
      <View style={s.center}>
        <Text style={s.msg}>Camera access is needed to scan asset tags.</Text>
        <Pressable accessibilityRole="button" style={s.btn} onPress={requestPerm}>
          <Text style={s.btnText}>Allow camera</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={s.wrap}>
      <View>
      <CameraView
        style={s.camera}
        facing="back"
        active={!done}
        autofocus="on"
        barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
        onMountError={(mountError) => setError(mountError?.message || "Could not open the camera")}
        onCameraReady={() => {
          console.log("[QrScanner] camera ready");
          setError("");
        }}
        onBarcodeScanned={
          done
            ? undefined
            : ({ data }) => {
                if (scanLockRef.current) return;
                scanLockRef.current = true;
                console.log("[QrScanner] barcode scanned:", data);
                setDetectedValue(data);
                setDone(true);
                onScan(data);
              }
        }
      />
      <View pointerEvents="none" style={s.finder}>
        <View style={[s.corner, s.cTL]} />
        <View style={[s.corner, s.cTR]} />
        <View style={[s.corner, s.cBL]} />
        <View style={[s.corner, s.cBR]} />
      </View>
      <Text pointerEvents="none" style={s.finderHint}>{done ? "QR captured" : "Point at the asset QR tag"}</Text>
      </View>

      {detectedValue ? <Text style={s.detected}>QR detected: {detectedValue}</Text> : null}
      {error ? <Text style={s.error}>{error}</Text> : null}

      {done && (
        <Pressable accessibilityRole="button" style={s.rescanBtn} onPress={resetScanner}>
          <Text style={s.rescanText}>Scan another QR</Text>
        </Pressable>
      )}

      <View style={s.manual}>
        <Text style={s.manualLabel}>Camera not scanning?</Text>
        <TextInput
          value={manualValue}
          onChangeText={setManualValue}
          placeholder="Enter the QR value manually"
          placeholderTextColor="#8b9aad"
          style={s.input}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Pressable accessibilityRole="button"
          style={[s.btn, !manualValue.trim() && s.btnOff]}
          disabled={!manualValue.trim()}
          onPress={() => {
            if (scanLockRef.current) return;
            scanLockRef.current = true;
            setDetectedValue(manualValue.trim());
            setDone(true);
            onScan(manualValue.trim());
          }}
        >
          <Text style={s.btnText}>Use QR value</Text>
        </Pressable>
        <Pressable accessibilityRole="button"
          style={s.testBtn}
          onPress={() => {
            if (scanLockRef.current) return;
            scanLockRef.current = true;
            const testValue = JSON.stringify({
              assetId: "TEST-TRANSFORMER-001",
              serialNumber: "DEMO-QR-001",
              feeder: "FDR-17",
              assetType: "Transformer",
            });
            setDetectedValue(testValue);
            setDone(true);
            onScan(testValue);
          }}
        >
          <Text style={s.testBtnText}>Use test asset QR</Text>
        </Pressable>
      </View>

      {onClose && (
        <Pressable accessibilityRole="button"
          style={s.closeBtn}
          onPress={() => {
            resetScanner();
            onClose();
          }}
        >
          <Text style={s.closeText}>Cancel</Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  finder: { position: "absolute", top: 50, alignSelf: "center", width: 210, height: 210 },
  corner: { position: "absolute", width: 34, height: 34, borderColor: "#fff" },
  cTL: { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 14 },
  cTR: { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 14 },
  cBL: { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 14 },
  cBR: { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 14 },
  finderHint: { position: "absolute", bottom: 14, alignSelf: "center", color: "#fff", fontSize: 13, fontWeight: "600", backgroundColor: "rgba(0,0,0,0.45)", overflow: "hidden", borderRadius: 12, paddingHorizontal: 12, paddingVertical: 5 },
  wrap: { minHeight: 460, borderRadius: radius.tile + 4, overflow: "hidden", backgroundColor: "#000" },
  camera: { height: 320, width: "100%" },
  center: { padding: 24, alignItems: "center", gap: 12 },
  msg: { textAlign: "center", fontSize: 15, color: color.secondaryLabel },
  btn: { backgroundColor: color.tint, minHeight: 44, justifyContent: "center", paddingVertical: 10, paddingHorizontal: 20, borderRadius: radius.button },
  btnText: { color: "#fff", fontSize: 16, fontWeight: "600" },
  btnOff: { opacity: 0.45 },
  error: { color: "#ffb5a8", padding: 10, fontSize: 13 },
  detected: { color: "#b9fff3", paddingHorizontal: 10, paddingTop: 8, fontSize: 12 },
  rescanBtn: {
    marginHorizontal: 10,
    marginTop: 8,
    backgroundColor: "rgba(255,255,255,0.18)",
    minHeight: 44,
    justifyContent: "center",
    paddingVertical: 9,
    borderRadius: radius.button,
    alignItems: "center",
  },
  rescanText: { color: "#fff", fontWeight: "600", fontSize: 15 },
  manual: { padding: 10, gap: 8 },
  manualLabel: { color: "rgba(255,255,255,0.75)", fontSize: 13, fontWeight: "600" },
  input: { backgroundColor: "#fff", borderRadius: radius.field, minHeight: 44, paddingHorizontal: 12, paddingVertical: 9, fontSize: 16, color: color.label },
  testBtn: { alignItems: "center", paddingVertical: 9 },
  testBtnText: { color: "#b9fff3", fontSize: 13, fontWeight: "600", textDecorationLine: "underline" },
  closeBtn: {
    position: "absolute",
    top: 12,
    right: 12,
    backgroundColor: "rgba(0,0,0,.55)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.pill,
  },
  closeText: { color: "#fff", fontWeight: "600" },
});
