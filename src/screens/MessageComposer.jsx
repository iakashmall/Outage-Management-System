import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { sendJobMessage } from '../lib/api.js';
import { isRetryable } from '../lib/offlineQueue';
import { Icon } from '../ui/kit';
import { color } from '../ui/theme';
import { styles } from '../ui/appStyles';

// The crew writes to the control room. A message belongs to a job (the
// operator reads it on that incident); with several jobs the crew picks one.
// Online only: if it can't be sent the crew is told and the text stays.
export function MessageComposer({ jobs, jobId: fixedJobId, onSent, compact, onFocus }) {
  const [jobId, setJobId] = useState(fixedJobId || jobs[0]?.id || null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!fixedJobId && !jobs.some((j) => j.id === jobId)) setJobId(jobs[0]?.id || null);
  }, [jobs, jobId, fixedJobId]);
  if (!fixedJobId && !jobs.length) return <Text style={styles.assetValue}>Messages to the control room go with a job; you have no open job.</Text>;
  const send = async () => {
    const body = text.trim();
    if (!body || !jobId || busy) return;
    setBusy(true);
    setStatus('');
    try {
      const res = await sendJobMessage(jobId, body);
      if (res?.applied === false) {
        setStatus(`Not sent: ${res.reason || 'not applied'}`);
      } else {
        setText('');
        setStatus('Sent to the control room.');
        onSent?.();
      }
    } catch (err) {
      setStatus(isRetryable(err) ? 'No signal: message not sent. Try again once there is signal.' : `Not sent: ${err?.message || 'refused'}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={styles.composer}>
      {compact ? null : <Text style={styles.sectionSmall}>MESSAGE THE CONTROL ROOM</Text>}
      {!fixedJobId && jobs.length > 1 && (
        <View style={styles.composerJobs}>
          {jobs.map((j) => (
            <Pressable accessibilityRole="radio" accessibilityState={{ selected: jobId === j.id }} accessibilityLabel={`Message about ${j.id}`} key={j.id} onPress={() => setJobId(j.id)} style={[styles.composerJob, jobId === j.id && styles.composerJobOn]}>
              <Text style={[styles.composerJobText, jobId === j.id && styles.composerJobTextOn]}>{j.id}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {!fixedJobId && jobs.length === 1 && <Text style={styles.messageMeta}>About {jobs[0].id} · {jobs[0].title}</Text>}
      <View style={styles.composerRow}>
        <TextInput
          style={styles.composerField}
          value={text}
          onChangeText={setText}
          placeholder="Message the OMS operator"
          onFocus={onFocus}
          placeholderTextColor={color.tertiaryLabel}
          multiline
          maxLength={1000}
        />
        <Pressable
          style={[styles.composerSend, (!text.trim() || busy) && { backgroundColor: color.gray }]}
          onPress={send}
          disabled={!text.trim() || busy}
          accessibilityRole="button"
          accessibilityLabel={busy ? 'Sending' : 'Send message'}
        >
          {busy ? <ActivityIndicator color="#fff" size="small" /> : <Icon name="arrow-up" size={20} color="#fff" />}
        </Pressable>
      </View>
      {status ? <Text style={styles.assetValue}>{status}</Text> : null}
    </View>
  );
}
