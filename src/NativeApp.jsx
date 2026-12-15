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
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import * as WebBrowser from 'expo-web-browser';
import * as Network from 'expo-network';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  restoreSession,
  onSessionEnded,
  logout as authLogout,
  isAuthenticated,
  myCrewId,
  isBiometricEnabled,
  setBiometricEnabled,
} from './lib/auth';
import { biometricUnlock } from './lib/biometric';
import { JOB_POLL_INTERVAL_MS } from './config';
import { reportTrackingState, getCurrentCrew, fetchMyJobs, clearJobCache, updateJobStatus, getJobMessages, getJobPhotos, getCrewMessages, saveAssetScan, getAssetScans, isNotYourJob, postJobCompletion, postJobChecklist, reopenJob, getWorkOrder, startWorkOrder, closeWorkOrder, requestReassignment, getReassignRequest, reportJobSeen } from './lib/api.js';
import { getLocation } from './lib/location';
import { uploadCapturedPhoto } from './lib/photos';
import { siteBlock, SITE_STATUSES } from './lib/siteCheck';
import { loadDraft, saveDraft, clearDraft, saveLastPage, loadLastPage } from './lib/jobDraft';
import { setupAlerts, findNewJobs, findNewMessages, alertNewJobs, alertNewMessages, reportDelivered, isOwnMessage } from './lib/alerts';
import { watchMessages } from './lib/liveMessages';
import { queueUpdate, queueScan, queueCompletion, queueChecklist, queueWorkOrder, keepUndeliveredCompletion, getUndeliveredCompletion, clearUndeliveredCompletion, isRetryable, isRefusal, flushQueue, getQueueLength, getQueueItems, pendingPhotoRoom, MAX_PENDING_PHOTOS, PHOTO_FILE_MISSING } from './lib/offlineQueue';
import { localDate, workOrderId, viewWorkOrder, startPayload, closePayload } from './lib/workOrder';
import { getCachedWorkOrder, cacheWorkOrder, getPendingWorkOrder, setPendingWorkOrder, getLastMembers, saveLastMembers, clearWorkOrderCache } from './lib/workOrderStore';
import DailyWorkOrder from './components/DailyWorkOrder';
import { SUBMITTED_LABEL, VERIFY_WAIT_LABEL, awaitingVerification, RESTORED_CHOICES, isCompleted, canSendCompletion, canResendCompletion, canReopen, isReadOnly, completionPayload, serverJobUpdate } from './lib/jobFlow';
import { startCrewTracking, stopCrewTracking, autoStartCrewTracking, setTrackingPausedByCrew, isLocationServiceOn } from './lib/backgroundLocation';
import { flushLocations, getPendingLocationCount } from './lib/locationQueue';
import { downloadPack } from './lib/offlineMap/areaStore';
import { ensureRegionPack, ensureJobPacks, offlineMapStatus, downloadOfflineMapsNow } from './lib/offlineMap/mapPacks';
import CrewMap from './components/CrewMap';
import { usingMapTestServer } from './lib/mapServer';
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
import { color } from './ui/theme';
import { styles } from './ui/appStyles';
import { DONE_STATUSES, isJobDone, MONTHS, jobPlanLine, severityColors, statusTone } from './screens/jobHelpers';
import { WorkOrderCard, JobStats, JobsPageHeader, JobCardList, jobsForFilter, jobsEmptyText } from './screens/JobList';
import { CrewLogin } from './screens/CrewLogin';
import { HeaderAction } from './screens/HeaderAction';
import { MessageComposer } from './screens/MessageComposer';
import { PhotoCamera } from './screens/PhotoCamera';
import { ProfileScreen } from './screens/ProfileScreen';
import { OfflineMapBanner } from './screens/OfflineMapBanner';
import { Icon, PressableScale, IconTile, IconCircle, NavBar, CardHeader, SegmentBar, Capsule, StatusTracker, ListRow, Callout } from './ui/kit';
import { BlurView, BlurTargetView } from 'expo-blur';
import { quiet, logError, installCrashHandler, uploadErrorLog } from './lib/errorLog';

WebBrowser.maybeCompleteAuthSession();
// Uncaught JS errors are written to the phone's error log before the app closes.
installCrashHandler();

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


const WEEKDAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
const TAB_ICONS = { Dashboard: 'home', Today: 'calendar', Jobs: 'briefcase', Map: 'map', Profile: 'person-circle' };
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
    <Pressable accessibilityRole="button" style={styles.noticeBanner} onPress={onDismiss} accessibilityLabel="Dismiss notice">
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
      <Pressable accessibilityRole="button" onPress={onDismiss} hitSlop={10} accessibilityLabel="Dismiss">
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
    logError('crash.render', Object.assign(new Error(error?.message || String(error)), { stack: `${error?.stack || ''}\n${info?.componentStack || ''}` }));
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
  // Jobs still to do: the ones that need a map with no signal.
  const openJobs = useMemo(() => liveJobs.filter((j) => !isJobDone(j)), [liveJobs]);
  // Offline map reminder on the Dashboard (lib/offlineMap/mapPacks.js), re-read when the jobs change and every 15 s.
  const [mapStatus, setMapStatus] = useState(null);
  const [mapBusy, setMapBusy] = useState(false);
  const openJobsKey = openJobs.map((j) => `${j.id}@${j.coordinates?.lat},${j.coordinates?.lon}`).join('|');
  useEffect(() => {
    if (!authenticated || !isAuthenticated() || !canUseMapServer()) {
      setMapStatus(null);
      return undefined;
    }
    let alive = true;
    const check = () => offlineMapStatus(openJobs).then((next) => { if (alive) setMapStatus(next); });
    check();
    const timer = setInterval(check, 15000);
    return () => { alive = false; clearInterval(timer); };
  }, [authenticated, openJobsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const downloadMapsNow = useCallback(async () => {
    setMapBusy(true);
    try {
      await downloadOfflineMapsNow(openJobs);
    } finally {
      setMapBusy(false);
      setMapStatus(await offlineMapStatus(openJobs));
    }
  }, [openJobs]);
  const glimpseTimer = useRef(null);
  const showGlimpse = useCallback((g) => {
    setGlimpse(g);
    clearTimeout(glimpseTimer.current);
    glimpseTimer.current = setTimeout(() => setGlimpse(null), GLIMPSE_MS);
  }, []);
  useEffect(() => () => clearTimeout(glimpseTimer.current), []);
  useEffect(() => {
    AsyncStorage.getItem(DISMISSED_CANCELLED_KEY).then((raw) => setDismissedCancelled(raw ? JSON.parse(raw) : [])).catch(quiet('storage.readDismissed'));
    AsyncStorage.getItem(MESSAGES_READ_KEY).then((raw) => setMessagesReadAt(Number(raw) || 0)).catch(quiet('storage.readMessagesRead'));
  }, []);
  const dismissCancelled = useCallback((jobId) => {
    setDismissedCancelled((cur) => {
      // Only ids of jobs still on the list are worth keeping.
      const next = [...cur.filter((id) => jobs.some((j) => j.id === id)), jobId];
      AsyncStorage.setItem(DISMISSED_CANCELLED_KEY, JSON.stringify(next)).catch(quiet('storage.saveDismissed'));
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
    if (authenticated) isBiometricEnabled().then(setBiometricOn).catch(quiet('biometric.status'));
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
    reportTrackingState(crewId, on ? 'on' : 'off', reason).catch(quiet('tracking.report'));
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
        if (changed) reportTrackingState(crewId, 'off', 'location_services_off').catch(quiet('tracking.report'));
      } else if (!on && reason !== 'turned_off') {
        if (returned || (changed && wasKnown)) runAutoStart();
      } else if (changed && wasKnown && on) {
        reportTrackingState(crewId, 'on').catch(quiet('tracking.report'));
      }
    };
    check();
    const timer = setInterval(() => check(), 20000);
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') check(true); });
    return () => { clearInterval(timer); sub.remove(); };
  }, [authenticated, runAutoStart]);

  const openAppSettings = useCallback(() => { Linking.openSettings().catch(quiet('settings.open')); }, []);

  const openLocationSettings = useCallback(() => {
    if (Platform.OS === 'android') {
      Linking.sendIntent('android.settings.LOCATION_SOURCE_SETTINGS').catch(() => Linking.openSettings());
    } else {
      Linking.openSettings().catch(quiet('settings.open'));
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
        reportTrackingState(crew.id, 'off', 'turned_off').catch(quiet('tracking.report'));
        return;
      }
      console.log('[toggleTracking] starting, crew.id =', crew.id);
      await setTrackingPausedByCrew(false);
      const { on, reason } = await startCrewTracking(crew.id);
      console.log('[toggleTracking] startCrewTracking returned:', on, reason);
      applyTracking(on, reason);
      reportTrackingState(crew.id, on ? 'on' : 'off', reason).catch(quiet('tracking.report'));
    } catch (err) {
      const error = err?.message || String(err);
      console.log('[toggleTracking] ERROR:', error);
      applyTracking(false, 'start_failed', error);
      reportTrackingState(crew.id, 'off', 'start_failed').catch(quiet('tracking.report'));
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
      reportTrackingState(myCrewId(), 'off', 'signed_out').catch(quiet('tracking.report')),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    await stopCrewTracking().catch(quiet('tracking.stop'));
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
  // Also when the server says this crew login was signed in on another phone (reason 'replaced').
  const [loginNotice, setLoginNotice] = useState('');
  useEffect(() => onSessionEnded((reason) => {
    if (reason === 'replaced') setLoginNotice('You were signed out because this crew login was signed in on another phone.');
    signOut().catch(quiet('auth.signOut'));
  }), [signOut]);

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
    getCurrentCrew().then(setCrew).catch(quiet('crew.load'));
    loadWorkOrder().catch(quiet('workOrder.load'));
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
          // A map around each job outside the crew's area, while there is still signal.
          if (canUseMapServer()) ensureJobPacks(items.filter((j) => !j.cancelled && !isJobDone(j))).catch(quiet('map.jobPacks'));
          findNewJobs(myCrewId(), items).then((fresh) => {
            if (!fresh.length) return;
            alertNewJobs(fresh);
            showGlimpse({
              kind: 'job',
              title: fresh.length === 1 ? `New job assigned: ${fresh[0].id}` : `${fresh.length} new jobs assigned`,
              text: fresh.length === 1 ? [fresh[0].severity, fresh[0].title, fresh[0].address].filter(Boolean).join(' · ') : fresh.map((j) => j.id).join(', '),
              jobId: fresh[0].id,
            });
          }).catch(quiet('alerts.newJobs'));
        }
      })
      .catch(quiet('jobs.refresh'));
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
        .catch(quiet('messages.load'));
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
    AsyncStorage.setItem(MESSAGES_READ_KEY, String(now)).catch(quiet('storage.saveMessagesRead'));
    setMessagesVisible(true);
  }, []);
  const reloadMessages = useCallback(() => {
    if (!crew.id || !isAuthenticated()) return Promise.resolve();
    return getCrewMessages(crew.id).then((items) => Array.isArray(items) && setCrewMessages(items)).catch(quiet('messages.reload'));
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
    .catch(quiet('queue.read')), []);

  // Send pending-sync items (status changes, photos, QR scans made without
  // signal): on sign-in, as soon as the network comes back, and every 30 s.
  const syncPending = useCallback(() => {
    if (!authenticated) return Promise.resolve();
    // Demo mode has no real backend to flush against, and re-fetching demo
    // jobs would just overwrite locally-advanced statuses — only refresh the
    // pending list for display.
    if (!isAuthenticated()) return reloadPending();
    // Errors recorded on the phone go to the server too (at most once a minute).
    uploadErrorLog(myCrewId()).catch(quiet('errors.upload'));
    return flushQueue()
      .then((result) => {
        (result?.dropped ?? []).forEach((item) => addNotice(droppedUpdateNotice(item)));
        // OMS-03: accepted by the server but not applied (late, or the job is locked).
        (result?.notApplied ?? []).forEach((item) => addNotice(`${itemLabel(item)} ${item.reason}`));
        return reloadPending();
      })
      .then(refresh)
      .catch(quiet('queue.sync'));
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
    const flush = () => flushLocations().then((r) => setPendingLocations(r.remaining)).catch(quiet('locations.flush'));
    getPendingLocationCount().then(setPendingLocations).catch(quiet('locations.count'));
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
          downloadPack().catch(quiet('map.downloadPack'));
          ensureRegionPack().catch(quiet('map.regionPack'));
        }
      })
      .catch(quiet('network.state'));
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
        <Pressable accessibilityRole="button" style={[styles.signIn, { marginTop: 20 }]} disabled={biometricBusy} onPress={handleBiometricUnlock}>
          <Text style={styles.signInText}>{biometricBusy ? 'Checking…' : 'Try again'}</Text>
          <Text style={styles.signInArrow}>→</Text>
        </Pressable>
        <Pressable accessibilityRole="button"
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
    return <CrewLogin notice={loginNotice} onSuccess={() => { setLoginNotice(''); setAuthenticated(true); }} />;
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
              <Pressable accessibilityRole="button" style={[styles.historyButton, !backStack.length && styles.historyButtonOff]} disabled={!backStack.length} onPress={goBack} accessibilityLabel="Go back">
                <Icon name="chevron-back" size={18} color={color.tint} />
              </Pressable>
              <Pressable accessibilityRole="button" style={[styles.historyButton, !forwardStack.length && styles.historyButtonOff]} disabled={!forwardStack.length} onPress={goForward} accessibilityLabel="Go forward">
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
      {tab === 'Dashboard' || tab === 'Jobs' ? (
        // The job lists draw only the cards on or near the screen (FlatList),
        // so a long list stays smooth; everything above the cards is the header.
        <JobCardList
          key={tab}
          jobs={tab === 'Jobs' ? jobsForFilter(liveJobs, jobFilter) : liveJobs}
          empty={tab === 'Jobs' ? jobsEmptyText(jobFilter) : 'No jobs assigned.'}
          onPressJob={(job) => openPage({ tab, jobId: job.id })}
          contentContainerStyle={[styles.content, { paddingBottom: 110 + insets.bottom }]}
          header={(
            <>
              <NoticeBanner notice={notice} onDismiss={() => setNotice('')} />
              {tab === 'Jobs' ? (
                <JobsPageHeader jobs={liveJobs} filter={jobFilter} onFilter={setJobFilter} />
              ) : (
          <>
            <Text style={styles.eyebrow}>{WEEKDAYS[new Date().getDay()]}, {new Date().getDate()} {MONTHS[new Date().getMonth()]}</Text>
            <Text style={styles.title}>Today&apos;s field work</Text>
            <Text style={styles.subtitle}>Priority outages assigned to your crew.</Text>
            <OfflineMapBanner status={mapStatus} busy={mapBusy} onDownload={downloadMapsNow} />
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
                    <Pressable accessibilityRole="button" style={styles.pendingDismiss} onPress={() => dismissCancelled(job.id)} accessibilityLabel={`Dismiss cancelled job ${job.id}`}>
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
          </>
              )}
            </>
          )}
        />
      ) : (
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: 110 + insets.bottom }]}>
        <NoticeBanner notice={notice} onDismiss={() => setNotice('')} />
        {tab === 'Today' ? (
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
        ) : tab === 'Profile' ? (
          <ProfileScreen crew={crew} jobs={liveJobs} onLogout={signOut} />
        ) : (
          <View style={styles.empty}>
            <Text style={styles.title}>{tab}</Text>
            <Text style={styles.subtitle}>This field workspace is ready for your next assignment.</Text>
          </View>
        )}
      </ScrollView>
      )}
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
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === item }}
            accessibilityLabel={item}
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
  const loadUndelivered = () => getUndeliveredCompletion(job.id).then(setUndelivered).catch(quiet('job.undelivered'));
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
    getAssetScans(job.id).then((scans) => setAssetScans(Array.isArray(scans) ? scans : [])).catch(quiet('job.assetScans'));
  }, [job.id]);

  // The crew opened the job: the dashboard shows they have seen it.
  useEffect(() => {
    if (!job.openedAt && isAuthenticated()) reportJobSeen(job.id, 'opened').catch(quiet('job.reportOpened'));
    getReassignRequest(job.id).then((r) => setReassign(r?.request || null)).catch(quiet('job.reassignRequest'));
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
    getJobMessages(job.id).then((items) => Array.isArray(items) && setOmsMessages(items)).catch(quiet('job.messages'));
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
              <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={resendCompletion} disabled={advancing}>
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
              <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={reopen} disabled={reopening}>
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
              <Pressable accessibilityRole="button" style={[styles.quietBtn, { flex: 1 }]} onPress={() => setReassignOpen(false)} disabled={reassignBusy}>
                <Text style={styles.secondaryBtnText}>Cancel</Text>
              </Pressable>
              <Pressable accessibilityRole="button" style={[styles.primaryBtn, { flex: 2 }, (reassignReason.trim().length < 3 || reassignBusy) && { opacity: 0.5 }]} onPress={sendReassign} disabled={reassignReason.trim().length < 3 || reassignBusy}>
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
                      <Pressable accessibilityRole="button" style={styles.scanMapBtn} onPress={() => onShowOnMap({ lat: Number(scan.lat), lon: Number(scan.lon), title: `Asset ${scan.asset_id || scan.assetId}`, lines: [`Scanned for ${job.id}`] })}>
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
            <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={() => onNavigate(job)}>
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


