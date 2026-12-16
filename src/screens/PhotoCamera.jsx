import { useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { color } from '../ui/theme';
import { styles } from '../ui/appStyles';

export function PhotoCamera({ tag, onCapture, onClose }) {
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!permission) return <Text style={styles.assetValue}>Loading camera…</Text>;
  if (!permission.granted) {
    return (
      <View style={styles.photoCameraPermission}>
        <Text style={styles.assetValue}>Camera access is required to capture job evidence.</Text>
        <Pressable accessibilityRole="button" style={styles.primaryBtn} onPress={requestPermission}>
          <Text style={styles.primaryBtnText}>Allow camera</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={onClose}>
          <Text style={styles.secondaryBtnText}>Cancel</Text>
        </Pressable>
      </View>
    );
  }

  const capture = async () => {
    if (!cameraRef.current || busy) return;
    setBusy(true);
    setError('');
    try {
      // No base64 here: lib/photos.js shrinks the file first and encodes only
      // the small copy for upload.
      const photo = await cameraRef.current.takePictureAsync({ quality: 0.7 });
      await onCapture(photo);
    } catch (err) {
      setError(err?.message || 'Could not capture the photo.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.photoCamera}>
      <View>
        <CameraView ref={cameraRef} style={styles.photoCameraPreview} facing="back" />
        {tag ? <Text style={styles.photoCameraTag} pointerEvents="none">{tag.toUpperCase()} · lat/long added</Text> : null}
      </View>
      {error ? <Text style={styles.photoCameraError}>{error}</Text> : null}
      <View style={styles.photoCameraActions}>
        <Pressable style={styles.photoCameraSide} onPress={onClose} disabled={busy} accessibilityRole="button">
          <Text style={styles.photoCameraCancel}>Cancel</Text>
        </Pressable>
        <Pressable onPress={capture} disabled={busy} accessibilityRole="button" accessibilityLabel={busy ? 'Saving photo' : 'Capture photo'}
          style={({ pressed }) => [styles.shutterRing, pressed && { transform: [{ scale: 0.94 }] }]}>
          <View style={[styles.shutter, busy && { backgroundColor: 'rgba(255,255,255,0.5)' }]}>
            {busy ? <ActivityIndicator color={color.tint} /> : null}
          </View>
        </Pressable>
        <View style={styles.photoCameraSide} />
      </View>
    </View>
  );
}
