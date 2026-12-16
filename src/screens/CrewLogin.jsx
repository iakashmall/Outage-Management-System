import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StatusBar, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as AuthSession from 'expo-auth-session';
import { getDiscovery, redirectUri, login, setBiometricEnabled } from '../lib/auth';
import { biometricUnlock } from '../lib/biometric';
import { getLockoutStatus, recordFailedAttempt, resetAttempts as resetLoginAttempts, MAX_ATTEMPTS, LOCKOUT_MS } from '../lib/lockout';
import { API_PORT, CLIENT_ID, KEYCLOAK_PORT } from '../config';
import { checkServer, getServer, setServer } from '../lib/server';
import { styles } from '../ui/appStyles';
import { logError } from '../lib/errorLog';

export function CrewLogin({ onSuccess, notice = '' }) {
  // The server was loaded from storage before this screen (restoreSession).
  const [server, setServerHost] = useState(getServer);
  const [serverDraft, setServerDraft] = useState(getServer);
  const [serverCheck, setServerCheck] = useState(null); // null | 'checking' | { api, keycloak } | { error }
  const discovery = useMemo(() => getDiscovery(), [server]);
  // offline_access: Keycloak keeps the sign-in for 30 days without contact instead of 30 minutes, so a crew who
  // was out of signal is still signed in when it comes back (src/lib/auth.js keeps them in while offline).
  // Dropped for this screen if the server refuses it (see login() in auth.js).
  const [offlineSession, setOfflineSession] = useState(true);
  const [request, , promptAsync] = AuthSession.useAuthRequest(
    {
      clientId: CLIENT_ID,
      redirectUri,
      responseType: AuthSession.ResponseType.Code,
      usePKCE: true,
      scopes: offlineSession ? ['openid', 'profile', 'offline_access'] : ['openid', 'profile'],
      // Always show the Keycloak login form: crews share phones, and a
      // leftover SSO session must not sign the next person in as the last.
      prompt: AuthSession.Prompt.Login,
    },
    discovery
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(notice); // e.g. why the crew was signed out
  const [lockStatus, setLockStatus] = useState({ locked: false, remainingMs: 0, attempts: 0 });
  const [enableBiometricNext, setEnableBiometricNext] = useState(false);

  useEffect(() => {
    getLockoutStatus().then(setLockStatus);
  }, []);

  // Keep the countdown fresh while locked.
  useEffect(() => {
    if (!lockStatus.locked) return;
    const interval = setInterval(() => getLockoutStatus().then(setLockStatus), 1000);
    return () => clearInterval(interval);
  }, [lockStatus.locked]);

  const submit = async () => {
    if (!request || busy) return;
    const current = await getLockoutStatus();
    if (current.locked) {
      setLockStatus(current);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const loginResult = await login(promptAsync, request);
      if (!loginResult?.success) {
        if (loginResult?.offlineRefused) {
          setOfflineSession(false);
          setError('The server did not allow a long sign-in. Tap Sign in again.');
          return;
        }
        if (!loginResult?.countFailure) {
          setError('Sign-in was cancelled.');
          return;
        }
        const status = await recordFailedAttempt();
        setLockStatus(status);
        setError(
          status.locked
            ? `Too many failed attempts. Locked for ${Math.ceil(LOCKOUT_MS / 60000)} minutes.`
            : `Sign-in was cancelled or failed. ${MAX_ATTEMPTS - status.attempts} attempt(s) left.`
        );
        return;
      }
      await resetLoginAttempts();
      if (enableBiometricNext) {
        const bOk = await biometricUnlock().catch(() => false);
        if (bOk) await setBiometricEnabled(true);
      }
      onSuccess();
    } catch (err) {
      logError('auth.login', err);
      const status = await recordFailedAttempt();
      setLockStatus(status);
      setError(`Could not reach the sign-in server at ${server}. Tap "Check" below to see what is unreachable.`);
    } finally {
      setBusy(false);
    }
  };

  const saveAndCheckServer = async () => {
    setServerCheck('checking');
    try {
      const host = await setServer(serverDraft);
      setServerHost(host);
      setServerDraft(host);
      setServerCheck(await checkServer());
    } catch (err) {
      setServerCheck({ error: err.message });
    }
  };

  const lockedMinutes = Math.ceil(lockStatus.remainingMs / 60000);

  return (
    <SafeAreaView style={styles.loginSafe}>
      <StatusBar barStyle="light-content" backgroundColor="#10201d" />
      <ScrollView contentContainerStyle={styles.login} keyboardShouldPersistTaps="handled">
        <Text style={styles.loginKicker}>OMS CREW</Text>
        <Text style={styles.loginTitle}>Crew sign in</Text>
        <Text style={styles.loginSubtitle}>Access your field operations workspace.</Text>

        {error ? <Text style={styles.error}>{error}</Text> : null}
        {lockStatus.locked ? (
          <Text style={styles.error}>
            Account locked after {MAX_ATTEMPTS} failed attempts. Try again in {lockedMinutes} min.
          </Text>
        ) : null}

        <Pressable accessibilityRole="checkbox"
          accessibilityState={{ checked: enableBiometricNext }}
          style={styles.checkboxRow}
          onPress={() => setEnableBiometricNext((v) => !v)}
        >
          <View style={[styles.checkbox, enableBiometricNext && styles.checkboxOn]} />
          <Text style={styles.checkboxLabel}>Enable biometric unlock next time</Text>
        </Pressable>

        <Pressable accessibilityRole="button"
          style={[styles.signIn, (!request || lockStatus.locked) && styles.btnOff]}
          disabled={!request || busy || lockStatus.locked}
          onPress={submit}
        >
          <Text style={styles.signInText}>
            {lockStatus.locked ? `Locked (${lockedMinutes} min)` : busy ? 'Signing in…' : 'Sign in with Keycloak'}
          </Text>
          <Text style={styles.signInArrow}>→</Text>
        </Pressable>

        <Pressable accessibilityRole="button" style={styles.demoBtn} onPress={onSuccess}>
          <Text style={styles.demoBtnText}>Continue in demo mode</Text>
        </Pressable>
        <Text style={styles.demoBtnHint}>
          No backend/Keycloak reachable yet? Skip sign-in and explore the app with sample jobs.
        </Text>

        <View style={styles.demo}>
          <Text style={styles.demoLabel}>OMS SERVER</Text>
          <View style={styles.serverRow}>
            <TextInput
              style={styles.serverInput}
              value={serverDraft}
              onChangeText={(text) => {
                setServerDraft(text);
                setServerCheck(null);
              }}
              placeholder="192.168.1.20"
              placeholderTextColor="#5f7b74"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
              onSubmitEditing={saveAndCheckServer}
              editable={!busy}
            />
            <Pressable accessibilityRole="button" style={styles.serverBtn} onPress={saveAndCheckServer} disabled={busy || serverCheck === 'checking'}>
              <Text style={styles.serverBtnText}>{serverCheck === 'checking' ? '…' : 'Check'}</Text>
            </Pressable>
          </View>
          {serverCheck && serverCheck !== 'checking' ? (
            serverCheck.error ? (
              <Text style={styles.error}>{serverCheck.error}</Text>
            ) : (
              <>
                <Text style={styles.demoPassword}>
                  {serverCheck.api ? '✓' : '✗'} Backend :{API_PORT}   {serverCheck.keycloak ? '✓' : '✗'} Keycloak :{KEYCLOAK_PORT}
                </Text>
                {!serverCheck.api || !serverCheck.keycloak ? (
                  <Text style={styles.error}>Not reachable — check the IP, that the service is running, and the PC firewall.</Text>
                ) : null}
              </>
            )
          ) : null}
          <Text style={styles.demoPassword}>Realm: oms-upcl · Client: oms-mobile</Text>
        </View>
        <Text style={styles.loginFooter}>Crew access only · Offline capable</Text>
      </ScrollView>
    </SafeAreaView>
  );
}
