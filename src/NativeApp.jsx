import { useEffect, useState, useCallback, useMemo, useRef, Component } from 'react';
import {
  ActivityIndicator,
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import * as AuthSession from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Network from 'expo-network';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  getDiscovery,
  redirectUri,
  login,
  restoreSession,
  onSessionEnded,
  logout as authLogout,
  isAuthenticated,
  myCrewId,
  isBiometricEnabled,
  setBiometricEnabled,
} from './lib/auth';
import { biometricUnlock } from './lib/biometric';
import { getLockoutStatus, recordFailedAttempt, resetAttempts as resetLoginAttempts, MAX_ATTEMPTS, LOCKOUT_MS } from './lib/lockout';
import { API_PORT, CLIENT_ID, KEYCLOAK_PORT, JOB_POLL_INTERVAL_MS } from './config';
import { reportTrackingState, getCurrentCrew, fetchMyJobs, clearJobCache, updateJobStatus, getJobMessages, getJobPhotos, getCrewMessages, saveAssetScan, getAssetScans, isNotYourJob, postJobCompletion, postJobChecklist, reopenJob, getWorkOrder, startWorkOrder, closeWorkOrder, sendJobMessage, requestReassignment, getReassignRequest, reportJobSeen } from './lib/api.js';
import { getLocation } from './lib/location';
import { uploadCapturedPhoto } from './lib/photos';
import { siteBlock, SITE_STATUSES } from './lib/siteCheck';
import { loadDraft, saveDraft, clearDraft, saveLastPage, loadLastPage } from './lib/jobDraft';
import { setupAlerts, findNewJobs, findNewMessages, alertNewJobs, alertNewMessages, reportDelivered, isOwnMessage } from './lib/alerts';
import { watchMessages } from './lib/liveMessages';
import { queueUpdate, queueScan, queueCompletion, queueChecklist, queueWorkOrder, keepUndeliveredCompletion, getUndeliveredCompletion, clearUndeliveredCompletion, isRetryable, isRefusal, flushQueue, getQueueLength, getQueueItems, pendingPhotoRoom, MAX_PENDING_PHOTOS, PHOTO_FILE_MISSING } from './lib/offlineQueue';
import { localDate, workOrderId, viewWorkOrder, dayJobs, summarize, startPayload, closePayload, cleanMembers } from './lib/workOrder';
import { getCachedWorkOrder, cacheWorkOrder, getPendingWorkOrder, setPendingWorkOrder, getLastMembers, saveLastMembers, clearWorkOrderCache } from './lib/workOrderStore';
import DailyWorkOrder from './components/DailyWorkOrder';
import { SUBMITTED_LABEL, VERIFY_WAIT_LABEL, awaitingVerification, RESTORED_CHOICES, isCompleted, canSendCompletion, canResendCompletion, canReopen, isReadOnly, completionPayload, serverJobUpdate } from './lib/jobFlow';
import { startCrewTracking, stopCrewTracking, autoStartCrewTracking, setTrackingPausedByCrew, isLocationServiceOn } from './lib/backgroundLocation';
import { flushLocations, getPendingLocationCount } from './lib/locationQueue';
import { downloadPack } from './lib/offlineMap/areaStore';
import CrewMap from './components/CrewMap';
import { usingMapTestServer } from './lib/mapServer';
import { checkServer, getServer, setServer } from './lib/server';
import SafetyChecklist from './components/SafetyChecklist';
import QrScanner from './components/QrScanner';
import * as PriorityChecklistModule from './components/PriorityChecklist';
const PriorityChecklist = PriorityChecklistModule.default || PriorityChecklistModule;
import FaultDiagnosisWizard from './components/FaultDiagnosisWizard';
import PartsPicker from './components/PartsPicker';
import CrewLeadSignOff from './components/CrewLeadSignOff';
import PlannedOutagePanel from './components/PlannedOutagePanel';
import { getPlannedOutage, updatePlannedJobStatus } from './lib/api.js';
import { gateFor } from './lib/plannedOutage';
import { color, radius, shadow, tabular, sectionHeader, water, barGlass } from './ui/theme';
import { Icon, PressableScale, IconTile, IconCircle, NavBar, CardHeader, SegmentBar, Capsule, StatusTracker, ListRow, Callout } from './ui/kit';
import { BlurView, BlurTargetView } from 'expo-blur';

WebBrowser.maybeCompleteAuthSession();

const FALLBACK_JOBS = [
  { id: 'JOB-1005', title: 'Pending Line Inspection', address: 'Mussoorie Road, Dehradun', coordinates: { lat: 30.3606, lon: 78.0647 }, severity: 'High', status: 'Pending Acceptance', customers: 386, distance: '1.6 km' },
  { id: 'JOB-1001', title: 'Transformer Failure', address: 'Rajpur Road, Dehradun', coordinates: { lat: 30.3476, lon: 78.0808 }, severity: 'Critical', status: 'Acknowledged', customers: 842, distance: '2.4 km' },
  { id: 'JOB-1002', title: 'Line Fault', address: 'Haridwar Road, Rishikesh', coordinates: { lat: 30.3136, lon: 78.0322 }, severity: 'High', status: 'En Route', customers: 531, distance: '5.8 km' },
];

const NEXT_STATUS = {
  'Pending Acceptance': 'Acknowledged',
  Acknowledged: 'En Route',
  'En Route': 'On Site',
  'On Site': 'Work Started',
  'Work Started': 'Work Finished',
  'Work Finished': null,
  'Work Complete': null,
  // OMS-03: returned for correction by the control room; the crew starts again.
  'Requires Revisit': 'En Route',
};

// The app's last step is 'Work Finished'; the server stores it as
// 'Work Complete', and dashboard-closed jobs come back Completed/Closed.
const DONE_STATUSES = ['work finished', 'work complete', 'completed', 'closed'];
// A finished fault job counts as done only once the control room verified it.
const isJobDone = (job) => DONE_STATUSES.includes(String(job.status).toLowerCase()) && !awaitingVerification(job);

// Jobs the control room cancelled: listed under Pending Sync until the crew
// dismisses them (ids kept on the phone), never under My Jobs.
const DISMISSED_CANCELLED_KEY = 'oms-dismissed-cancelled';
// When the crew last opened the Messages screen (for the unread count).
const MESSAGES_READ_KEY = 'oms-messages-read-at';
// Fallback message poll: every 15 s while the live socket is down, at most
// once a minute while it is up (the socket already delivers each message).
const MESSAGE_POLL_MS = 15000;
const MESSAGE_POLL_LIVE_MS = 60000;
const GLIMPSE_MS = 8000;

// Which watermark a photo gets: before work starts it is the "work started"
// photo, from then on the "work finished" one.
const photoStage = (job) => (['Work Started', 'Work Finished', 'Work Complete'].includes(job.status) ? 'work_finished' : 'work_started');
const PHOTO_STAGE_LABEL = { work_started: 'Work started photo', work_finished: 'Work finished photo' };
const fmtLatLon = (loc) => (Number.isFinite(loc?.lat) && Number.isFinite(loc?.lon) ? `${loc.lat.toFixed(6)}, ${loc.lon.toFixed(6)}` : null);

// Fault diagnosis answer, with the typed reason when "Other" was picked.
const diagText = (diagnosis, key) => (diagnosis?.[key] === 'Other' && diagnosis[`${key}Other`] ? `Other: ${diagnosis[`${key}Other`]}` : diagnosis?.[key]);

// Pending = still to do, so Total = Pending + Done.
const JOB_FILTERS = {
  all: { section: 'ALL JOBS', empty: 'No jobs assigned.', test: () => true },
  pending: { section: 'PENDING JOBS', empty: 'No pending jobs.', test: (job) => !isJobDone(job) },
  done: { section: 'JOBS DONE', empty: 'No jobs done yet.', test: isJobDone },
};

// Severity color coding: High -> orange, Medium -> blue, Low -> green,
// Critical -> red. Kept local (not imported) so this file can never crash
// due to a missing/misnamed export in another file.
const severityColors = { Critical: '#d7382a', High: '#e08a1e', Medium: '#2f6fd6', Low: '#2a9d5c' };
const WEEKDAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
const TAB_ICONS = { Dashboard: 'home', Today: 'calendar', Jobs: 'briefcase', Map: 'map', Profile: 'person-circle' };
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MAX_JOB_PHOTOS = 25;
// Job status tracker on the incident screen (look only; the order mirrors
// NEXT_STATUS). NEXT_ICON = glyph on the big status button.
const JOB_TRACKER = [
  { key: 'Acknowledged', label: 'Accepted', icon: 'checkmark' },
  { key: 'En Route', label: 'En Route', icon: 'car' },
  { key: 'On Site', label: 'On Site', icon: 'location' },
  { key: 'Work Started', label: 'Working', icon: 'construct' },
  { key: 'Work Finished', label: 'Finished', icon: 'flag' },
];
const NEXT_ICON = { Acknowledged: 'checkmark-circle', 'En Route': 'car', 'On Site': 'location', 'Work Started': 'construct', 'Work Finished': 'flag' };

// The offline map pack and GPS uploads need either a real login or the
// no-auth map test server (MAP_TEST_SERVER in config.js).
const canUseMapServer = () => isAuthenticated() || usingMapTestServer;

// OMS-03 planning info from dispatch: priority and estimated duration.
function jobPlanLine(job) {
  const parts = [];
  if (job.priority) parts.push(`Priority: ${job.priority}${job.medical ? ' (Medical)' : ''}`);
  if (job.estimatedDurationMin) parts.push(`Est. ${job.estimatedDurationMin} min`);
  return parts.join(' · ');
}

// Why a status update was dropped instead of retried.
const itemLabel = (item) => (item.type === 'photo' ? `${item.id} photo` : item.type === 'scan' ? `${item.id} QR scan`
  : item.type === 'completion' ? `${item.id} completion form` : item.type === 'wo-start' ? `${item.id} start of day`
  : item.type === 'wo-close' ? `${item.id} end of day` : item.type === 'checklist' ? `${item.id} priority checklist` : `${item.id} → ${item.status}`);

function droppedUpdateNotice(item) {
  const what = itemLabel(item);
  if (item.code === PHOTO_FILE_MISSING) return `${what} was lost on the phone and was NOT sent. Take it again.`;
  return isNotYourJob(item)
    ? `${what} was not sent: this job was reassigned to another crew.`
    : `${what} was refused by the server: ${item.message || 'unknown reason'}`;
}

// Notices pile up (one per line) until the crew dismisses them, so a later
// one doesn't hide an earlier one they haven't read yet.
const appendNotice = (prev, msg) =>
  !msg || prev.split('\n').includes(msg) ? prev : [prev, msg].filter(Boolean).join('\n');

// Shown on the main screens and inside the job screen (a Modal covers the
// main screen), so a refusal is seen wherever the crew is.
function NoticeBanner({ notice, onDismiss }) {
  if (!notice) return null;
  return (
    <Pressable style={styles.noticeBanner} onPress={onDismiss} accessibilityLabel="Dismiss notice">
      <Text style={styles.noticeText}>{notice}</Text>
      <Text style={styles.noticeDismiss}>Tap to dismiss</Text>
    </Pressable>
  );
}

// A short heads-up at the top of the screen for a new job or a message from
// the control room (the phone notification plays the sound). Tap opens it.
function GlimpseBanner({ glimpse, onPress, onDismiss }) {
  if (!glimpse) return null;
  return (
    <Pressable style={[styles.glimpse, glimpse.kind === 'job' && styles.glimpseJob]} onPress={onPress} accessibilityRole="button" accessibilityLabel={`${glimpse.title}. ${glimpse.text}`}>
      <View style={{ flex: 1 }}>
        <Text style={styles.glimpseTitle} numberOfLines={1}>{glimpse.title}</Text>
        <Text style={styles.glimpseText} numberOfLines={2}>{glimpse.text}</Text>
      </View>
      <Pressable onPress={onDismiss} hitSlop={10} accessibilityLabel="Dismiss">
        <Text style={styles.glimpseClose}>×</Text>
      </Pressable>
    </Pressable>
  );
}

function timeAgo(timestamp) {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hr ago`;
}

// True while the on-screen keyboard is up. Android runs edge-to-edge, so the
// window is not resized for the keyboard: screens with a text box wrap their
// content in a KeyboardAvoidingView and hide bottom bars while typing.
function useKeyboardVisible() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setVisible(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setVisible(false));
    return () => { show.remove(); hide.remove(); };
  }, []);
  return visible;
}

export default function NativeApp() {
  return (
    <SafeAreaProvider>
      <AppErrorBoundary>
        <NativeAppScreen />
      </AppErrorBoundary>
    </SafeAreaProvider>
  );
}

// Catches render/runtime errors anywhere below it and shows the actual
// error message on screen instead of a silent blank page — makes it much
// easier to diagnose crashes that only happen after login.
class AppErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error('NativeApp crashed:', error, info?.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <SafeAreaView style={[styles.safe, styles.center, { padding: 24 }]}>
          <Text style={{ fontSize: 16, fontWeight: '800', color: '#d7382a', marginBottom: 10 }}>
            App crashed
          </Text>
          <Text style={{ fontSize: 13, color: '#33465f', textAlign: 'center' }}>
            {String(this.state.error?.message || this.state.error)}
          </Text>
        </SafeAreaView>
      );
    }
    return this.props.children;
  }
}

function NativeAppScreen() {
  const insets = useSafeAreaInsets();
  const [checkingSession, setCheckingSession] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [needsBiometric, setNeedsBiometric] = useState(false);
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [biometricError, setBiometricError] = useState('');
  const [biometricOn, setBiometricOn] = useState(false);
  const [trackingOn, setTrackingOn] = useState(false);
  const [trackingBusy, setTrackingBusy] = useState(false);
  const [pendingLocations, setPendingLocations] = useState(0);
  const [crew, setCrew] = useState({ name: 'Crew Gamma-2', role: 'Field Technician', id: 'C003' });
  const [jobs, setJobs] = useState(FALLBACK_JOBS);
  const [tab, setTab] = useState('Dashboard');
  const [jobFilter, setJobFilter] = useState('all');
  const [activeJob, setActiveJob] = useState(null);
  // Set by a job's "Navigate to site" ({ jobId, at }) or an asset scan's
  // "Show on map" ({ lat, lon, title, at }): the Map tab opens on it.
  // Cleared from the nav bar.
  const [mapNav, setMapNav] = useState(null);
  const [mapNavigating, setMapNavigating] = useState(false); // the Map tab is navigating to a site
  const [mapFocus, setMapFocus] = useState(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingItems, setPendingItems] = useState([]);
  const [crewMessages, setCrewMessages] = useState([]);
  const [messagesVisible, setMessagesVisible] = useState(false);
  const inboxScrollRef = useRef(null);
  const [messagesReadAt, setMessagesReadAt] = useState(0);
  const [glimpse, setGlimpse] = useState(null); // { kind: 'job' | 'message', title, text, jobId }
  const [dismissedCancelled, setDismissedCancelled] = useState([]);
  // Short notice for things done to the crew's work by someone else, e.g. a
  // job reassigned to another crew (OMS-03).
  const [notice, setNotice] = useState('');
  // OMS-03 daily work order: the server's last answer and a start / end of
  // day still waiting in pending sync (see lib/workOrder.js viewWorkOrder).
  const [workDate, setWorkDate] = useState(() => localDate());
  // The page content the floating tab bar blurs (Android needs a target view).
  const blurTargetRef = useRef(null);
  const [workOrderServer, setWorkOrderServer] = useState(null);
  const [workOrderLocal, setWorkOrderLocal] = useState(null);
  const [lastMembers, setLastMembers] = useState([]);
  const [workOrderBusy, setWorkOrderBusy] = useState(false);
  const addNotice = useCallback((msg) => setNotice((prev) => appendNotice(prev, msg)), []);
  // Cancelled jobs leave My Jobs (and every count) for Pending Sync.
  const liveJobs = useMemo(() => jobs.filter((j) => !j.cancelled), [jobs]);
  const cancelledJobs = useMemo(() => jobs.filter((j) => j.cancelled && !dismissedCancelled.includes(j.id)), [jobs, dismissedCancelled]);
  const glimpseTimer = useRef(null);
  const showGlimpse = useCallback((g) => {
    setGlimpse(g);
    clearTimeout(glimpseTimer.current);
    glimpseTimer.current = setTimeout(() => setGlimpse(null), GLIMPSE_MS);
  }, []);
  useEffect(() => () => clearTimeout(glimpseTimer.current), []);
  useEffect(() => {
    AsyncStorage.getItem(DISMISSED_CANCELLED_KEY).then((raw) => setDismissedCancelled(raw ? JSON.parse(raw) : [])).catch(() => {});
    AsyncStorage.getItem(MESSAGES_READ_KEY).then((raw) => setMessagesReadAt(Number(raw) || 0)).catch(() => {});
  }, []);
  const dismissCancelled = useCallback((jobId) => {
    setDismissedCancelled((cur) => {
      // Only ids of jobs still on the list are worth keeping.
      const next = [...cur.filter((id) => jobs.some((j) => j.id === id)), jobId];
      AsyncStorage.setItem(DISMISSED_CANCELLED_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, [jobs]);
  // True while the job list is the server's answer (not the FALLBACK_JOBS
  // placeholder or the offline cache), so a missing job really means it was
  // taken away rather than that the network is down.
  const jobsSyncedRef = useRef(false);
  const [backStack, setBackStack] = useState([]);
  const [forwardStack, setForwardStack] = useState([]);
  const pageRef = useRef({ tab: 'Dashboard', jobId: null });

  const openPage = useCallback((page) => {
    const current = pageRef.current;
    if (current.tab === page.tab && current.jobId === page.jobId) return;
    setBackStack((stack) => [...stack, current]);
    setForwardStack([]);
    pageRef.current = page;
    saveLastPage(page);
    setTab(page.tab);
    setActiveJob(page.jobId ? jobs.find((job) => job.id === page.jobId) || null : null);
  }, [jobs]);

  const goBack = useCallback(() => {
    setBackStack((stack) => {
      const previous = stack[stack.length - 1];
      if (!previous) return stack;
      setForwardStack((forward) => [...forward, pageRef.current]);
      pageRef.current = previous;
      saveLastPage(previous);
      setTab(previous.tab);
      setActiveJob(previous.jobId ? jobs.find((job) => job.id === previous.jobId) || null : null);
      return stack.slice(0, -1);
    });
  }, [jobs]);

  const goForward = useCallback(() => {
    setForwardStack((stack) => {
      const next = stack[stack.length - 1];
      if (!next) return stack;
      setBackStack((back) => [...back, pageRef.current]);
      pageRef.current = next;
      saveLastPage(next);
      setTab(next.tab);
      setActiveJob(next.jobId ? jobs.find((job) => job.id === next.jobId) || null : null);
      return stack.slice(0, -1);
    });
  }, [jobs]);

  // Try to resume a previous Keycloak session on cold start. Guarded so a
  // slow/unavailable native module (e.g. secure storage on web) can never
  // leave the app stuck on the loading spinner. If the crew member has
  // opted in to biometric unlock, a restored session is held behind a
  // Face ID/fingerprint prompt rather than granted automatically.
  useEffect(() => {
    let settled = false;
    const finish = async (restored) => {
      if (settled) return;
      settled = true;
      if (restored && (await isBiometricEnabled().catch(() => false))) {
        setNeedsBiometric(true);
        setCheckingSession(false);
        return;
      }
      setAuthenticated(restored);
      setCheckingSession(false);
    };
    restoreSession()
      .then(finish)
      .catch(() => finish(false));
    const timeout = setTimeout(() => finish(false), 4000);
    return () => clearTimeout(timeout);
  }, []);

  useEffect(() => {
    if (authenticated) isBiometricEnabled().then(setBiometricOn).catch(() => {});
  }, [authenticated]);

  // Tracking starts by itself once a crew is signed in (asking for location
  // permission the first time), so dispatch sees every crew on duty without
  // anyone having to remember the Tracking button. The crew can still switch
  // it off; that holds until they sign in again. Demo mode never tracks.
  // Why tracking is not running (null while it runs): a reason reported to
  // dispatch, plus the error text when starting failed, shown in a banner.
  const [trackingReason, setTrackingReason] = useState(null);
  const [trackingError, setTrackingError] = useState('');
  const trackingRef = useRef({ on: false, reason: null });
  const startingRef = useRef(false);
  const applyTracking = useCallback((on, reason = null, error = '') => {
    trackingRef.current = { on, reason: on ? null : reason };
    setTrackingOn(on);
    setTrackingReason(on ? null : reason);
    setTrackingError(on ? '' : error);
  }, []);

  const runAutoStart = useCallback(async () => {
    if (!isAuthenticated() || startingRef.current) return;
    startingRef.current = true;
    setTrackingBusy(true);
    const crewId = myCrewId();
    let error = '';
    const { on, reason } = await autoStartCrewTracking(crewId).catch((err) => {
      // Not a permission problem (those come back as a reason): e.g. Android
      // refusing to start the foreground service. Keep the real message.
      error = err?.message || String(err);
      console.warn('[tracking] start failed:', error);
      return { on: false, reason: 'start_failed' };
    });
    // Re-reported on every start so dispatch's view heals after an offline
    // report was lost; the backend only alerts on a change.
    reportTrackingState(crewId, on ? 'on' : 'off', reason).catch(() => {});
    applyTracking(on, reason, error);
    setTrackingBusy(false);
    startingRef.current = false;
  }, [applyTracking]);

  useEffect(() => {
    if (authenticated) runAutoStart();
  }, [authenticated, runAutoStart]);

  // Whenever signed in (every 20 s and when the app comes back to the
  // front): warn the crew and dispatch if the phone's Location switch is off,
  // and retry tracking that failed to start, e.g. after the crew granted the
  // permission in Settings. A crew who switched tracking off is left alone.
  const [locationOff, setLocationOff] = useState(false);
  const locationOffRef = useRef(null);
  useEffect(() => {
    if (!authenticated || !isAuthenticated()) {
      locationOffRef.current = null;
      setLocationOff(false);
      return undefined;
    }
    const crewId = myCrewId();
    // Retries only on returning to the app or Location coming back, never on
    // the timer, so a permission prompt can't pop up every 20 s.
    const check = async (returned = false) => {
      const off = !(await isLocationServiceOn());
      const wasKnown = locationOffRef.current !== null;
      const changed = off !== locationOffRef.current;
      locationOffRef.current = off;
      setLocationOff(off);
      const { on, reason } = trackingRef.current;
      if (off) {
        if (changed) reportTrackingState(crewId, 'off', 'location_services_off').catch(() => {});
      } else if (!on && reason !== 'turned_off') {
        if (returned || (changed && wasKnown)) runAutoStart();
      } else if (changed && wasKnown && on) {
        reportTrackingState(crewId, 'on').catch(() => {});
      }
    };
    check();
    const timer = setInterval(() => check(), 20000);
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') check(true); });
    return () => { clearInterval(timer); sub.remove(); };
  }, [authenticated, runAutoStart]);

  const openAppSettings = useCallback(() => { Linking.openSettings().catch(() => {}); }, []);

  const openLocationSettings = useCallback(() => {
    if (Platform.OS === 'android') {
      Linking.sendIntent('android.settings.LOCATION_SOURCE_SETTINGS').catch(() => Linking.openSettings());
    } else {
      Linking.openSettings().catch(() => {});
    }
  }, []);

  const handleBiometricUnlock = useCallback(async () => {
    setBiometricBusy(true);
    setBiometricError('');
    try {
      const ok = await biometricUnlock();
      if (ok) {
        setNeedsBiometric(false);
        setAuthenticated(true);
      } else {
        setBiometricError('Unlock failed or was cancelled.');
      }
    } catch {
      setBiometricError('Biometric unlock is unavailable on this device.');
    } finally {
      setBiometricBusy(false);
    }
  }, []);

  // Auto-prompt once as soon as the lock screen appears.
  useEffect(() => {
    if (needsBiometric) handleBiometricUnlock();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsBiometric]);

  const toggleBiometric = useCallback(async () => {
    if (biometricOn) {
      await setBiometricEnabled(false);
      setBiometricOn(false);
      return;
    }
    const ok = await biometricUnlock().catch(() => false);
    if (ok) {
      await setBiometricEnabled(true);
      setBiometricOn(true);
    }
  }, [biometricOn]);

  const toggleTracking = useCallback(async () => {
    if (trackingBusy) return;
    console.log('[toggleTracking] pressed, current state:', trackingOn);
    setTrackingBusy(true);
    try {
      if (trackingOn) {
        console.log('[toggleTracking] stopping...');
        await stopCrewTracking();
        await setTrackingPausedByCrew(true);
        console.log('[toggleTracking] stopped.');
        applyTracking(false, 'turned_off');
        reportTrackingState(crew.id, 'off', 'turned_off').catch(() => {});
        return;
      }
      console.log('[toggleTracking] starting, crew.id =', crew.id);
      await setTrackingPausedByCrew(false);
      const { on, reason } = await startCrewTracking(crew.id);
      console.log('[toggleTracking] startCrewTracking returned:', on, reason);
      applyTracking(on, reason);
      reportTrackingState(crew.id, on ? 'on' : 'off', reason).catch(() => {});
    } catch (err) {
      const error = err?.message || String(err);
      console.log('[toggleTracking] ERROR:', error);
      applyTracking(false, 'start_failed', error);
      reportTrackingState(crew.id, 'off', 'start_failed').catch(() => {});
    } finally {
      setTrackingBusy(false);
    }
  }, [trackingOn, trackingBusy, crew.id]);

  // Off duty = not tracked: signing out stops tracking (points already
  // recorded still upload) and the next sign-in starts it again.
  const signOut = useCallback(async () => {
    // Report before the token is cleared, but never let a dead network hold
    // up signing out.
    await Promise.race([
      reportTrackingState(myCrewId(), 'off', 'signed_out').catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    await stopCrewTracking().catch(() => {});
    await setTrackingPausedByCrew(false);
    applyTracking(false, 'signed_out');
    await authLogout();
    await clearJobCache();
    await clearWorkOrderCache();
    setWorkOrderServer(null);
    setLastMembers([]);
    // Nothing of this crew's session may carry over to the next sign-in on
    // the same phone (a stale notice, or an open job closed as "reassigned").
    jobsSyncedRef.current = false;
    pageRef.current = { ...pageRef.current, jobId: null };
    setActiveJob(null);
    setJobs(FALLBACK_JOBS);
    setNotice('');
    setAuthenticated(false);
  }, [applyTracking]);

  // Keycloak rejected the refresh token (expired or revoked), possibly after restoreSession stopped waiting:
  // back to the sign-in screen, instead of a job list whose every request fails with 401.
  useEffect(() => onSessionEnded(() => { signOut().catch(() => {}); }), [signOut]);

  // OMS-03: today's work order. The date is the phone's, so the screen moves
  // to the new day by itself after midnight. Offline, the last answer stays.
  const loadWorkOrder = useCallback(async () => {
    const date = localDate();
    setWorkDate(date);
    const [cached, pending, members] = await Promise.all([getCachedWorkOrder(), getPendingWorkOrder(), getLastMembers()]);
    setWorkOrderLocal(pending);
    setLastMembers(members);
    if (cached) setWorkOrderServer((current) => current || cached);
    try {
      const { workOrder } = await getWorkOrder(date);
      if (workOrder) {
        setWorkOrderServer(workOrder);
        cacheWorkOrder(workOrder);
      }
    } catch {
      // no signal: keep showing the cached work order
    }
  }, []);

  const refresh = useCallback(() => {
    if (!authenticated) return;
    getCurrentCrew().then(setCrew).catch(() => {});
    loadWorkOrder().catch(() => {});
    fetchMyJobs()
      .then(({ jobs: items, fromServer }) => {
        if (!Array.isArray(items)) return;
        // From the server an empty list is a real answer: the crew's last job
        // may have been reassigned. The offline fallback is only used when it
        // has something to show, and never counts as a server answer.
        if (!fromServer && !items.length) return;
        jobsSyncedRef.current = fromServer;
        setJobs(items);
        if (fromServer && isAuthenticated()) {
          // The dashboard sees the phone got each job; a new one rings.
          reportDelivered(items);
          findNewJobs(myCrewId(), items).then((fresh) => {
            if (!fresh.length) return;
            alertNewJobs(fresh);
            showGlimpse({
              kind: 'job',
              title: fresh.length === 1 ? `New job assigned: ${fresh[0].id}` : `${fresh.length} new jobs assigned`,
              text: fresh.length === 1 ? [fresh[0].severity, fresh[0].title, fresh[0].address].filter(Boolean).join(' · ') : fresh.map((j) => j.id).join(', '),
              jobId: fresh[0].id,
            });
          }).catch(() => {});
        }
      })
      .catch(() => {});
  }, [authenticated, loadWorkOrder, showGlimpse]);

  // Phone notifications (sound) need a channel and the crew's permission.
  useEffect(() => {
    if (authenticated && isAuthenticated()) setupAlerts();
  }, [authenticated]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // On start, reopen the page the crew had open (tab, and the job if it is
  // still theirs), once the job list is first loaded.
  const pageRestored = useRef(false);
  useEffect(() => {
    if (pageRestored.current || !authenticated || !jobs.length) return;
    pageRestored.current = true;
    loadLastPage().then((page) => {
      if (!page || pageRef.current.tab !== 'Dashboard' || pageRef.current.jobId) return; // the crew already moved on
      const job = page.jobId ? jobs.find((j) => j.id === page.jobId && !j.cancelled) : null;
      if (page.jobId && !job) return;
      pageRef.current = { tab: page.tab, jobId: job ? job.id : null };
      setTab(page.tab);
      setActiveJob(job);
    });
  }, [authenticated, jobs]);

  // The open job screen is a snapshot. When a refresh shows the job is no
  // longer this crew's (rebalanced or reassigned by dispatch), close it so
  // the crew doesn't keep working on, or updating, another crew's job.
  useEffect(() => {
    if (!activeJob || !jobsSyncedRef.current) return;
    const fresh = jobs.find((j) => j.id === activeJob.id);
    const me = isAuthenticated() ? myCrewId() : null;
    const movedAway = !!(fresh && me && fresh.assignedCrewId && fresh.assignedCrewId !== me);
    if (fresh?.cancelled) {
      pageRef.current = { ...pageRef.current, jobId: null };
      setActiveJob(null);
      addNotice(`${fresh.id} was cancelled by the control room. It is listed under Pending Sync.`);
      return;
    }
    if (fresh && !movedAway) {
      // OMS-03: the open job screen follows the server's lock state, and the
      // status the control room set (returned for correction, locked).
      setActiveJob((current) => {
        if (!current || current.id !== fresh.id) return current;
        const serverDriven = fresh.locked || fresh.status === 'Requires Revisit';
        // The site position can change (dispatch corrects the incident's
        // location); the On Site check must measure against the new one.
        const samePlace = current.coordinates?.lat === fresh.coordinates?.lat && current.coordinates?.lon === fresh.coordinates?.lon;
        if (samePlace && current.locked === fresh.locked && current.undoUntil === fresh.undoUntil && current.incidentStatus === fresh.incidentStatus && (!serverDriven || current.status === fresh.status)) return current;
        if (fresh.status === 'Requires Revisit' && current.status !== 'Requires Revisit') {
          addNotice(`${fresh.id} was returned by the control room. Read their message and redo the job.`);
        }
        return { ...current, coordinates: fresh.coordinates, locked: fresh.locked, undoUntil: fresh.undoUntil, incidentStatus: fresh.incidentStatus, ...(serverDriven ? { status: fresh.status } : {}) };
      });
      return;
    }
    pageRef.current = { ...pageRef.current, jobId: null };
    setActiveJob(null);
    addNotice(`This job was reassigned: ${activeJob.id} is no longer assigned to your crew.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobs]);

  // OMS messages arrive live over the backend socket; the poll is the
  // fallback for when the socket is down.
  useEffect(() => {
    if (!authenticated || !isAuthenticated() || !crew.id) {
      setCrewMessages([]);
      return undefined;
    }
    let cancelled = false;
    let live = false;
    let lastLoad = 0;
    const loadMessages = () => {
      lastLoad = Date.now();
      getCrewMessages(crew.id)
        .then(async (items) => {
          if (cancelled || !Array.isArray(items)) return;
          setCrewMessages(items);
          const fresh = await findNewMessages(crew.id, items);
          if (cancelled || !fresh.length) return;
          alertNewMessages(fresh);
          const last = fresh[fresh.length - 1];
          showGlimpse({
            kind: 'message',
            title: fresh.length === 1 ? `Message from ${last.sender || 'control room'}` : `${fresh.length} new messages from the control room`,
            text: `${last.job_id ? last.job_id + ': ' : ''}${last.body}`,
            jobId: last.job_id || null,
          });
        })
        .catch(() => {});
    };
    loadMessages();
    const interval = setInterval(() => {
      if (!live || Date.now() - lastLoad >= MESSAGE_POLL_LIVE_MS) loadMessages();
    }, MESSAGE_POLL_MS);
    const unwatch = watchMessages(loadMessages, (up) => { live = up; });
    return () => {
      cancelled = true;
      clearInterval(interval);
      unwatch();
    };
  }, [authenticated, crew.id, showGlimpse]);

  const unreadMessages = crewMessages.filter((m) => !isOwnMessage(m) && Date.parse(m.ts) > messagesReadAt).length;
  const openMessages = useCallback(() => {
    const now = Date.now();
    setMessagesReadAt(now);
    AsyncStorage.setItem(MESSAGES_READ_KEY, String(now)).catch(() => {});
    setMessagesVisible(true);
  }, []);
  const reloadMessages = useCallback(() => {
    if (!crew.id || !isAuthenticated()) return Promise.resolve();
    return getCrewMessages(crew.id).then((items) => Array.isArray(items) && setCrewMessages(items)).catch(() => {});
  }, [crew.id]);

  // The glimpse opens what it is about: the job, or the messages.
  const openGlimpse = useCallback(() => {
    const g = glimpse;
    setGlimpse(null);
    if (!g) return;
    if (g.kind === 'job' && g.jobId && jobs.some((j) => j.id === g.jobId)) {
      setMessagesVisible(false);
      openPage({ tab: 'Dashboard', jobId: g.jobId });
    } else {
      openMessages();
    }
  }, [glimpse, jobs, openPage, openMessages]);

  const reloadPending = useCallback(() => getQueueItems()
    .then((items) => {
      setPendingItems(items);
      setPendingCount(items.length);
    })
    .catch(() => {}), []);

  // Send pending-sync items (status changes, photos, QR scans made without
  // signal): on sign-in, as soon as the network comes back, and every 30 s.
  const syncPending = useCallback(() => {
    if (!authenticated) return Promise.resolve();
    // Demo mode has no real backend to flush against, and re-fetching demo
    // jobs would just overwrite locally-advanced statuses — only refresh the
    // pending list for display.
    if (!isAuthenticated()) return reloadPending();
    return flushQueue()
      .then((result) => {
        (result?.dropped ?? []).forEach((item) => addNotice(droppedUpdateNotice(item)));
        // OMS-03: accepted by the server but not applied (late, or the job is locked).
        (result?.notApplied ?? []).forEach((item) => addNotice(`${itemLabel(item)} ${item.reason}`));
        return reloadPending();
      })
      .then(refresh)
      .catch(() => {});
  }, [authenticated, refresh, reloadPending, addNotice]);

  useEffect(() => {
    if (!authenticated) return undefined;
    syncPending();
    const interval = setInterval(syncPending, JOB_POLL_INTERVAL_MS);
    const subscription = Network.addNetworkStateListener((state) => {
      // isConnected, not internet reachability: the server may be on a
      // local network (the PC hotspot) with no internet behind it.
      if (state.isConnected) syncPending();
    });
    return () => {
      clearInterval(interval);
      subscription.remove();
    };
  }, [authenticated, syncPending]);

  // Upload GPS fixes recorded while offline: immediately when the network
  // comes back, plus a periodic retry. The background task also flushes on
  // each new fix; this covers the "app open, crew parked at a site" case
  // where no new fix arrives to trigger it.
  useEffect(() => {
    if (!authenticated || !canUseMapServer()) return undefined;
    const flush = () => flushLocations().then((r) => setPendingLocations(r.remaining)).catch(() => {});
    getPendingLocationCount().then(setPendingLocations).catch(() => {});
    flush();
    const interval = setInterval(flush, 60000);
    const subscription = Network.addNetworkStateListener((state) => {
      if (state.isConnected) flush(); // flushLocations re-checks reachability itself
    });
    return () => {
      clearInterval(interval);
      subscription.remove();
    };
  }, [authenticated]);

  // Fetch/refresh the offline map pack automatically, but only on Wi-Fi
  // (it's tens of MB). A no-op when the installed pack is already current.
  useEffect(() => {
    if (!authenticated || !canUseMapServer()) return;
    Network.getNetworkStateAsync()
      .then((state) => {
        if (state.type === Network.NetworkStateType.WIFI) {
          downloadPack().catch(() => {});
        }
      })
      .catch(() => {});
  }, [authenticated]);

  // OMS-03: the server decides. Take over its status, lock and undo window
  // from an answer, and say so when an update was not applied.
  const applyServerJob = useCallback((jobId, res) => {
    const { fields, notice } = serverJobUpdate(res);
    if (fields) {
      setJobs((current) => current.map((j) => (j.id === jobId ? { ...j, ...fields } : j)));
      setActiveJob((current) => (current?.id === jobId ? { ...current, ...fields } : current));
    }
    if (notice) addNotice(`${jobId} ${notice}`);
  }, [addNotice]);

  // opts.location: a position the caller already took (the site check), so
  // the crew does not wait for a second GPS fix.
  const handleAdvance = useCallback(async (job, nextStatus, opts = {}) => {
    const hasFix = Number.isFinite(opts.location?.lat) && Number.isFinite(opts.location?.lon);
    // OMS-01: a gated planned-outage status change (Work Started / Work
    // Finished) goes to the server first and the screen moves only once it
    // was accepted. Never queued: the server would refuse a stale one, and it
    // would sit in Pending Sync forever. Throws so the job screen can say so.
    if (opts.onlineOnly) {
      const location = hasFix ? opts.location : await getLocation();
      try {
        await updatePlannedJobStatus(job.id, nextStatus, location);
      } catch (err) {
        if (isNotYourJob(err)) refresh(); // the job screen closes once the list drops it
        throw err;
      }
      setJobs((current) => current.map((j) => (j.id === job.id ? { ...j, status: nextStatus } : j)));
      setActiveJob((current) => current?.id === job.id ? { ...current, status: nextStatus } : current);
      return;
    }
    // The screen moves at once; the position is taken after, so the crew
    // never waits on GPS to see the tap land.
    setJobs((current) => current.map((j) => (j.id === job.id ? { ...j, status: nextStatus } : j)));
    setActiveJob((current) => current?.id === job.id ? { ...current, status: nextStatus } : current);
    const location = hasFix ? opts.location : await getLocation();

    // Demo mode has no real backend to sync with — queue immediately so
    // the pending-sync section actually shows something, instead of the
    // update silently "succeeding" against nothing.
    const enqueue = async () => {
      // The crew that made the update goes with it, so the server can refuse
      // it if the job moves to another crew meanwhile.
      await queueUpdate({ id: job.id, status: nextStatus, location, crewId: isAuthenticated() ? myCrewId() : null, queuedAt: Date.now() });
      await reloadPending();
    };
    if (!isAuthenticated()) {
      await enqueue();
      return;
    }

    // Older updates still waiting: this one goes behind them, so the server
    // gets them in the order the crew made them.
    if ((await getQueueLength()) > 0) {
      await enqueue();
      syncPending();
      return;
    }
    try {
      applyServerJob(job.id, await updateJobStatus(job.id, nextStatus, location));
    } catch (err) {
      if (isRefusal(err)) {
        // Refused (e.g. 409 NOT_YOUR_JOB): queueing would only be refused
        // again. Undo the optimistic status and re-read the job list.
        setJobs((current) => current.map((j) => (j.id === job.id ? { ...j, status: job.status } : j)));
        setActiveJob((current) => current?.id === job.id ? { ...current, status: job.status } : current);
        addNotice(droppedUpdateNotice({ id: job.id, status: nextStatus, code: err.code, message: err.message }));
        refresh();
        return;
      }
      // Network or server error: keep it and retry.
      await enqueue();
    }
  }, [refresh, addNotice, reloadPending, syncPending, applyServerJob]);

  // "Mark On Site" on the map when the crew reaches the site: the same fresh
  // GPS site check as the job screen (the server checks it too), then the
  // job opens so the crew carries on with the photo and Work Started.
  // Returns null when done, else the message for the map to show.
  const markOnSiteFromMap = useCallback(async (job) => {
    const here = await getLocation({ allowCached: false, fresh: true }).catch(() => ({}));
    const blocked = siteBlock(job, 'On Site', here);
    if (blocked) return blocked;
    await handleAdvance(job, 'On Site', { location: here });
    openPage({ tab: 'Jobs', jobId: job.id });
    return null;
  }, [handleAdvance, openPage]);

  // OMS-03: start or end the crew's day. Sent at once when there is signal
  // and nothing older is waiting; otherwise queued behind the waiting items
  // (so the day ends after the job updates it reports on). Returns true when
  // the Today screen can go back to the work order view.
  const sendWorkOrder = useCallback(async (kind, payload) => {
    const crewId = isAuthenticated() ? myCrewId() : crew.id;
    const woId = workOrderId(crewId, payload.date);
    const what = kind === 'start' ? 'start of day' : 'end of day';
    const keepOffline = async () => {
      if (!(await queueWorkOrder(kind, woId, crewId, payload))) return false;
      await setPendingWorkOrder(crewId, payload.date, kind, payload);
      setWorkOrderLocal(await getPendingWorkOrder());
      await reloadPending();
      addNotice(`No signal: the ${what} is saved on the phone and will be sent automatically.`);
      return true;
    };
    setWorkOrderBusy(true);
    try {
      if (isAuthenticated() && (await getQueueLength()) > 0) {
        const queued = await keepOffline();
        syncPending();
        return queued;
      }
      const res = await (kind === 'start' ? startWorkOrder : closeWorkOrder)(payload, crewId);
      if (res?.workOrder) {
        setWorkOrderServer(res.workOrder);
        cacheWorkOrder(res.workOrder);
      }
      if (res?.applied === false) addNotice(`${woId}: ${what} not applied: ${res.reason}`);
      return true;
    } catch (err) {
      if (isRefusal(err)) {
        addNotice(`${woId}: ${what} refused: ${err.message}`);
        return false;
      }
      return keepOffline();
    } finally {
      setWorkOrderBusy(false);
    }
  }, [crew.id, addNotice, reloadPending, syncPending]);

  const startDay = useCallback(async ({ members, checks, note }) => {
    const location = await getLocation().catch(() => null);
    const crewId = isAuthenticated() ? myCrewId() : crew.id;
    const payload = startPayload({ crewId, date: localDate(), members, checks, note, location });
    saveLastMembers(payload.members);
    setLastMembers(payload.members);
    return sendWorkOrder('start', payload);
  }, [crew.id, sendWorkOrder]);

  const endDay = useCallback(({ open, reasons, notes, remarks, signOff }) => {
    const crewId = isAuthenticated() ? myCrewId() : crew.id;
    return sendWorkOrder('close', closePayload({ crewId, date: workDate, open, reasons, notes, remarks, signOff }));
  }, [crew.id, workDate, sendWorkOrder]);

  const workOrder = viewWorkOrder({ crewId: isAuthenticated() ? myCrewId() : crew.id, date: workDate, server: workOrderServer, local: workOrderLocal });

  if (checkingSession) {
    return (
      <SafeAreaView style={[styles.safe, styles.center]}>
        <ActivityIndicator size="large" color={color.tint} />
      </SafeAreaView>
    );
  }

  if (needsBiometric) {
    return (
      <SafeAreaView style={[styles.loginSafe, styles.center, { padding: 24 }]}>
        <Text style={styles.loginTitle}>🔒</Text>
        <Text style={[styles.loginTitle, { fontSize: 20, marginTop: 12 }]}>Unlock OMS Crew</Text>
        <Text style={[styles.loginSubtitle, { textAlign: 'center' }]}>
          Confirm it's you with Face ID / fingerprint to resume your session.
        </Text>
        {biometricError ? <Text style={styles.error}>{biometricError}</Text> : null}
        <Pressable style={[styles.signIn, { marginTop: 20 }]} disabled={biometricBusy} onPress={handleBiometricUnlock}>
          <Text style={styles.signInText}>{biometricBusy ? 'Checking…' : 'Try again'}</Text>
          <Text style={styles.signInArrow}>→</Text>
        </Pressable>
        <Pressable
          style={styles.demoBtn}
          onPress={async () => {
            await signOut();
            setNeedsBiometric(false);
          }}
        >
          <Text style={styles.demoBtnText}>Sign out instead</Text>
        </Pressable>
      </SafeAreaView>
    );
  }

  if (!authenticated) {
    return <CrewLogin onSuccess={() => setAuthenticated(true)} />;
  }

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
      <StatusBar barStyle="dark-content" backgroundColor={color.background} />
      {/* Hidden while navigating on the map: the road needs the room. */}
      {tab === 'Map' && mapNavigating ? null : (
      <View style={styles.header}>
        <View style={styles.headerTop}>
          <View style={styles.headerIdentity}>
            <View style={styles.avatar}>
              <Text style={styles.avatarText}>{String(crew.name || crew.id || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()}</Text>
            </View>
            <Text style={[styles.crewName, { flex: 1 }]} numberOfLines={1}>{crew.name} <Text style={styles.role}>· {crew.id}</Text></Text>
          </View>
          <View style={styles.headerRight}>
            <View style={styles.historyControls}>
              <Pressable style={[styles.historyButton, !backStack.length && styles.historyButtonOff]} disabled={!backStack.length} onPress={goBack} accessibilityLabel="Go back">
                <Icon name="chevron-back" size={18} color={color.tint} />
              </Pressable>
              <Pressable style={[styles.historyButton, !forwardStack.length && styles.historyButtonOff]} disabled={!forwardStack.length} onPress={goForward} accessibilityLabel="Go forward">
                <Icon name="chevron-forward" size={18} color={color.tint} />
              </Pressable>
            </View>
            {!isAuthenticated() && (
              <View style={styles.demoBadge}>
                <Text style={styles.demoBadgeText}>DEMO MODE</Text>
              </View>
            )}
            {pendingCount > 0 && (
              <View style={styles.pendingBadge}>
                <Text style={styles.pendingText}>{pendingCount} queued</Text>
              </View>
            )}
          </View>
        </View>
        <View style={styles.actionBar}>
          {isAuthenticated() && (
            <HeaderAction
              label="Messages"
              icon="chatbubble-ellipses"
              count={unreadMessages}
              onPress={openMessages}
              accessibilityLabel="Open OMS messages"
            />
          )}
          {isAuthenticated() && (
            <HeaderAction
              label="Biometric"
              icon="finger-print"
              on={biometricOn}
              onPress={toggleBiometric}
              accessibilityLabel={biometricOn ? 'Biometric unlock is on, tap to turn off' : 'Turn on biometric unlock'}
            />
          )}
          <HeaderAction
            label={trackingBusy ? 'Updating…' : 'Tracking'}
            icon="navigate"
            on={trackingOn}
            count={pendingLocations}
            onPress={toggleTracking}
            disabled={trackingBusy}
            accessibilityLabel={
              (trackingOn ? 'Location tracking is on, tap to turn off' : 'Turn on location tracking') +
              (pendingLocations > 0 ? `, ${pendingLocations} locations saved offline` : '')
            }
          />
          <HeaderAction
            label="Sign out"
            icon="log-out-outline"
            danger
            onPress={signOut}
            accessibilityLabel="Sign out"
          />
        </View>
      </View>
      )}
      {(() => {
        // One warning at a time, most fixable first. None when the crew
        // switched tracking off themselves (the Tracking button shows that).
        let banner = null;
        if (locationOff) {
          banner = { title: 'Location is off', text: "Dispatch can't see where you are. Tap to turn on Location.", onPress: openLocationSettings };
        } else if (trackingReason === 'permission_denied' || trackingReason === 'background_permission_denied') {
          banner = {
            title: 'Location permission needed',
            text: trackingReason === 'background_permission_denied'
              ? 'Tap, open Permissions > Location and choose "Allow all the time".'
              : 'Tap, open Permissions > Location and allow location.',
            onPress: openAppSettings,
          };
        } else if (trackingReason === 'start_failed') {
          banner = { title: "Tracking couldn't start", text: `${trackingError || 'Unknown error'}. Tap to try again.`, onPress: runAutoStart };
        }
        if (!banner || (trackingBusy && !locationOff)) return null;
        return (
          <Pressable style={styles.locationOffBanner} onPress={banner.onPress} accessibilityRole="button" accessibilityLabel={`${banner.title}. ${banner.text}`}>
            <Text style={styles.locationOffTitle}>{banner.title}</Text>
            <Text style={styles.locationOffText}>{banner.text}</Text>
          </Pressable>
        );
      })()}
      <GlimpseBanner glimpse={glimpse} onPress={openGlimpse} onDismiss={() => setGlimpse(null)} />
      {tab === 'Map' ? (
        // The map fills the screen between the header and the floating bottom bar (58 tall, 8 above the inset, 8 gap).
        <View style={{ flex: 1, paddingBottom: mapNavigating ? insets.bottom : 74 + insets.bottom }}>
          {notice ? <View style={styles.mapNotice}><NoticeBanner notice={notice} onDismiss={() => setNotice('')} /></View> : null}
          <CrewMap jobs={liveJobs} crew={crew} navRequest={mapNav} focus={mapFocus} onMarkOnSite={markOnSiteFromMap} onNavigatingChange={setMapNavigating} />
        </View>
      ) : (
      <BlurTargetView ref={blurTargetRef} style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: 110 + insets.bottom }]}>
        <NoticeBanner notice={notice} onDismiss={() => setNotice('')} />
        {tab === 'Dashboard' ? (
          <>
            <Text style={styles.eyebrow}>{WEEKDAYS[new Date().getDay()]}, {new Date().getDate()} {MONTHS[new Date().getMonth()]}</Text>
            <Text style={styles.title}>Today&apos;s field work</Text>
            <Text style={styles.subtitle}>Priority outages assigned to your crew.</Text>
            <WorkOrderCard workOrder={workOrder} jobs={liveJobs} date={workDate} onPress={() => openPage({ tab: 'Today', jobId: null })} />
            <JobStats
              jobs={liveJobs}
              onSelect={(filter) => {
                setJobFilter(filter);
                openPage({ tab: 'Jobs' });
              }}
            />

            {(pendingItems.length > 0 || cancelledJobs.length > 0) && (
              <View style={styles.pendingSection}>
                <View style={styles.pendingSectionHeader}>
                  <Text style={styles.pendingSectionTitle}>PENDING SYNC</Text>
                  <View style={styles.pendingCountPill}>
                    <Text style={styles.pendingCountPillText}>{pendingItems.length + cancelledJobs.length}</Text>
                  </View>
                </View>
                {pendingItems.length > 0 && (
                <Text style={styles.pendingSectionSubtitle}>
                  Saved on the phone with no signal. They're sent automatically, with the time you made them, once there is signal.
                </Text>
                )}
                {cancelledJobs.map((job) => (
                  <View key={`cancelled-${job.id}`} style={styles.pendingItemRow}>
                    <View style={[styles.pendingDot, styles.cancelledDot]} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.pendingItemTitle}>{job.id} · Cancelled by control room</Text>
                      <Text style={styles.pendingItemMeta}>{job.title} · {job.address}. No more updates are sent for it.</Text>
                    </View>
                    <Pressable style={styles.pendingDismiss} onPress={() => dismissCancelled(job.id)} accessibilityLabel={`Dismiss cancelled job ${job.id}`}>
                      <Text style={styles.pendingDismissText}>OK</Text>
                    </Pressable>
                  </View>
                ))}
                {pendingItems.map((item, i) => (
                  <View key={`${item.id}-${item.queuedAt ?? i}`} style={styles.pendingItemRow}>
                    <View style={styles.pendingDot} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.pendingItemTitle}>
                        {item.type === 'photo' ? `${item.id} · Photo` : item.type === 'scan' ? `${item.id} · QR scan ${item.scan?.assetId ?? ''}` : item.type === 'completion' ? `${item.id} · Completion form` : item.type === 'wo-start' ? `${item.id} · Start of day` : item.type === 'wo-close' ? `${item.id} · End of day` : item.type === 'checklist' ? `${item.id} · Priority checklist` : `${item.id} → ${item.status}`}
                      </Text>
                      <Text style={styles.pendingItemMeta}>
                        {item.queuedAt ? `Queued ${timeAgo(item.queuedAt)}` : 'Queued offline'}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            )}

            <Text style={styles.section}>MY JOBS</Text>
            {!liveJobs.length ? <Text style={styles.mapEmpty}>No jobs assigned.</Text> : null}
            {liveJobs.map((job) => (
              <JobCard key={job.id} job={job} onPress={() => openPage({ tab: 'Dashboard', jobId: job.id })} />
            ))}
          </>
        ) : tab === 'Today' ? (
          <DailyWorkOrder
            crew={crew}
            jobs={liveJobs}
            date={workDate}
            workOrder={workOrder}
            lastMembers={lastMembers}
            busy={workOrderBusy}
            onStart={startDay}
            onEnd={endDay}
            onOpenJob={(job) => openPage({ tab: 'Today', jobId: job.id })}
          />
        ) : tab === 'Jobs' ? (
          <NativeJobsPage
            jobs={liveJobs}
            filter={jobFilter}
            onFilter={setJobFilter}
            onPressJob={(job) => openPage({ tab: 'Jobs', jobId: job.id })}
          />
        ) : tab === 'Profile' ? (
          <ProfileScreen crew={crew} jobs={liveJobs} onLogout={signOut} />
        ) : (
          <View style={styles.empty}>
            <Text style={styles.title}>{tab}</Text>
            <Text style={styles.subtitle}>This field workspace is ready for your next assignment.</Text>
          </View>
        )}
      </ScrollView>
      </BlurTargetView>
      )}
      {/* Navigating on the map: full screen, like Google Maps (End brings the bar back). */}
      {tab === 'Map' && mapNavigating ? null : (
      <View style={[styles.nav, { bottom: 8 + insets.bottom }]}>
        <BlurView
          intensity={70}
          tint="light"
          blurMethod={tab === 'Map' ? 'none' : 'dimezisBlurViewSdk31Plus'}
          blurTarget={tab === 'Map' ? undefined : blurTargetRef}
          style={styles.navGlass}
        />
        {['Dashboard', 'Today', 'Jobs', 'Map', 'Profile'].map((item) => (
          <Pressable
            key={item}
            onPress={() => {
              setMapNav(null);
              setMapFocus(null);
              openPage({ tab: item, jobId: null });
            }}
            style={[styles.navItem, tab === item && styles.navItemActive]}
          >
            <Icon name={tab === item ? TAB_ICONS[item] : `${TAB_ICONS[item]}-outline`} size={22} color={tab === item ? color.tint : color.secondaryLabel} />
            <Text style={[styles.navText, tab === item && styles.navActive]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
              {item}
            </Text>
          </Pressable>
        ))}
      </View>
      )}

      <Modal visible={!!activeJob} animationType="slide" onRequestClose={goBack}>
        {activeJob && (
          <JobDetail
            job={activeJob}
            crew={crew}
            onClose={goBack}
            onAdvance={handleAdvance}
            onServerJob={applyServerJob}
            notice={notice}
            onDismissNotice={() => setNotice('')}
            onQueued={reloadPending}
            onMessageSent={reloadMessages}
            crewMessages={crewMessages}
            glimpse={glimpse}
            onGlimpse={openGlimpse}
            onDismissGlimpse={() => setGlimpse(null)}
            onNavigate={(job) => {
              setMapFocus(null);
              setMapNav({ jobId: job.id, at: Date.now() });
              openPage({ tab: 'Map', jobId: null });
            }}
            onShowOnMap={(point) => {
              setMapNav(null);
              setMapFocus({ ...point, at: Date.now() });
              openPage({ tab: 'Map', jobId: null });
            }}
          />
        )}
      </Modal>
      <Modal visible={messagesVisible} animationType="slide" onRequestClose={() => setMessagesVisible(false)}>
        <SafeAreaView style={styles.detailSafe}>
          <NavBar
            title="Messages"
            right={(
              <Pressable onPress={() => setMessagesVisible(false)} hitSlop={8} accessibilityRole="button">
                <Text style={styles.navDone}>Done</Text>
              </Pressable>
            )}
          />
          <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
          <ScrollView
            ref={inboxScrollRef}
            style={{ flex: 1 }}
            contentContainerStyle={styles.detailContent}
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={() => inboxScrollRef.current?.scrollToEnd({ animated: false })}
          >
            <Text style={styles.subtitle}>Messages for {crew.name}&apos;s assigned jobs.</Text>
            {!crewMessages.length ? <Text style={styles.mapEmpty}>No OMS messages yet.</Text> : null}
            {crewMessages.map((item) => (
              <View key={item.id} style={[styles.bubble, isOwnMessage(item) ? styles.bubbleOwn : styles.bubbleThem]}>
                <Text style={[styles.messageBody, isOwnMessage(item) && styles.bubbleOwnText]}>{item.body}</Text>
                <Text style={[styles.messageMeta, isOwnMessage(item) && styles.bubbleOwnMeta]}>{isOwnMessage(item) ? 'You' : item.sender} · {item.job_id} · {new Date(item.ts).toLocaleString()}</Text>
              </View>
            ))}
          </ScrollView>
          {isAuthenticated() && (
            <View style={styles.composerBar}>
              <MessageComposer compact jobs={liveJobs.filter((j) => !isJobDone(j))} onSent={reloadMessages} />
            </View>
          )}
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

// The crew writes to the control room. A message belongs to a job (the
// operator reads it on that incident); with several jobs the crew picks one.
// Online only: if it can't be sent the crew is told and the text stays.
function MessageComposer({ jobs, jobId: fixedJobId, onSent, compact, onFocus }) {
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
            <Pressable key={j.id} onPress={() => setJobId(j.id)} style={[styles.composerJob, jobId === j.id && styles.composerJobOn]}>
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

// OMS-03: the day's work order at a glance on the Dashboard; opens Today.
function WorkOrderCard({ workOrder, jobs, date, onPress }) {
  const summary = summarize(dayJobs(jobs, date));
  const status = workOrder?.status || 'not_started';
  const text = status === 'not_started'
    ? 'Day not started. Tap to start your day.'
    : status === 'started'
      ? `${summary.done} of ${summary.total} jobs done today`
      : 'Day ended.';
  // Calendar tile (look only), from the work date 'YYYY-MM-DD'.
  const parsed = new Date(`${date}T00:00:00`);
  const day = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return (
    <PressableScale style={[styles.woCard, status === 'not_started' ? styles.woCardTodo : status === 'started' ? null : styles.woCardDone]} onPress={onPress} accessibilityRole="button" accessibilityLabel={`Today's work order. ${text}`}>
      <View style={styles.woRow}>
        <View style={styles.woCal}>
          <Text style={styles.woCalMonth}>{MONTHS[day.getMonth()]}</Text>
          <Text style={styles.woCalDay}>{day.getDate()}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.woCardTitle}>TODAY&apos;S WORK ORDER{workOrder?.pendingSync ? ' · WAITING TO SYNC' : ''}</Text>
          <Text style={styles.woCardText}>{text}</Text>
        </View>
        <Icon name={status === 'not_started' ? 'play-circle' : status === 'started' ? 'chevron-forward' : 'checkmark-circle'} size={status === 'started' ? 22 : 30} color="#fff" />
      </View>
      {status === 'started' && summary.total > 0 ? (
        <View style={styles.woProgress}>
          <View style={[styles.woProgressFill, { width: `${Math.round((summary.done / summary.total) * 100)}%` }]} />
        </View>
      ) : null}
    </PressableScale>
  );
}

function JobStats({ jobs, active, onSelect }) {
  const count = (filter) => String(jobs.filter(JOB_FILTERS[filter].test).length);
  return (
    <View style={styles.stats}>
      <Stat value={count('all')} label="Total jobs" icon="briefcase" tone={color.tint} active={active === 'all'} onPress={() => onSelect('all')} />
      <Stat value={count('pending')} label="Pending jobs" icon="time" tone={color.orange} active={active === 'pending'} onPress={() => onSelect('pending')} />
      <Stat value={count('done')} label="Jobs done" icon="checkmark-done" tone={color.green} active={active === 'done'} onPress={() => onSelect('done')} />
    </View>
  );
}

function NativeJobsPage({ jobs, filter, onFilter, onPressJob }) {
  const { section, empty, test } = JOB_FILTERS[filter] || JOB_FILTERS.all;
  const shown = jobs.filter(test);

  return (
    <>
      <Text style={styles.title}>Jobs</Text>
      <Text style={styles.subtitle}>Track every assignment and its current status.</Text>
      <JobStats jobs={jobs} active={filter} onSelect={onFilter} />
      <Text style={styles.section}>{section}</Text>
      {!shown.length ? <Text style={styles.mapEmpty}>{empty}</Text> : null}
      {shown.map((job) => (
        <JobCard key={job.id} job={job} onPress={() => onPressJob(job)} />
      ))}
    </>
  );
}

function CrewLogin({ onSuccess }) {
  // The server was loaded from storage before this screen (restoreSession).
  const [server, setServerHost] = useState(getServer);
  const [serverDraft, setServerDraft] = useState(getServer);
  const [serverCheck, setServerCheck] = useState(null); // null | 'checking' | { api, keycloak } | { error }
  const discovery = useMemo(() => getDiscovery(), [server]);
  const [request, , promptAsync] = AuthSession.useAuthRequest(
    {
      clientId: CLIENT_ID,
      redirectUri,
      responseType: AuthSession.ResponseType.Code,
      usePKCE: true,
      scopes: ['openid', 'profile'],
      // Always show the Keycloak login form: crews share phones, and a
      // leftover SSO session must not sign the next person in as the last.
      prompt: AuthSession.Prompt.Login,
    },
    discovery
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
    } catch {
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

        <Pressable
          style={styles.checkboxRow}
          onPress={() => setEnableBiometricNext((v) => !v)}
        >
          <View style={[styles.checkbox, enableBiometricNext && styles.checkboxOn]} />
          <Text style={styles.checkboxLabel}>Enable biometric unlock next time</Text>
        </Pressable>

        <Pressable
          style={[styles.signIn, (!request || lockStatus.locked) && styles.btnOff]}
          disabled={!request || busy || lockStatus.locked}
          onPress={submit}
        >
          <Text style={styles.signInText}>
            {lockStatus.locked ? `Locked (${lockedMinutes} min)` : busy ? 'Signing in…' : 'Sign in with Keycloak'}
          </Text>
          <Text style={styles.signInArrow}>→</Text>
        </Pressable>

        <Pressable style={styles.demoBtn} onPress={onSuccess}>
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
            <Pressable style={styles.serverBtn} onPress={saveAndCheckServer} disabled={busy || serverCheck === 'checking'}>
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

// One chip in the header's action bar. `on` shows a status dot (green = on),
// `count` a small bubble, `danger` the red sign-out style.
function HeaderAction({ label, icon, on, count, danger, onPress, disabled, accessibilityLabel }) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.action,
        on && styles.actionOn,
        danger && styles.actionDanger,
        pressed && styles.actionPressed,
        disabled && styles.actionDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || label}
    >
      {icon ? (
        <Icon name={icon} size={14} color={danger ? color.red : on ? color.green : on === false ? color.secondaryLabel : color.tint} style={{ marginRight: 5 }} />
      ) : on !== undefined && <View style={[styles.actionDot, on && styles.actionDotOn]} />}
      <Text style={[styles.actionText, danger && styles.actionTextDanger]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
        {label}
      </Text>
      {count > 0 && (
        <View style={styles.actionCount}>
          <Text style={styles.actionCountText}>{count > 99 ? '99+' : count}</Text>
        </View>
      )}
    </Pressable>
  );
}

function Stat({ value, label, active, onPress, tone, icon }) {
  const content = (
    <>
      {icon ? (
        <View style={styles.statIcon}>
          <IconCircle name={icon} tint={active ? '#fff' : tone || color.tint} fill={active ? 'rgba(255,255,255,0.18)' : undefined} />
        </View>
      ) : null}
      <Text style={[styles.statValue, active && styles.statValueActive]}>{value}</Text>
      <Text style={[styles.statLabel, active && styles.statLabelActive]}>{label}</Text>
    </>
  );
  if (!onPress) return <View style={styles.stat}>{content}</View>;
  return (
    <PressableScale
      outerStyle={{ flex: 1 }}
      style={[styles.stat, active && styles.statActive]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: !!active }}
      accessibilityLabel={`${label}: ${value}`}
    >
      {content}
    </PressableScale>
  );
}

// Look only: tinted capsule colours for a job's status.
function statusTone(status) {
  const s = String(status || '').toLowerCase();
  if (DONE_STATUSES.includes(s)) return { backgroundColor: color.greenFill, color: color.green };
  if (s === 'requires revisit') return { backgroundColor: color.redFill, color: color.red };
  if (s === 'en route') return { backgroundColor: color.tintFill, color: color.tint };
  if (s === 'on site' || s === 'work started') return { backgroundColor: color.orangeFill, color: color.orange };
  return null;
}

function JobCard({ job, onPress }) {
  const severity = job.severity || 'Medium';
  // The server may send 'critical' or 'CRITICAL'; the colour table is keyed 'Critical'.
  const severityKey = severity.charAt(0).toUpperCase() + severity.slice(1).toLowerCase();
  const sevColor = (severityColors && severityColors[severityKey]) || '#2f6fd6';
  return (
    <PressableScale onPress={onPress} style={styles.card}>
      <View style={[styles.severity, { backgroundColor: sevColor }]} />
      <View style={styles.cardBody}>
        <View style={styles.row}>
          <View style={[styles.severityBadge, { backgroundColor: `${sevColor}1F` }]}>
            <View style={[styles.severityDot, { backgroundColor: sevColor }]} />
            <Text style={[styles.severityBadgeText, { color: sevColor }]}>{severity.toUpperCase()}</Text>
          </View>
          <Text style={[styles.status, statusTone(job.status)]}>{job.status || 'Unknown status'}</Text>
        </View>
        <Text style={styles.jobTitle}>{job.title || 'Untitled job'}</Text>
        <View style={styles.iconLine}>
          <Icon name="location-outline" size={15} color={color.secondaryLabel} />
          <Text style={[styles.address, styles.iconLineText]}>{job.address || 'Location not available'}</Text>
        </View>
        {jobPlanLine(job) ? <Text style={styles.planLine}>{jobPlanLine(job)}</Text> : null}
        <View style={styles.cardFooter}>
          <Text style={styles.jobId}>{job.id || 'JOB-—'}</Text>
          <View style={styles.metaGroup}>
            <Icon name="navigate-outline" size={13} color={color.secondaryLabel} />
            <Text style={styles.meta}>{job.distance || 'Distance unknown'}</Text>
            <Icon name="people-outline" size={14} color={color.secondaryLabel} style={{ marginLeft: 8 }} />
            <Text style={styles.meta}>{job.customers ?? 0} customers</Text>
          </View>
        </View>
      </View>
      <Icon name="chevron-forward" size={20} color={color.tertiaryLabel} style={styles.cardChevron} />
    </PressableScale>
  );
}

function PhotoCamera({ tag, onCapture, onClose }) {
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!permission) return <Text style={styles.assetValue}>Loading camera…</Text>;
  if (!permission.granted) {
    return (
      <View style={styles.photoCameraPermission}>
        <Text style={styles.assetValue}>Camera access is required to capture job evidence.</Text>
        <Pressable style={styles.primaryBtn} onPress={requestPermission}>
          <Text style={styles.primaryBtnText}>Allow camera</Text>
        </Pressable>
        <Pressable style={styles.secondaryBtn} onPress={onClose}>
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

function JobDetail({ job, crew, onClose, onAdvance, onServerJob, onQueued, onNavigate, onShowOnMap, onMessageSent, crewMessages, glimpse, onGlimpse, onDismissGlimpse, notice, onDismissNotice }) {
  const [showSafety, setShowSafety] = useState(false);
  const [showScanner, setShowScanner] = useState(false);
  const [showPhotoCamera, setShowPhotoCamera] = useState(false);
  const [assetId, setAssetId] = useState('');
  const [assetDetails, setAssetDetails] = useState(null);
  const [assetScans, setAssetScans] = useState([]);
  const [assetScanSaving, setAssetScanSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState('');
  const [photoCount, setPhotoCount] = useState(0);
  const [omsMessages, setOmsMessages] = useState([]);
  const [messagesOpen, setMessagesOpen] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [advancing, setAdvancing] = useState(false);
  const [checklistDone, setChecklistDone] = useState(false);
  const [plannedMessage, setPlannedMessage] = useState('');
  // Asking the control room to give this job to another crew.
  const [reassign, setReassign] = useState(null); // the latest request from the server
  const [reassignOpen, setReassignOpen] = useState(false);
  const [reassignReason, setReassignReason] = useState('');
  const [reassignBusy, setReassignBusy] = useState(false);
  // Shown while the crew is too far from the site for On Site / Work Started.
  const [siteMessage, setSiteMessage] = useState('');
  // The status button is at the bottom but the safety checklist / completion
  // steps it opens render near the top, so scroll them into view.
  const scrollRef = useRef(null);
  const flowY = useRef(0);

  // Completion flow: fault diagnosis -> parts used -> crew-lead sign-off.
  // Gates the final "Work Started" -> "Work Complete" transition.
  const [completionStep, setCompletionStep] = useState(null); // null | 'diagnosis' | 'parts' | 'signoff'
  const [diagnosis, setDiagnosis] = useState(null);
  const [partsUsed, setPartsUsed] = useState(null);
  const [signOff, setSignOff] = useState(null);
  // The safety checklist ticked before Work Started, sent with the completion form.
  const [safetyChecklist, setSafetyChecklist] = useState(null);
  // OMS-03: "Supply restored?" goes with the completion form.
  const [restored, setRestored] = useState(null);
  const [reopening, setReopening] = useState(false);
  // The checklists and completion form so far, saved on the phone per job so
  // a restart carries on where the crew was (lib/jobDraft.js). null until read.
  const [draft, setDraft] = useState(null);
  const [priorityItems, setPriorityItems] = useState(null);
  useEffect(() => {
    let alive = true;
    setDraft(null);
    loadDraft(job.id).then((d) => {
      if (!alive) return;
      // Returned for correction: the crew starts the job again from the top.
      if (job.status === 'Requires Revisit' && d.status !== 'Requires Revisit') {
        clearDraft(job.id);
        d = {};
      }
      setPriorityItems(d.priority || null);
      setChecklistDone(Array.isArray(d.priority) && d.priority.length > 0 && d.priority.every((x) => x.checked));
      setSafetyChecklist(d.safetyChecklist || null);
      setDiagnosis(d.diagnosis || null);
      setPartsUsed(d.partsUsed || null);
      setRestored(d.restored || null);
      setSignOff(d.signOff || null);
      setCompletionStep(job.status === 'Work Started' ? d.completionStep || null : null);
      setDraft(d);
    });
    return () => { alive = false; };
  }, [job.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!draft) return;
    saveDraft(job.id, { status: job.status, priority: priorityItems, safetyChecklist, diagnosis, partsUsed, restored, signOff, completionStep });
  }, [draft, job.status, priorityItems, safetyChecklist, diagnosis, partsUsed, restored, signOff, completionStep]); // eslint-disable-line react-hooks/exhaustive-deps
  // A completion form the server did not apply, kept on the phone: { form, reason }.
  const [undelivered, setUndelivered] = useState(null);
  const loadUndelivered = () => getUndeliveredCompletion(job.id).then(setUndelivered).catch(() => {});
  useEffect(() => { loadUndelivered(); }, [job.id, job.status]); // eslint-disable-line react-hooks/exhaustive-deps
  // Locked (completed, undo window over): the job is shown read-only.
  // Re-checked when the undo window ends while the screen is open.
  const [, setTick] = useState(0);
  useEffect(() => {
    const until = job.undoUntil ? Date.parse(job.undoUntil) : 0;
    if (!until || until <= Date.now()) return undefined;
    const t = setTimeout(() => setTick((n) => n + 1), until - Date.now() + 50);
    return () => clearTimeout(t);
  }, [job.undoUntil]);
  const readOnly = isReadOnly(job);

  useEffect(() => {
    // Photos still waiting in Pending sync count too, so a crew with no
    // signal on site is not blocked by the photo rule below.
    Promise.all([
      getJobPhotos(job.id).then((photos) => (Array.isArray(photos) ? photos.length : 0)).catch(() => 0),
      getQueueItems().then((items) => items.filter((i) => i.type === 'photo' && i.id === job.id).length).catch(() => 0),
    ]).then(([sent, queued]) => setPhotoCount(sent + queued));
    getAssetScans(job.id).then((scans) => setAssetScans(Array.isArray(scans) ? scans : [])).catch(() => {});
  }, [job.id]);

  // The crew opened the job: the dashboard shows they have seen it.
  useEffect(() => {
    if (!job.openedAt && isAuthenticated()) reportJobSeen(job.id, 'opened').catch(() => {});
    getReassignRequest(job.id).then((r) => setReassign(r?.request || null)).catch(() => {});
  }, [job.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const next = NEXT_STATUS[job.status];

  // The "too far from the site" warning follows the crew: re-checked every few
  // seconds, it updates the distance and goes away once the crew is in range.
  useEffect(() => {
    if (!siteMessage) return undefined;
    if (!next || !SITE_STATUSES.includes(next)) {
      setSiteMessage('');
      return undefined;
    }
    let alive = true;
    const check = async () => {
      const here = await getLocation({ allowCached: false, fresh: true }).catch(() => ({}));
      if (!alive || !Number.isFinite(here?.lat)) return;
      setSiteMessage(siteBlock(job, next, here) || '');
    };
    const timer = setInterval(check, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [Boolean(siteMessage), next, job.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (showSafety || completionStep) scrollRef.current?.scrollTo({ y: Math.max(0, flowY.current - 12), animated: true });
  }, [showSafety, completionStep]);

  const sendReassign = async () => {
    const reason = reassignReason.trim();
    if (reason.length < 3 || reassignBusy) return;
    setReassignBusy(true);
    try {
      const res = await requestReassignment(job.id, reason);
      setReassign(res?.request || null);
      setReassignOpen(false);
      setReassignReason('');
      setMessage(res?.duplicate ? 'You already asked; the control room has your request.' : 'Request sent. Keep working on the job until the control room reassigns it.');
    } catch (err) {
      setMessage(isRetryable(err) ? 'No signal: the request was not sent. Try again once there is signal.' : `Request refused: ${err?.message || 'unknown reason'}`);
    } finally {
      setReassignBusy(false);
    }
  };

  // OMS-01 gates for planned-outage jobs: Work Started needs the crew's own
  // isolation steps confirmed and the permit issued; Work Finished needs the
  // permit returned. Read live from the server (offline = stays closed), then
  // the usual safety checklist / completion flow runs. Fault jobs: unchanged.
  const plannedGated = !!job.planned && (next === 'Work Started' || next === 'Work Finished');
  // location: the site check's fix, reused so the crew waits for GPS once.
  const advance = (location) => {
    const sent = Promise.resolve(onAdvance(job, next, { onlineOnly: plannedGated, location }));
    return plannedGated ? sent.catch((err) => setPlannedMessage(`Status NOT changed: ${err.message}`)) : sent;
  };

  // Why the pinned status button did nothing: shown in the footer itself (the full callout is lower in the
  // page, often off-screen), and the page scrolls to that callout.
  const [blockNote, setBlockNote] = useState('');
  useEffect(() => { setBlockNote(''); }, [job.id, job.status]);
  const blockedBy = (note) => {
    setBlockNote(note);
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 50);
  };
  const requestAdvance = async () => {
    if (!next || !checklistDone) return;
    setBlockNote('');
    let here;
    // On Site / Work Started only at the site (the server checks it too).
    if (SITE_STATUSES.includes(next) && !job.planned && job.coordinates) {
      setAdvancing(true);
      here = await getLocation({ allowCached: false, fresh: true }).catch(() => ({}));
      setAdvancing(false);
      const blocked = siteBlock(job, next, here);
      setSiteMessage(blocked || '');
      if (blocked) { blockedBy('Not at the site yet: see below.'); return; }
    }
    if (plannedGated) {
      setPlannedMessage('');
      const view = await getPlannedOutage(job.id).catch(() => null);
      const blocked = gateFor(view, next);
      if (blocked) {
        setPlannedMessage(blocked);
        blockedBy('Status not changed: see below.');
        return;
      }
    }
    if (job.status === 'On Site') {
      // At least one site photo before work can start; asset scans stay optional.
      if (photoCount < 1) {
        setMessage('Take at least one site photo before starting work. Scanning the asset QR is optional.');
        blockedBy('Take at least one site photo first.');
        return;
      }
      setShowSafety(true);
      return;
    }
    if (job.status === 'Work Started') {
      setCompletionStep('diagnosis');
      return;
    }
    setAdvancing(true);
    try {
      await advance(here);
    } finally {
      setAdvancing(false);
    }
  };

  // OMS-03: the completion form goes to the server before Work Finished
  // (fault jobs only; a planned job closes out through its permit). No
  // signal: it waits in Pending sync ahead of the status change, so the
  // server gets them in that order.
  const sendCompletion = async (form) => {
    if (!canSendCompletion(job)) return;
    try {
      const res = await postJobCompletion(job.id, form);
      if (res?.applied === false) {
        // Not lost: kept on the phone as "not delivered" (same clientRequestId).
        await keepUndeliveredCompletion(job.id, form, res.reason);
        setMessage(`Completion form not delivered: ${res.reason || 'not applied'}. It is kept on the phone; send it again below.`);
      } else if (res) {
        await clearUndeliveredCompletion(job.id);
      }
      loadUndelivered();
    } catch (err) {
      if (!isRetryable(err)) {
        setMessage(`Completion form refused by the server: ${err?.message || 'unknown reason'}`);
        return;
      }
      await queueCompletion(job.id, form);
      onQueued?.();
    }
  };

  const finishCompletion = async (finalSignOff) => {
    setSignOff(finalSignOff);
    setCompletionStep(null);
    setAdvancing(true);
    try {
      await sendCompletion(completionPayload({ jobId: job.id, diagnosis, partsUsed, restored, signOff: finalSignOff, checklist: safetyChecklist }));
      await advance();
    } finally {
      setAdvancing(false);
    }
  };

  // The priority checklist, once every item is ticked: a record for the
  // control room's timeline, not a gate (this screen gates itself). Not
  // waited for; no signal: it waits in Pending sync.
  const onPriorityChecklist = (allDone, items) => {
    setChecklistDone(allDone);
    setPriorityItems(items);
    if (!allDone) return;
    const body = { items, passedAt: new Date().toISOString() };
    postJobChecklist(job.id, body).catch(async (err) => {
      if (!isRetryable(err)) return;
      if (await queueChecklist(job.id, body)) onQueued?.();
    });
  };

  const resendCompletion = async () => {
    if (!undelivered || !canResendCompletion(job)) return;
    setAdvancing(true);
    try {
      await sendCompletion(undelivered.form);
    } finally {
      setAdvancing(false);
    }
  };

  // Undo Work Complete while the server's window is open. Online only: a
  // reopen that arrived later than the window would be refused anyway.
  const reopen = async () => {
    if (!canReopen(job)) return;
    setReopening(true);
    try {
      const res = await reopenJob(job.id);
      onServerJob?.(job.id, res);
      if (res?.applied) {
        setSignOff(null);
        setMessage('Job reopened. The control room has been told; finish it again when the work is done.');
      }
    } catch (err) {
      setMessage(isRetryable(err)
        ? 'No signal: the job could not be reopened. Try again once there is signal.'
        : `Reopen refused by the server: ${err?.message || 'unknown reason'}`);
    } finally {
      setReopening(false);
    }
  };

  const takePhoto = async () => {
    if (photoCount >= MAX_JOB_PHOTOS) {
      setMessage(`Photo limit reached: ${MAX_JOB_PHOTOS} photos for this job.`);
      return;
    }
    // Checked before the camera opens, so no photo is taken and then lost. Only offline: with signal the photo
    // uploads directly and never enters the queue, so a full queue (e.g. stuck behind an item the server keeps
    // failing) must not block the camera.
    const room = await pendingPhotoRoom().catch(() => null);
    const net = room?.full ? await Network.getNetworkStateAsync().catch(() => null) : null;
    const online = Boolean(net?.isConnected) && net?.isInternetReachable !== false;
    if (room?.full && !online) {
      setMessage(`Phone storage for unsent photos is full (${room.count} waiting). Get signal so they upload, then take more.`);
      return;
    }
    setMessage('');
    setShowPhotoCamera(true);
  };

  const stage = photoStage(job);
  const saveCapturedPhoto = async (photo) => {
    setUploading(true);
    try {
      const result = await uploadCapturedPhoto(job.id, photo, assetId ? `Asset: ${assetId}` : undefined, crew, stage);
      const where = fmtLatLon(result?.location);
      const tagged = `${PHOTO_STAGE_LABEL[stage]}${where ? ` · Lat/Long ${where}` : ''}`;
      if (result?.applied === false) {
        setMessage(`Photo not added to the job: ${result.reason || 'not applied'}. The control room can still see it.`);
        setShowPhotoCamera(false);
        return;
      }
      setPhotoCount((count) => count + 1);
      if (result?.queued) {
        onQueued?.();
        const room = await pendingPhotoRoom().catch(() => null);
        const warning = room?.nearlyFull
          ? ` Unsent photos on the phone: ${room.count} of ${MAX_PENDING_PHOTOS} (${Math.round(room.bytes / 1024 / 1024)} MB). Get signal soon: new photos are blocked when it is full.`
          : '';
        setMessage(`No signal: photo ${photoCount + 1} of ${MAX_JOB_PHOTOS} saved on the phone (${tagged}). It uploads by itself once there is signal (see Pending sync).${warning}`);
      } else {
        setMessage(`Photo ${photoCount + 1} of ${MAX_JOB_PHOTOS} stored (${tagged}).`);
      }
      setShowPhotoCamera(false);
    } catch (err) {
      setMessage(err?.message || 'Photo upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const loadMessages = async () => {
    setMessagesOpen(true);
    setMessagesLoading(true);
    try {
      const items = await getJobMessages(job.id);
      setOmsMessages(Array.isArray(items) ? items : []);
    } catch (err) {
      setMessage(err?.message || 'Could not load OMS messages.');
    } finally {
      setMessagesLoading(false);
    }
  };

  // While the panel is open, a new message in the crew inbox (live or
  // polled) refreshes this job's thread too, without the loading line.
  const latestCrewMessageId = crewMessages?.[crewMessages.length - 1]?.id;
  useEffect(() => {
    if (!messagesOpen || !latestCrewMessageId) return;
    getJobMessages(job.id).then((items) => Array.isArray(items) && setOmsMessages(items)).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestCrewMessageId]);

  const handleAssetScan = async (rawValue) => {
    setAssetScanSaving(true);
    setMessage('Saving asset scan…');
    try {
      let parsedDetails = {};
      try {
        const parsed = JSON.parse(rawValue);
        if (parsed && typeof parsed === 'object') parsedDetails = parsed;
      } catch {
        parsedDetails = { value: rawValue };
      }
      const location = await getLocation({ allowCached: false });
      if (!Number.isFinite(location.lat) || !Number.isFinite(location.lon)) {
        throw new Error('Location not available. Asset scan was not stored. Enable GPS and try again.');
      }
      const scan = {
        rawValue,
        assetId: parsedDetails.assetId || parsedDetails.asset_id || parsedDetails.id || parsedDetails.tag || rawValue,
        assetDetails: parsedDetails,
        lat: location.lat,
        lon: location.lon,
        crewId: crew?.id,
      };
      let saved;
      let queued = false;
      try {
        saved = await saveAssetScan(job.id, scan);
      } catch (err) {
        // No signal: keep the scan for pending sync instead of losing it.
        if (!isRetryable(err)) throw err;
        await queueScan(job.id, scan);
        onQueued?.();
        queued = true;
        saved = { id: `pending-${Date.now()}`, asset_id: scan.assetId, asset_details: parsedDetails, lat: scan.lat, lon: scan.lon, scanned_at: new Date().toISOString(), pending: true };
      }
      if (saved?.applied === false) {
        setShowScanner(false);
        setMessage(`Asset scan not added to the job: ${saved.reason || 'not applied'}. The control room can still see it.`);
        return;
      }
      setAssetId(saved.asset_id || saved.assetId || rawValue);
      setAssetDetails(saved.asset_details || parsedDetails);
      setAssetScans((current) => [saved, ...current]);
      setShowScanner(false);
      setMessage(queued
        ? 'No signal: asset scan saved on the phone. It uploads by itself once there is signal (see Pending sync).'
        : 'Asset QR details stored in the database.');
    } catch (err) {
      setMessage(err?.message || 'Asset scan could not be stored.');
    } finally {
      setAssetScanSaving(false);
    }
  };

  const severity = job.severity || 'Medium';
  const severityKey = severity.charAt(0).toUpperCase() + severity.slice(1).toLowerCase();
  const sevColor = severityColors[severityKey] || severityColors.Medium;
  const trackerAt = DONE_STATUSES.includes(String(job.status || '').toLowerCase())
    ? JOB_TRACKER.length
    : JOB_TRACKER.findIndex((st) => st.key === job.status);
  const keyboardUp = useKeyboardVisible();
  // Job messages box: once the keyboard is up, scroll so the box and its
  // send button sit just above it (the panel is mid-page, not at the end).
  const viewportH = useRef(0);
  const messagesBottom = useRef(0);
  const composerFocused = useRef(false);
  const keyboardUpRef = useRef(false);
  keyboardUpRef.current = keyboardUp;
  const scrollComposerIntoView = () => {
    if (!composerFocused.current || !keyboardUpRef.current) return;
    scrollRef.current?.scrollTo({ y: Math.max(0, messagesBottom.current - viewportH.current + 16), animated: true });
  };
  // The ScrollView's own onLayout (below) scrolls once KeyboardAvoidingView has shrunk it, however long that
  // takes on a slow phone; this timer only covers a layout that did not change.
  useEffect(() => {
    if (!keyboardUp) { composerFocused.current = false; return undefined; }
    const t = setTimeout(scrollComposerIntoView, 300);
    return () => clearTimeout(t);
  }, [keyboardUp]); // eslint-disable-line react-hooks/exhaustive-deps
  const showFooter = checklistDone && next && !completionStep && !readOnly && !keyboardUp;
  const canReassign = checklistDone && isAuthenticated() && !readOnly && !isJobDone(job);

  return (
    <SafeAreaView style={styles.detailSafe}>
      <NavBar title={job.id} backLabel="Jobs" onBack={onClose} />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
      <ScrollView
        ref={scrollRef}
        onLayout={(e) => { viewportH.current = e.nativeEvent.layout.height; scrollComposerIntoView(); }}
        contentContainerStyle={styles.detailContent}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <GlimpseBanner glimpse={glimpse} onPress={onGlimpse} onDismiss={onDismissGlimpse} />
        <NoticeBanner notice={notice} onDismiss={onDismissNotice} />

        <View style={styles.heroCard}>
          <View style={[styles.heroStripe, { backgroundColor: sevColor }]} />
          <View style={styles.row}>
            <View style={[styles.severityBadge, { backgroundColor: `${sevColor}1F` }]}>
              <View style={[styles.severityDot, { backgroundColor: sevColor }]} />
              <Text style={[styles.severityBadgeText, { color: sevColor }]}>{severity.toUpperCase()}</Text>
            </View>
            <Text style={[styles.status, statusTone(job.status)]}>{job.status || 'Unknown status'}</Text>
          </View>
          <Text style={styles.heroTitle}>{job.title}</Text>
          <View style={styles.iconLine}>
            <Icon name="location" size={15} color={color.redSystem} />
            <Text style={[styles.address, styles.iconLineText]}>{job.address}</Text>
          </View>
          {jobPlanLine(job) ? <Text style={styles.planLine}>{jobPlanLine(job)}</Text> : null}
          <View style={styles.heroStats}>
            <View style={styles.heroStat}>
              <IconCircle name="git-network-outline" size={30} />
              <Text style={styles.heroStatValue} numberOfLines={1}>{job.feeder ?? '—'}</Text>
              <Text style={styles.heroStatLabel}>Feeder</Text>
            </View>
            <View style={styles.heroStatDivider} />
            <View style={styles.heroStat}>
              <IconCircle name="people-outline" size={30} tint={color.orangeSystem} />
              <Text style={styles.heroStatValue} numberOfLines={1}>{job.customers ?? '—'}</Text>
              <Text style={styles.heroStatLabel}>Customers</Text>
            </View>
            <View style={styles.heroStatDivider} />
            <View style={styles.heroStat}>
              <IconCircle name="camera-outline" size={30} tint={color.purple} />
              <Text style={styles.heroStatValue} numberOfLines={1}>{photoCount}/{MAX_JOB_PHOTOS}</Text>
              <Text style={styles.heroStatLabel}>Photos</Text>
            </View>
          </View>
          <View style={styles.heroTracker}>
            <StatusTracker steps={JOB_TRACKER} current={trackerAt} />
          </View>
        </View>

        {draft ? <PriorityChecklist key={job.id} severity={job.severity} initial={priorityItems} onChange={onPriorityChecklist} /> : null}

        {!checklistDone && (
          <Callout tone="warning">Complete the priority checklist above to unlock the rest of this job.</Callout>
        )}

        <View onLayout={(e) => { flowY.current = e.nativeEvent.layout.y; }} style={{ gap: 14 }}>
        {checklistDone && showSafety && (
          <SafetyChecklist
            onPass={(items) => {
              setSafetyChecklist(items);
              setShowSafety(false);
              setAdvancing(true);
              advance().finally(() => setAdvancing(false));
            }}
            onCancel={() => setShowSafety(false)}
          />
        )}

        {checklistDone && completionStep && (
          <View style={styles.flowSteps}>
            <Text style={styles.flowStepsTitle}>Close out the job</Text>
            <SegmentBar count={3} done={{ diagnosis: 1, parts: 2, signoff: 3 }[completionStep] || 0} />
            <View style={styles.flowStepsLabels}>
              {['Diagnosis', 'Parts', 'Sign-off'].map((l, i) => (
                <Text key={l} style={[styles.flowStepsLabel, i < ({ diagnosis: 1, parts: 2, signoff: 3 }[completionStep] || 0) && styles.flowStepsLabelOn]}>{l}</Text>
              ))}
            </View>
          </View>
        )}

        {checklistDone && completionStep === 'diagnosis' && (
          <FaultDiagnosisWizard
            onComplete={(answers) => {
              setDiagnosis(answers);
              setCompletionStep('parts');
            }}
            onCancel={() => setCompletionStep(null)}
          />
        )}

        {checklistDone && completionStep === 'parts' && (
          <PartsPicker
            onComplete={(parts) => {
              setPartsUsed(parts);
              setCompletionStep('signoff');
            }}
            onCancel={() => setCompletionStep('diagnosis')}
          />
        )}

        {checklistDone && completionStep === 'signoff' && !job.planned && (
          <View style={styles.flowCard}>
            <CardHeader icon="bulb" tint={color.orangeSystem} title="Supply restored?" subtitle="Tell the control room the state you left it in." />
            <View style={styles.segmented}>
              {RESTORED_CHOICES.map((c) => (
                <Pressable key={c.value} onPress={() => setRestored(c.value)}
                  style={[styles.segment, restored === c.value && styles.segmentOn]}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: restored === c.value }}>
                  <Text style={[styles.segmentText, restored === c.value && styles.segmentTextOn]}>{c.label}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        )}
        {checklistDone && completionStep === 'signoff' && (
          <CrewLeadSignOff
            onComplete={finishCompletion}
            onCancel={() => setCompletionStep('parts')}
          />
        )}
        </View>

        {undelivered && !job.planned && (
          <Callout tone="error" title="Completion form not delivered">
            <Text style={styles.calloutText}>{undelivered.reason}. It is kept on this phone.</Text>
            {canResendCompletion(job) ? (
              <Pressable style={styles.secondaryBtn} onPress={resendCompletion} disabled={advancing}>
                <Text style={styles.secondaryBtnText}>Send completion form again</Text>
              </Pressable>
            ) : (
              <Text style={styles.calloutText}>
                {job.locked ? 'The job is locked; tell the control room.' : 'It can be sent again once the job is Work Started.'}
              </Text>
            )}
          </Callout>
        )}

        {(checklistDone || readOnly) && (signOff || (isCompleted(job) && !job.planned)) && (
          <View style={styles.flowCard}>
            <CardHeader
              icon={readOnly ? 'lock-closed' : 'checkmark-done'}
              tint={color.greenSystem}
              title={readOnly ? `${SUBMITTED_LABEL} (locked)` : SUBMITTED_LABEL}
              subtitle={readOnly ? 'The job is locked. Anything else goes through the control room (they can return it for correction).' : undefined}
            />
            <View style={styles.summaryList}>
              {diagnosis && (
                <>
                  <SummaryLine label="Symptom" value={diagText(diagnosis, 'symptom')} />
                  <SummaryLine label="Cause" value={diagText(diagnosis, 'cause')} />
                  <SummaryLine label="Action" value={diagText(diagnosis, 'action')} />
                </>
              )}
              {diagnosis?.remarks ? <SummaryLine label="Remarks" value={diagnosis.remarks} /> : null}
              {partsUsed && partsUsed.length > 0 && (
                <SummaryLine label="Parts" value={partsUsed.map((p) => `${p.name} ×${p.qty}`).join(', ')} />
              )}
              {restored && (
                <SummaryLine label="Supply restored" value={RESTORED_CHOICES.find((c) => c.value === restored)?.label} />
              )}
              {signOff && (
                <SummaryLine label="Signed off" value={`${signOff.name} at ${new Date(signOff.signedAt).toLocaleTimeString()}`} />
              )}
            </View>
            {canReopen(job) && (
              <Pressable style={styles.secondaryBtn} onPress={reopen} disabled={reopening}>
                <Text style={styles.secondaryBtnText}>
                  {reopening ? 'Reopening…' : `Reopen job (undo, until ${new Date(job.undoUntil).toLocaleTimeString()})`}
                </Text>
              </Pressable>
            )}
          </View>
        )}

        {checklistDone && (
          <View>
            <Text style={styles.groupHeaderTight}>ON THIS JOB</Text>
            <View style={styles.group}>
              {/* Navigate only once the crew has marked En Route, so the control
                  room knows they left. (A blocked On Site check has its own
                  Navigate button below.) */}
              {job.status === 'En Route' && (
                <ListRow icon="navigate" tint={color.tint} label="Navigate to site" detail={job.distance || undefined} onPress={() => onNavigate(job)} />
              )}
              <ListRow icon="chatbubbles" tint={color.greenSystem} label="Messages with the control room" onPress={loadMessages} />
              {canReassign && reassign?.status !== 'open' && !reassignOpen && (
                <ListRow icon="swap-horizontal" tint={color.orangeSystem} label="Request reassignment" onPress={() => setReassignOpen(true)} />
              )}
              <ListRow
                icon="qr-code"
                tint="#5856D6"
                label="Scan QR asset tag"
                detail={assetScans.length ? `${assetScans.length} saved scan${assetScans.length > 1 ? 's' : ''}` : 'Optional'}
                onPress={() => setShowScanner(true)}
                disabled={assetScanSaving || readOnly}
              />
              <ListRow
                icon="camera"
                tint={color.purple}
                label={uploading ? 'Compressing and storing…' : 'Open camera'}
                detail={PHOTO_STAGE_LABEL[stage]}
                accessory={<Capsule text={`${photoCount}/${MAX_JOB_PHOTOS}`} tint={photoCount ? color.green : color.secondaryLabel} />}
                onPress={takePhoto}
                disabled={uploading || photoCount >= MAX_JOB_PHOTOS || readOnly}
                last
              />
            </View>
          </View>
        )}

        {message ? <Callout tone="info">{message}</Callout> : null}
        {checklistDone && showPhotoCamera && <PhotoCamera tag={PHOTO_STAGE_LABEL[stage]} onCapture={saveCapturedPhoto} onClose={() => setShowPhotoCamera(false)} />}
        {checklistDone && showScanner && (
          <View style={styles.scannerWrap}>
            <QrScanner
              onScan={handleAssetScan}
              onClose={() => setShowScanner(false)}
            />
          </View>
        )}

        {checklistDone && messagesOpen && (
          <View style={styles.flowCard} onLayout={(e) => { messagesBottom.current = e.nativeEvent.layout.y + e.nativeEvent.layout.height; }}>
            <CardHeader
              icon="chatbubbles"
              tint={color.greenSystem}
              title="Job messages"
              subtitle="With the control room"
              right={(
                <Pressable onPress={() => setMessagesOpen(false)} hitSlop={8} accessibilityRole="button" accessibilityLabel="Close messages">
                  <Icon name="close-circle" size={26} color={color.tertiaryLabel} />
                </Pressable>
              )}
            />
            {messagesLoading ? <Text style={styles.mutedText}>Fetching messages…</Text> : null}
            {!messagesLoading && !omsMessages.length ? <Text style={styles.mutedText}>No messages from OMS yet.</Text> : null}
            {omsMessages.map((item) => (
              <View key={item.id} style={[styles.bubble, isOwnMessage(item) ? styles.bubbleOwn : styles.bubbleThem]}>
                <Text style={[styles.messageBody, isOwnMessage(item) && styles.bubbleOwnText]}>{item.body}</Text>
                <Text style={[styles.messageMeta, isOwnMessage(item) && styles.bubbleOwnMeta]}>{isOwnMessage(item) ? 'You' : item.sender} · {new Date(item.ts).toLocaleString()}</Text>
              </View>
            ))}
            {isAuthenticated() && !readOnly && (
              <MessageComposer jobs={[job]} jobId={job.id} onSent={() => { loadMessages(); onMessageSent?.(); }} onFocus={() => { composerFocused.current = true; scrollComposerIntoView(); /* keyboard already up: no layout change comes */ }} />
            )}
          </View>
        )}

        {canReassign && (reassign?.status === 'open' || (reassign?.status === 'dismissed' && !reassignOpen)) && (
          reassign?.status === 'open' ? (
            <Callout tone="info" title="Reassignment requested">
              {`${new Date(reassign.created_at).toLocaleTimeString()}: "${reassign.reason}". Waiting for the control room; keep working on the job until it is moved.`}
            </Callout>
          ) : (
            <Callout tone="warning">{`Your last reassignment request was declined${reassign.resolution ? `: ${reassign.resolution}` : ''}.`}</Callout>
          )
        )}
        {canReassign && reassignOpen && (
          <View style={styles.flowCard}>
            <CardHeader icon="swap-horizontal" tint={color.orangeSystem} title="Request reassignment" subtitle="Ask the control room to give this job to another crew." />
            <TextInput
              style={styles.composerInput}
              value={reassignReason}
              onChangeText={setReassignReason}
              placeholder="Reason (e.g. no ladder for this pole, vehicle breakdown)"
              placeholderTextColor={color.tertiaryLabel}
              multiline
              maxLength={500}
            />
            <View style={styles.reassignRow}>
              <Pressable style={[styles.quietBtn, { flex: 1 }]} onPress={() => setReassignOpen(false)} disabled={reassignBusy}>
                <Text style={styles.secondaryBtnText}>Cancel</Text>
              </Pressable>
              <Pressable style={[styles.primaryBtn, { flex: 2 }, (reassignReason.trim().length < 3 || reassignBusy) && { opacity: 0.5 }]} onPress={sendReassign} disabled={reassignReason.trim().length < 3 || reassignBusy}>
                <Text style={styles.primaryBtnText}>{reassignBusy ? 'Sending…' : 'Send request'}</Text>
              </Pressable>
            </View>
          </View>
        )}

        {checklistDone && (assetId || assetScans.length > 0) && (
          <View>
            <Text style={styles.groupHeaderTight}>ASSET SCANS</Text>
            <View style={styles.group}>
              {assetId ? <SummaryRow label="Attached asset" value={assetId} /> : null}
              {assetDetails ? <SummaryRow label="QR details" value={JSON.stringify(assetDetails)} /> : null}
              {assetScans.map((scan, i) => {
                const where = fmtLatLon({ lat: Number(scan.lat), lon: Number(scan.lon) });
                return (
                  <View key={scan.id} style={[styles.scanRow, i < assetScans.length - 1 && styles.groupRowDivider]}>
                    <IconTile name="hardware-chip" tint={scan.pending ? color.orangeSystem : '#5856D6'} size={30} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.scanTitle}>{scan.asset_id || scan.assetId}{scan.pending ? ' · waiting to sync' : ''}</Text>
                      <Text style={styles.messageMeta}>{where ? `Lat/Long ${where}` : 'No position'}{scan.scanned_at ? ` · ${new Date(scan.scanned_at).toLocaleString()}` : ''}</Text>
                    </View>
                    {where && onShowOnMap ? (
                      <Pressable style={styles.scanMapBtn} onPress={() => onShowOnMap({ lat: Number(scan.lat), lon: Number(scan.lon), title: `Asset ${scan.asset_id || scan.assetId}`, lines: [`Scanned for ${job.id}`] })}>
                        <Icon name="map" size={13} color={color.tint} />
                        <Text style={styles.scanMapBtnText}>Map</Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>
        )}

        {checklistDone && job.planned && <PlannedOutagePanel job={job} />}
        {plannedMessage ? <Callout tone="warning">{plannedMessage}</Callout> : null}
        {awaitingVerification(job) ? <Callout tone="info">{VERIFY_WAIT_LABEL}</Callout> : null}
        {siteMessage ? (
          <Callout tone="error" title="Not at the site yet">
            <Text style={styles.calloutText}>{siteMessage}</Text>
            <Pressable style={styles.secondaryBtn} onPress={() => onNavigate(job)}>
              <Text style={styles.secondaryBtnText}>Navigate to site</Text>
            </Pressable>
          </Callout>
        ) : null}
        {checklistDone && job.status === 'On Site' && photoCount < 1 && (
          <Callout tone="warning" title="Photo required">Take at least one site photo to start work. Scanning the asset QR is optional.</Callout>
        )}
      </ScrollView>

      {showFooter && (
        <View style={styles.detailFooter}>
          {blockNote ? <Text style={styles.footerNote} accessibilityLiveRegion="polite">{blockNote}</Text> : null}
          <PressableScale
            style={[styles.primaryBtn, styles.primaryBtnRow, job.status === 'On Site' && photoCount < 1 && { opacity: 0.5 }]}
            onPress={requestAdvance}
            disabled={advancing}
            accessibilityRole="button"
          >
            {advancing ? <ActivityIndicator color="#fff" style={{ marginRight: 8 }} /> : (
              <Icon name={job.status === 'Pending Acceptance' ? 'checkmark-circle' : NEXT_ICON[next] || 'arrow-forward-circle'} size={22} color="#fff" style={{ marginRight: 8 }} />
            )}
            <Text style={styles.primaryBtnText}>
              {advancing ? 'Updating status…' : job.status === 'Pending Acceptance' ? 'Accept task' : next}
            </Text>
          </PressableScale>
        </View>
      )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

// Label / value line in the completion summary (look only).
function SummaryLine({ label, value }) {
  return (
    <View style={styles.summaryLine}>
      <Text style={styles.summaryLabel}>{label}</Text>
      <Text style={styles.summaryValue}>{value}</Text>
    </View>
  );
}

// Label / value row inside an inset grouped list.
function SummaryRow({ label, value }) {
  return (
    <View style={[styles.scanRow, styles.groupRowDivider]}>
      <Text style={[styles.summaryLabel, { width: 110 }]}>{label}</Text>
      <Text style={[styles.summaryValue, { flex: 1 }]} selectable>{value}</Text>
    </View>
  );
}

// One row of an iOS grouped list (look only).
function ProfileRow({ icon, tint, label, value, last }) {
  return (
    <View style={styles.groupRow}>
      <IconTile name={icon} tint={tint} size={28} />
      <View style={[styles.groupRowBody, !last && styles.groupRowDivider]}>
        <Text style={styles.groupRowLabel}>{label}</Text>
        <Text style={styles.groupRowValue} numberOfLines={2}>{value}</Text>
      </View>
    </View>
  );
}

function ProfileScreen({ crew, jobs, onLogout }) {
  const activeJobs = jobs.filter((job) => !isJobDone(job));
  return (
    <View>
      <Text style={styles.title}>My profile</Text>
      <Text style={styles.subtitle}>Crew identity and field assignment details.</Text>
      <View style={styles.profilePanel}>
        <View style={styles.profileAvatar}><Text style={styles.profileAvatarText}>{crew.name?.charAt(5) || 'C'}</Text></View>
        <Text style={styles.profileName}>{crew.name}</Text>
        <Text style={styles.profileRole}>{crew.role} · {crew.id}</Text>
        <Text style={styles.profileLead}>Lead: {crew.lead || 'Assigned crew lead'}</Text>
      </View>
      <Text style={styles.groupHeader}>ASSIGNMENT</Text>
      <View style={styles.group}>
        <ProfileRow icon="time" tint={color.orangeSystem} label="Shift" value={crew.shift || 'Day shift'} />
        <ProfileRow icon="briefcase" tint={color.tint} label="Active jobs" value={String(activeJobs.length)} last />
      </View>
      <Text style={styles.groupHeader}>CREW DETAILS</Text>
      <View style={styles.group}>
        <ProfileRow icon="construct" tint={color.purple} label="Skills" value={(crew.skills || ['Field operations']).join(', ')} />
        <ProfileRow icon="checkmark-circle" tint={color.greenSystem} label="Status" value="Ready for assignment" />
        <ProfileRow icon="cloud-offline" tint={color.secondaryLabel} label="Session" value="Offline capable" last />
      </View>
      <PressableScale style={styles.logoutBtn} onPress={onLogout} accessibilityRole="button" accessibilityLabel="Sign out">
        <Icon name="log-out-outline" size={18} color={color.red} style={{ marginRight: 6 }} />
        <Text style={styles.logoutBtnText}>Sign out</Text>
      </PressableScale>
    </View>
  );
}

const styles = StyleSheet.create({
  heroCard: { backgroundColor: color.surface, borderRadius: radius.tile + 6, padding: 18, paddingTop: 20, overflow: 'hidden', ...shadow.card },
  heroStripe: { position: 'absolute', top: 0, left: 0, right: 0, height: 4 },
  heroTitle: { color: color.label, fontSize: 24, fontWeight: '700', letterSpacing: -0.5, marginTop: 12, lineHeight: 29 },
  heroStats: { flexDirection: 'row', alignItems: 'center', marginTop: 16, paddingTop: 14, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.separator },
  heroStat: { flex: 1, alignItems: 'center', gap: 4 },
  heroStatDivider: { width: StyleSheet.hairlineWidth, alignSelf: 'stretch', backgroundColor: color.separator },
  heroStatValue: { color: color.label, fontSize: 17, fontWeight: '700', ...tabular },
  heroStatLabel: { color: color.secondaryLabel, fontSize: 12, fontWeight: '500', marginTop: -3 },
  heroTracker: { marginTop: 16, paddingTop: 14, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.separator },
  flowCard: { backgroundColor: color.surface, borderRadius: radius.tile + 4, padding: 16, gap: 14, ...shadow.card },
  flowSteps: { backgroundColor: color.surface, borderRadius: radius.tile + 4, padding: 14, gap: 8, ...shadow.card },
  flowStepsTitle: { color: color.label, fontSize: 15, fontWeight: '700' },
  flowStepsLabels: { flexDirection: 'row' },
  flowStepsLabel: { flex: 1, color: color.secondaryLabel, fontSize: 12, fontWeight: '500' },
  flowStepsLabelOn: { color: color.tint, fontWeight: '700' },
  segmented: { flexDirection: 'row', backgroundColor: color.fill, borderRadius: 10, padding: 3, gap: 3 },
  segment: { flex: 1, minHeight: 40, borderRadius: 8, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  segmentOn: { backgroundColor: color.tint, ...shadow.card },
  segmentText: { color: color.label, fontSize: 14, fontWeight: '600', textAlign: 'center' },
  segmentTextOn: { color: '#fff' },
  summaryList: { gap: 10 },
  summaryLine: { gap: 1 },
  summaryLabel: { color: color.secondaryLabel, fontSize: 12, fontWeight: '600' },
  summaryValue: { color: color.label, fontSize: 15 },
  calloutText: { color: color.label, fontSize: 14, lineHeight: 19 },
  mutedText: { color: color.secondaryLabel, fontSize: 14 },
  groupHeaderTight: { ...sectionHeader, fontSize: 12, marginBottom: 6, marginLeft: 16 },
  quietBtn: { backgroundColor: color.fill, borderRadius: radius.button, minHeight: 50, padding: 12, alignItems: 'center', justifyContent: 'center' },
  bubble: { maxWidth: '86%', borderRadius: 18, paddingHorizontal: 14, paddingVertical: 9 },
  bubbleThem: { alignSelf: 'flex-start', backgroundColor: color.fill, borderBottomLeftRadius: 5 },
  bubbleOwn: { alignSelf: 'flex-end', backgroundColor: color.tint, borderBottomRightRadius: 5 },
  bubbleOwnText: { color: '#fff' },
  bubbleOwnMeta: { color: 'rgba(255,255,255,0.75)' },
  composerBar: { paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8, backgroundColor: barGlass, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.separator },
  composerRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  composerField: { flex: 1, backgroundColor: color.surface, borderWidth: 1, borderColor: color.separator, borderRadius: 20, paddingHorizontal: 14, paddingTop: 10, paddingBottom: 10, fontSize: 16, color: color.label, minHeight: 40, maxHeight: 120 },
  composerSend: { width: 40, height: 40, borderRadius: 20, backgroundColor: color.tint, alignItems: 'center', justifyContent: 'center' },
  navDone: { color: color.tint, fontSize: 17, fontWeight: '600' },
  footerNote: { color: color.red, fontSize: 14, fontWeight: '600', textAlign: 'center', marginBottom: 8 },
  detailFooter: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 12, backgroundColor: barGlass, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.separator },
  primaryBtnRow: { flexDirection: 'row', borderRadius: radius.tile, minHeight: 54, ...shadow.floating },
  woCard: { padding: 16, borderRadius: radius.pill - 2, backgroundColor: color.tint, marginBottom: 14, ...shadow.floating },
  woCardTodo: { backgroundColor: color.orange },
  woCardTitle: { color: 'rgba(255,255,255,0.78)', fontSize: 12, fontWeight: '700', letterSpacing: 0.6 },
  woCardText: { fontSize: 17, fontWeight: '700', color: '#fff', marginTop: 4, letterSpacing: -0.2 },
  woCardArrow: { fontSize: 26, color: color.tertiaryLabel, fontWeight: '400' },
  woCal: { width: 52, height: 56, borderRadius: 12, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  woCalMonth: { color: color.redSystem, fontSize: 11, fontWeight: '700', letterSpacing: 0.6 },
  woCalDay: { color: color.label, fontSize: 24, fontWeight: '700', lineHeight: 28, ...tabular },
  woRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  woCardDone: { backgroundColor: color.green },
  woProgress: { height: 6, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.25)', marginTop: 14, overflow: 'hidden' },
  woProgressFill: { height: 6, borderRadius: 3, backgroundColor: '#fff' },
  plannedGate: { color: color.orange, backgroundColor: color.orangeFill, borderRadius: radius.field, padding: 12, marginTop: 10, fontSize: 14, fontWeight: '600' },
  loginSafe: { flex: 1, backgroundColor: '#10201d' },
  login: { flexGrow: 1, paddingHorizontal: 24, paddingTop: 48 },
  loginKicker: { color: '#27c7b2', fontSize: 13, fontWeight: '800', letterSpacing: 2 },
  loginTitle: { color: '#fff', fontSize: 32, fontWeight: '800', marginTop: 40 },
  loginSubtitle: { color: '#a8c0ba', fontSize: 14, marginTop: 8, marginBottom: 36 },
  label: { color: '#d8e7e2', fontSize: 11, fontWeight: '800', letterSpacing: 1, marginTop: 16, marginBottom: 8 },
  error: { color: '#ffb5a8', fontSize: 12, marginTop: 10 },
  signIn: { backgroundColor: '#55d7be', borderRadius: 12, padding: 15, marginTop: 18, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  signInText: { color: '#062b24', fontSize: 14, fontWeight: '800' },
  signInArrow: { color: '#062b24', fontSize: 22, lineHeight: 18 },
  btnOff: { opacity: 0.5 },
  checkboxRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 20 },
  checkbox: { width: 18, height: 18, borderRadius: 4, borderWidth: 2, borderColor: '#55d7be' },
  checkboxOn: { backgroundColor: '#55d7be' },
  checkboxLabel: { color: '#d8e7e2', fontSize: 13 },
  demoBtn: { alignItems: 'center', paddingVertical: 12, marginTop: 10 },
  demoBtnText: { color: '#a8c0ba', fontSize: 13, fontWeight: '700', textDecorationLine: 'underline' },
  demoBtnHint: { color: '#5f7b74', fontSize: 11, textAlign: 'center', marginTop: 4 },
  demo: { backgroundColor: 'rgba(255,255,255,.06)', borderRadius: 12, padding: 14, marginTop: 24 },
  demoLabel: { color: '#7f9b94', fontSize: 10, fontWeight: '800', letterSpacing: 1 },
  demoText: { color: '#d8e7e2', fontSize: 13, fontWeight: '700', marginTop: 8 },
  demoPassword: { color: '#8eaaa2', fontSize: 12, marginTop: 4 },
  serverRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  serverInput: { flex: 1, color: '#fff', fontSize: 14, borderWidth: 1, borderColor: '#2f4a44', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 },
  serverBtn: { backgroundColor: '#2f4a44', borderRadius: 8, paddingHorizontal: 14, justifyContent: 'center' },
  serverBtnText: { color: '#d8e7e2', fontSize: 13, fontWeight: '800' },
  loginFooter: { color: '#77938c', fontSize: 11, textAlign: 'center', marginTop: 'auto', paddingBottom: 24 },
  safe: { flex: 1, ...water },
  center: { alignItems: 'center', justifyContent: 'center' },
  locationOffBanner: { backgroundColor: color.redSystem, marginHorizontal: 16, marginTop: 10, borderRadius: radius.card, paddingHorizontal: 16, paddingVertical: 12, ...shadow.floating },
  locationOffTitle: { color: '#FFFFFF', fontWeight: '700', fontSize: 15 },
  locationOffText: { color: '#FFFFFF', fontSize: 13, marginTop: 2 },
  header: { backgroundColor: barGlass, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.separator },
  headerTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  headerIdentity: { flex: 1, marginRight: 12, flexDirection: 'row', alignItems: 'center', gap: 10 },
  avatar: { width: 38, height: 38, borderRadius: 19, backgroundColor: color.tint, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: color.onTint, fontSize: 15, fontWeight: '700', letterSpacing: 0.3 },
  actionBar: { flexDirection: 'row', gap: 6, marginTop: 8 },
  action: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', height: 30, paddingHorizontal: 6, borderRadius: radius.pill, backgroundColor: color.fill },
  actionOn: { backgroundColor: color.tintFill },
  actionDanger: { backgroundColor: color.redFill },
  actionPressed: { opacity: 0.6 },
  actionDisabled: { opacity: 0.5 },
  actionDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: color.gray, marginRight: 6 },
  actionDotOn: { backgroundColor: color.greenSystem },
  actionText: { color: color.tint, fontSize: 12, fontWeight: '600', flexShrink: 1 },
  actionTextDanger: { color: color.red },
  actionCount: { minWidth: 17, height: 17, borderRadius: 9, paddingHorizontal: 4, marginLeft: 5, backgroundColor: color.orangeSystem, alignItems: 'center', justifyContent: 'center' },
  actionCountText: { color: '#fff', fontSize: 10, fontWeight: '700', ...tabular },
  historyControls: { flexDirection: 'row', gap: 6 },
  historyButton: { width: 30, height: 30, borderRadius: 15, backgroundColor: color.fill, alignItems: 'center', justifyContent: 'center' },
  historyButtonOff: { opacity: 0.35 },
  historyButtonText: { color: color.tint, fontSize: 25, lineHeight: 25, fontWeight: '500' },
  headerRight: { alignItems: 'flex-end', gap: 6 },
  demoBadge: { backgroundColor: color.purple, borderRadius: radius.pill, paddingHorizontal: 9, paddingVertical: 4 },
  demoBadgeText: { color: '#fff', fontSize: 10, fontWeight: '700', letterSpacing: 0.4 },
  kicker: { color: color.secondaryLabel, fontSize: 12, fontWeight: '600', letterSpacing: 0.4 },
  crewName: { color: color.label, fontSize: 20, fontWeight: '700', letterSpacing: -0.3 },
  role: { color: color.secondaryLabel, fontSize: 13, fontWeight: '500' },
  pendingBadge: { backgroundColor: color.orangeSystem, borderRadius: radius.pill, paddingHorizontal: 9, paddingVertical: 4 },
  pendingText: { color: '#fff', fontSize: 10, fontWeight: '700', ...tabular },
  content: { padding: 16, paddingBottom: 100 },
  title: { color: color.label, fontSize: 32, fontWeight: '800', letterSpacing: -0.6 },
  eyebrow: { color: color.secondaryLabel, fontSize: 13, fontWeight: '700', letterSpacing: 0.5, marginBottom: 2 },
  subtitle: { color: color.secondaryLabel, fontSize: 15, marginTop: 4, marginBottom: 20 },
  stats: { flexDirection: 'row', gap: 8, marginBottom: 24 },
  stat: { flex: 1, backgroundColor: color.surface, borderRadius: radius.tile + 4, padding: 14, ...shadow.card },
  statBar: { width: 22, height: 4, borderRadius: 2, marginBottom: 10 },
  statIcon: { marginBottom: 10 },
  statValue: { color: color.label, fontSize: 28, fontWeight: '700', letterSpacing: -0.5, ...tabular },
  statLabel: { color: color.secondaryLabel, fontSize: 12, fontWeight: '500', marginTop: 1 },
  statActive: { backgroundColor: color.tint },
  statValueActive: { color: '#fff' },
  statLabelActive: { color: 'rgba(255,255,255,0.8)' },
  section: { ...sectionHeader, marginBottom: 8, marginLeft: 4 },
  pendingSection: { backgroundColor: color.surface, borderRadius: radius.card, borderLeftWidth: 4, borderLeftColor: color.orangeSystem, padding: 16, marginBottom: 24, gap: 10, ...shadow.card },
  pendingSectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  pendingSectionTitle: { ...sectionHeader, color: color.orange },
  pendingSectionSubtitle: { color: color.secondaryLabel, fontSize: 13, marginTop: -4 },
  pendingCountPill: { backgroundColor: color.orangeSystem, borderRadius: 10, minWidth: 20, height: 20, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5 },
  pendingCountPillText: { color: '#fff', fontSize: 11, fontWeight: '700', ...tabular },
  pendingItemRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  pendingDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: color.orangeSystem },
  pendingItemTitle: { color: color.label, fontSize: 14, fontWeight: '600' },
  pendingItemMeta: { color: color.secondaryLabel, fontSize: 12, marginTop: 1 },
  sectionSmall: { ...sectionHeader, fontSize: 12, marginBottom: 8 },
  card: { backgroundColor: color.surface, borderRadius: radius.tile, flexDirection: 'row', alignItems: 'center', marginBottom: 12, overflow: 'hidden', ...shadow.card },
  cardPressed: { backgroundColor: color.fill },
  cardFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 12, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.separator },
  cardChevron: { paddingRight: 12 },
  severityDot: { width: 7, height: 7, borderRadius: 4, marginRight: 6 },
  severity: { width: 5, alignSelf: 'stretch' },
  cardBody: { flex: 1, paddingVertical: 16, paddingLeft: 16, paddingRight: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  jobId: { color: color.secondaryLabel, fontSize: 12, fontWeight: '600', ...tabular },
  status: { color: color.label, backgroundColor: color.fill, borderRadius: radius.pill, overflow: 'hidden', paddingHorizontal: 10, paddingVertical: 4, fontSize: 11, fontWeight: '600' },
  severityBadge: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 },
  severityBadgeText: { color: '#fff', fontSize: 11, fontWeight: '700', letterSpacing: 0.5 },
  jobTitle: { color: color.label, fontSize: 17, fontWeight: '600', marginTop: 10 },
  address: { color: color.secondaryLabel, fontSize: 14, marginTop: 4 },
  meta: { color: color.secondaryLabel, fontSize: 13, fontWeight: '500', ...tabular },
  iconLine: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 6 },
  iconLineText: { flex: 1, marginTop: 0 },
  metaGroup: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 },
  planLine: { color: color.label, fontSize: 13, fontWeight: '600', marginTop: 6 },
  glimpse: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#1f6feb', marginHorizontal: 16, marginTop: 10, borderRadius: radius.card, paddingHorizontal: 16, paddingVertical: 12, ...shadow.floating },
  glimpseJob: { backgroundColor: '#c2410c' },
  glimpseTitle: { color: '#fff', fontSize: 15, fontWeight: '700' },
  glimpseText: { color: '#fff', fontSize: 13, marginTop: 2 },
  glimpseClose: { color: '#fff', fontSize: 22, fontWeight: '600', paddingHorizontal: 4 },
  mapNotice: { paddingHorizontal: 16, paddingTop: 8 },
  cancelledDot: { backgroundColor: color.redSystem },
  pendingDismiss: { backgroundColor: color.orangeFill, borderRadius: radius.pill, paddingHorizontal: 12, paddingVertical: 6 },
  pendingDismissText: { color: color.orange, fontSize: 13, fontWeight: '600' },
  messageRowOwn: { backgroundColor: color.tintFill },
  composer: { gap: 8, marginTop: 6 },
  composerJobs: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  composerJob: { borderRadius: radius.pill, paddingHorizontal: 12, paddingVertical: 6, backgroundColor: color.fill },
  composerJobOn: { backgroundColor: color.tint },
  composerJobText: { color: color.tint, fontSize: 13, fontWeight: '600' },
  composerJobTextOn: { color: '#fff' },
  composerInput: { backgroundColor: color.surface, borderWidth: 1, borderColor: color.separator, borderRadius: radius.field, padding: 12, fontSize: 16, color: color.label, minHeight: 60, textAlignVertical: 'top' },
  reassignBox: { gap: 8 },
  reassignRow: { flexDirection: 'row', gap: 8 },
  siteBlock: { backgroundColor: color.redFill, borderRadius: radius.card, padding: 12, gap: 8 },
  siteBlockText: { color: color.red, fontSize: 14, fontWeight: '600' },
  scanRow: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: color.surface, paddingHorizontal: 14, paddingVertical: 11 },
  scanTitle: { color: color.label, fontSize: 14, fontWeight: '600' },
  scanMapBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: color.tintFill, borderRadius: radius.pill, paddingHorizontal: 12, paddingVertical: 6 },
  scanMapBtnText: { color: color.tint, fontSize: 13, fontWeight: '600' },
  photoCameraTag: { position: 'absolute', left: 10, bottom: 10, color: 'rgba(255,255,255,0.7)', fontSize: 12, fontWeight: '700', textShadowColor: 'rgba(0,0,0,0.35)', textShadowRadius: 2 },
  noticeBanner: { backgroundColor: color.redFill, borderRadius: radius.card, padding: 16, marginBottom: 16, gap: 6 },
  noticeText: { color: color.red, fontSize: 14, fontWeight: '600' },
  noticeDismiss: { color: color.red, fontSize: 12, fontWeight: '500', opacity: 0.8 },
  empty: { paddingTop: 40 },
  nav: { position: 'absolute', bottom: 8, left: 12, right: 12, borderRadius: 29, flexDirection: 'row', padding: 6, backgroundColor: 'rgba(255,255,255,0.55)', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(0,0,0,0.08)', ...shadow.floating },
  navGlass: { ...StyleSheet.absoluteFillObject, borderRadius: 29, overflow: 'hidden' },
  navItem: { flex: 1, alignItems: 'center', justifyContent: 'center', borderRadius: 23, paddingVertical: 4, paddingHorizontal: 2, gap: 2 },
  navItemActive: { backgroundColor: color.tintFill },
  navText: { color: color.secondaryLabel, fontSize: 11, lineHeight: 14, fontWeight: '600' },
  navActive: { color: color.tint, fontWeight: '700' },
  detailSafe: { flex: 1, ...water },
  detailHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, backgroundColor: color.background, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.separator },
  detailBack: { color: color.tint, fontSize: 16, fontWeight: '600' },
  detailId: { color: color.label, fontSize: 16, fontWeight: '600', ...tabular },
  detailContent: { padding: 16, gap: 14, paddingBottom: 32 },
  detailStats: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: color.surface, borderRadius: radius.card, padding: 16, ...shadow.card },
  checklistLock: { backgroundColor: color.orangeFill, borderRadius: radius.card, padding: 12 },
  checklistLockText: { color: color.orange, fontSize: 13, fontWeight: '600', textAlign: 'center' },
  secondaryBtn: { backgroundColor: color.tintFill, borderRadius: radius.button, minHeight: 44, padding: 12, alignItems: 'center', justifyContent: 'center' },
  secondaryBtnText: { color: color.tint, fontSize: 16, fontWeight: '600' },
  messagesPanel: { backgroundColor: color.surface, borderRadius: radius.card, padding: 14, gap: 10, ...shadow.card },
  messagesHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  messagesClose: { color: color.tint, fontSize: 14, fontWeight: '600' },
  messageRow: { backgroundColor: color.surface, borderRadius: radius.field, padding: 12, ...shadow.card },
  messageBody: { color: color.label, fontSize: 15, lineHeight: 20 },
  messageMeta: { color: color.secondaryLabel, fontSize: 11, marginTop: 5, ...tabular },
  assetRow: { gap: 8 },
  assetValue: { color: color.label, fontSize: 14, fontWeight: '500' },
  scannerWrap: { minHeight: 560, marginBottom: 12, borderRadius: radius.card, overflow: 'hidden' },
  photoCamera: { backgroundColor: '#000', borderRadius: radius.tile + 4, overflow: 'hidden', padding: 10, gap: 10 },
  photoCameraPreview: { height: 400, borderRadius: 12, overflow: 'hidden' },
  photoCameraError: { color: '#ffb5a8', fontSize: 12, paddingHorizontal: 4 },
  photoCameraActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 6 },
  photoCameraSide: { flex: 1, minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 },
  photoCameraCancel: { color: '#fff', fontSize: 17 },
  shutterRing: { width: 72, height: 72, borderRadius: 36, borderWidth: 4, borderColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  shutter: { width: 58, height: 58, borderRadius: 29, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  photoCameraPermission: { backgroundColor: color.surface, borderRadius: radius.card, padding: 16, gap: 10, ...shadow.card },
  primaryBtn: { backgroundColor: color.tint, borderRadius: radius.button, minHeight: 50, padding: 14, alignItems: 'center', justifyContent: 'center' },
  completionSummary: { backgroundColor: color.greenFill, borderRadius: radius.card, padding: 16, gap: 4 },
  restoredBox: { marginTop: 12 },
  restoredRow: { flexDirection: 'row', gap: 8, marginTop: 6 },
  restoredChoice: { flex: 1, minHeight: 44, paddingVertical: 10, borderRadius: radius.button, alignItems: 'center', justifyContent: 'center', backgroundColor: color.fill },
  restoredChoiceOn: { backgroundColor: color.tint },
  restoredChoiceText: { fontWeight: '600', color: color.tint },
  restoredChoiceTextOn: { color: '#fff' },
  completionSummaryTitle: { color: color.green, fontSize: 14, fontWeight: '700' },
  completionSummaryLine: { color: color.label, fontSize: 13 },
  primaryBtnText: { color: '#fff', fontSize: 17, fontWeight: '600' },
  offlineBadgeRow: { flexDirection: 'row', alignItems: 'center', gap: 7, marginBottom: 14 },
  offlineDot: { width: 8, height: 8, borderRadius: 4 },
  offlineDotOn: { backgroundColor: color.greenSystem },
  offlineDotOff: { backgroundColor: color.gray },
  offlineBadgeText: { color: color.secondaryLabel, fontSize: 13, flex: 1 },
  routeAllBtn: { backgroundColor: color.tint, borderRadius: radius.button, minHeight: 48, padding: 13, alignItems: 'center', justifyContent: 'center', marginBottom: 16 },
  routeAllBtnText: { color: '#fff', fontWeight: '600', fontSize: 15 },
  mapPanel: { backgroundColor: color.surface, borderRadius: radius.card, padding: 12, ...shadow.card },
  packProgressTrack: { height: 6, borderRadius: 3, backgroundColor: color.fill, overflow: 'hidden', marginTop: -6, marginBottom: 12 },
  packProgressFill: { height: 6, borderRadius: 3, backgroundColor: color.tint },
  mapLegend: { color: color.secondaryLabel, fontSize: 12, marginTop: 10 },
  mapControls: { flexDirection: 'row', gap: 8, marginTop: 10 },
  mapControlButton: { flex: 1, backgroundColor: color.fill, borderRadius: radius.button, minHeight: 44, paddingVertical: 10, alignItems: 'center', justifyContent: 'center' },
  mapControlText: { color: color.tint, fontSize: 13, fontWeight: '600' },
  mapControlDisabled: { color: color.tertiaryLabel },
  packPauseBtn: { flex: 0, marginBottom: 16 },
  mapSelectedCard: { backgroundColor: color.surface, borderRadius: radius.card, padding: 16, marginTop: 12, gap: 8, ...shadow.floating },
  mapSelectedTitle: { color: color.label, fontSize: 17, fontWeight: '600' },
  mapSelectedMeta: { color: color.secondaryLabel, fontSize: 13, ...tabular },
  mapGuideText: { color: color.label, fontSize: 15, fontWeight: '600' },
  mapArrivedText: { color: color.green },
  mapOfflineNote: { backgroundColor: color.orangeFill, borderRadius: radius.field, padding: 12, gap: 3 },
  mapOfflineNoteTitle: { color: color.orange, fontSize: 14, fontWeight: '600' },
  mapOfflineNoteText: { color: color.label, fontSize: 13 },
  mapEmpty: { color: color.secondaryLabel, fontSize: 14, marginTop: 16, textAlign: 'center' },
  profilePanel: { alignItems: 'center', backgroundColor: color.surface, borderRadius: radius.tile + 4, paddingVertical: 22, paddingHorizontal: 16, ...shadow.card },
  profileAvatar: { width: 76, height: 76, borderRadius: 38, backgroundColor: color.tint, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  profileAvatarText: { color: '#fff', fontSize: 32, fontWeight: '700' },
  profileName: { color: color.label, fontSize: 24, fontWeight: '700', letterSpacing: -0.4 },
  profileRole: { color: color.tint, fontSize: 13, fontWeight: '600', marginTop: 3 },
  profileLead: { color: color.secondaryLabel, fontSize: 13, marginTop: 5 },
  profileGrid: { flexDirection: 'row', gap: 8, marginTop: 12 },
  profileDetails: { backgroundColor: color.surface, borderRadius: radius.card, padding: 16, marginTop: 12, gap: 10, ...shadow.card },
  profileDetailLine: { color: color.label, fontSize: 14 },
  groupHeader: { ...sectionHeader, fontSize: 12, marginTop: 24, marginBottom: 6, marginLeft: 16 },
  group: { backgroundColor: color.surface, borderRadius: radius.tile, overflow: 'hidden', ...shadow.card },
  groupRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: 14 },
  groupRowBody: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingVertical: 13, paddingRight: 16 },
  groupRowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.separator },
  groupRowLabel: { color: color.label, fontSize: 16 },
  groupRowValue: { color: color.secondaryLabel, fontSize: 15, flexShrink: 1, textAlign: 'right' },
  logoutBtn: { marginTop: 24, minHeight: 48, padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', borderRadius: radius.tile, backgroundColor: color.surface, ...shadow.card },
  logoutBtnText: { color: color.red, fontSize: 16, fontWeight: '600' },
});
