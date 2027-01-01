import { useCallback, useEffect, useRef, useState } from 'react';
import { assertProdClientApiUrl, resolveDevClientApiUrl } from './prod-origin.js';
import {
  DEFAULT_POST_MUTATION_TIMEOUT_MS,
  createApiError,
  createSingleFlightCoordinator,
  executeMutationRequest,
  resolveColdStartPolicy,
  runBoundedGetWithColdStartRetry
} from './cold-start.js';
import { useMatchmaking } from './matchmaking/useMatchmaking.js';
import MatchmakingPanel from './matchmaking/MatchmakingPanel.jsx';
import ProfileDiscoveryPanel from './profile/ProfileDiscoveryPanel.jsx';
import AdminModerationPanel from './safety/AdminModerationPanel.jsx';
import LegalSafetyPages, {
  LEGAL_SECTIONS,
  clearLegalHash,
  legalHashFor,
  readLegalHash
} from './legal/LegalSafetyPages.jsx';
import { ChatZyLogoMark, ChatZyWordmark } from './components/brand/ChatZyBrand.jsx';
import HeroBrandPreview from './components/brand/HeroBrandPreview.jsx';
import {
  Alert,
  Badge,
  Button,
  Card,
  Field,
  LoadingState,
  Modal,
  OtpInput,
  TabGroup,
  TextInput
} from './components/ui/index.js';

const API_URL = typeof __CHATZY_PROD_API_URL__ === 'string'
  ? assertProdClientApiUrl(__CHATZY_PROD_API_URL__)
  : resolveDevClientApiUrl(import.meta.env && import.meta.env.VITE_API_URL);

const OTP_RESEND_COOLDOWN_MS = 60_000;
const NAV_ITEMS = Object.freeze([
  Object.freeze({ key: 'discover', desktopLabel: 'Discover', mobileLabel: 'Discover' }),
  Object.freeze({ key: 'profile', desktopLabel: 'My Profile', mobileLabel: 'Profile' }),
  Object.freeze({ key: 'privacy', desktopLabel: 'Settings / Privacy', mobileLabel: 'Privacy' }),
  Object.freeze({ key: 'chats', desktopLabel: 'Chats', mobileLabel: 'Chats' })
]);

function defaultFetch(...args) {
  return globalThis.fetch(...args);
}

function defaultNow() {
  return Date.now();
}

const DEFAULT_TIMERS = Object.freeze({
  setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
  clearTimeout: id => globalThis.clearTimeout(id)
});

function normalizeBaseUrl(rawUrl) {
  return typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : '';
}

function readModerationHash() {
  try {
    return typeof window !== 'undefined' && window.location?.hash === '#moderation';
  } catch {
    return false;
  }
}

function clearModerationHash() {
  try {
    if (typeof window === 'undefined' || !window.location) return;
    if (window.location.hash !== '#moderation') return;
    if (typeof window.history?.replaceState === 'function') {
      const nextUrl = `${window.location.pathname || '/'}${window.location.search || ''}`;
      window.history.replaceState(null, '', nextUrl);
    } else {
      window.location.hash = '';
    }
  } catch {
    /* noop */
  }
}

export default function App({
  apiUrl = API_URL,
  fetchImpl = defaultFetch,
  now = defaultNow,
  timers = DEFAULT_TIMERS,
  coldStartMaxWaitMs = undefined,
  coldStartAttemptTimeoutMs = undefined,
  coldStartInitialDelayMs = undefined,
  coldStartMaxDelayMs = undefined,
  coldStartMaxAttempts = undefined,
  coldStartCoordinator = null,
  postTimeoutMs = DEFAULT_POST_MUTATION_TIMEOUT_MS,
  healthTimeoutMs = undefined
} = {}) {
  const baseUrl = normalizeBaseUrl(apiUrl);
  const coldStartPolicy = resolveColdStartPolicy(baseUrl, {
    ...(coldStartMaxWaitMs !== undefined ? { maxWaitMs: coldStartMaxWaitMs } : {}),
    ...(coldStartAttemptTimeoutMs !== undefined ? { attemptTimeoutMs: coldStartAttemptTimeoutMs } : {}),
    ...(coldStartInitialDelayMs !== undefined ? { initialDelayMs: coldStartInitialDelayMs } : {}),
    ...(coldStartMaxDelayMs !== undefined ? { maxDelayMs: coldStartMaxDelayMs } : {}),
    ...(coldStartMaxAttempts !== undefined ? { maxAttempts: coldStartMaxAttempts } : {})
  });
  const ownCoordinatorRef = useRef(null);
  if (!ownCoordinatorRef.current) {
    ownCoordinatorRef.current = createSingleFlightCoordinator();
  }
  const coordinator = coldStartCoordinator ?? ownCoordinatorRef.current;

  const [email, setEmail] = useState('');
  const [authMode, setAuthMode] = useState('register');
  const [displayName, setDisplayName] = useState('');
  const [adultAttested, setAdultAttested] = useState(false);
  const [code, setCode] = useState('');
  const [step, setStep] = useState('email');
  const [user, setUser] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [waking, setWaking] = useState(false);
  const [sessionConflict, setSessionConflict] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [selectedNav, setSelectedNav] = useState(null);
  const [moderationRoute, setModerationRoute] = useState(() => readModerationHash());
  const [legalSection, setLegalSection] = useState(() => readLegalHash());
  const [profileDirty, setProfileDirty] = useState(false);
  const [profileDiscardSignal, setProfileDiscardSignal] = useState(0);
  const [pendingNavTarget, setPendingNavTarget] = useState(null);
  const [resendAvailableAt, setResendAvailableAt] = useState(0);
  const [resendClockNow, setResendClockNow] = useState(() => now());
  const [isMobileTopbar, setIsMobileTopbar] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 860px)').matches
      : true
  ));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(max-width: 860px)');
    const sync = () => setIsMobileTopbar(Boolean(mq.matches));
    sync();
    window.addEventListener('resize', sync);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => {
        window.removeEventListener('resize', sync);
        mq.removeEventListener('change', sync);
      };
    }
    mq.addListener?.(sync);
    return () => {
      window.removeEventListener('resize', sync);
      mq.removeListener?.(sync);
    };
  }, []);

  const userRef = useRef(null);
  userRef.current = user;
  const revalidatingRef = useRef(false);
  const submitInFlightRef = useRef(false);
  const lastHealthyAtRef = useRef(null);
  const lastWarmAttemptAtRef = useRef(null);
  const authEpochRef = useRef(0);
  const unmountAbortRef = useRef(null);
  const heroTriggerRef = useRef(null);
  const authDialogRef = useRef(null);
  const displayNameInputRef = useRef(null);
  const collegeEmailInputRef = useRef(null);
  const codeInputRef = useRef(null);
  const profileDirtyDialogRef = useRef(null);
  const profileDirtyKeepRef = useRef(null);
  const wasAuthOpenRef = useRef(false);
  const prevStepRef = useRef('email');
  const wasLegalRef = useRef(false);
  const profileDirtyRef = useRef(false);
  profileDirtyRef.current = profileDirty;
  const selectedNavRef = useRef(null);
  selectedNavRef.current = selectedNav;
  const runtimeRef = useRef(null);
  runtimeRef.current = { baseUrl, fetchImpl, now, timers, coldStartPolicy, coordinator, postTimeoutMs };

  const recordHealthy = useCallback(() => {
    const t = runtimeRef.current.now();
    if (Number.isFinite(t)) lastHealthyAtRef.current = t;
  }, []);

  const fetchAuthSessionMe = useCallback(async ({
    signal = null,
    epoch = authEpochRef.current,
    onRetry = null
  } = {}) => {
    const rt = runtimeRef.current;
    const dedupeKey = `GET:${rt.baseUrl}/api/auth/me#epoch=${epoch}`;
    const execute = async activeSignal => {
      const result = await runBoundedGetWithColdStartRetry({
        method: 'GET',
        url: `${rt.baseUrl}/api/auth/me`,
        fetchImpl: rt.fetchImpl,
        fetchOptions: {
          credentials: 'include',
          headers: { Accept: 'application/json' }
        },
        policy: rt.coldStartPolicy,
        signal: activeSignal,
        now: rt.now,
        timers: rt.timers,
        onRetry
      });
      const body = result.body;
      if (!body?.user || typeof body.user.id !== 'string') {
        throw createApiError('The server returned an unexpected session response. Please try again.', {
          status: result.status ?? 200,
          code: 'INVALID_SESSION_PAYLOAD',
          transient: false
        });
      }
      recordHealthy();
      return body;
    };

    try {
      return await rt.coordinator.run(dedupeKey, execute, { signal });
    } catch (err) {
      if (err?.status === 401) {
        recordHealthy();
      }
      throw err;
    }
  }, [recordHealthy]);

  const warmReadiness = useCallback(({ signal = null } = {}) => {
    const rt = runtimeRef.current;
    const dedupeKey = `GET:${rt.baseUrl}/api/ready`;
    return rt.coordinator.run(dedupeKey, async activeSignal => {
      const result = await runBoundedGetWithColdStartRetry({
        method: 'GET',
        url: `${rt.baseUrl}/api/ready`,
        fetchImpl: rt.fetchImpl,
        fetchOptions: {
          credentials: 'include',
          headers: { Accept: 'application/json' }
        },
        policy: {
          ...rt.coldStartPolicy,
          maxAttempts: Math.min(rt.coldStartPolicy.maxAttempts, 2)
        },
        signal: activeSignal,
        now: rt.now,
        timers: rt.timers
      });
      recordHealthy();
      return result.body;
    }, { signal });
  }, [recordHealthy]);

  const postMutation = useCallback(async (path, options = {}) => {
    const rt = runtimeRef.current;
    const result = await executeMutationRequest({
      url: `${rt.baseUrl}/api${path}`,
      options: {
        ...options,
        method: options.method || 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(options.headers || {})
        }
      },
      fetchImpl: rt.fetchImpl,
      timeoutMs: rt.postTimeoutMs,
      signal: unmountAbortRef.current?.signal ?? null,
      timers: rt.timers
    });
    recordHealthy();
    return result.body;
  }, [recordHealthy]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onHashChange = () => {
      const wantsMod = readModerationHash();
      const wantsLegal = readLegalHash();
      const onProfileForm = selectedNavRef.current === 'profile' || selectedNavRef.current === 'privacy';
      if ((wantsMod || wantsLegal) && profileDirtyRef.current && onProfileForm && !legalSection) {
        if (wantsMod) clearModerationHash();
        if (wantsLegal) clearLegalHash();
        setPendingNavTarget(wantsMod ? { kind: 'moderation' } : { kind: 'legal', legalKey: wantsLegal });
        return;
      }
      setModerationRoute(wantsMod);
      setLegalSection(wantsMod ? null : wantsLegal);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [legalSection]);

  useEffect(() => {
    const mountAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
    unmountAbortRef.current = mountAbort;
    const mountEpoch = authEpochRef.current;
    let active = true;

    fetchAuthSessionMe({
      signal: mountAbort?.signal ?? null,
      epoch: mountEpoch,
      onRetry: () => { if (active && mountEpoch === authEpochRef.current) setWaking(true); }
    })
      .then(data => {
        if (active && mountEpoch === authEpochRef.current) {
          setUser(data.user);
        }
      })
      .catch(e => {
        if (!active || e?.aborted || mountEpoch !== authEpochRef.current) return;
        if (e?.status !== 401) setError(e.message);
      })
      .finally(() => {
        if (active && mountEpoch === authEpochRef.current) {
          setWaking(false);
          setChecking(false);
        }
      });

    return () => {
      active = false;
      try { mountAbort?.abort(); } catch { /* noop */ }
    };
  }, [baseUrl, fetchAuthSessionMe]);

  const performLogoutRequest = useCallback(() => {
    authEpochRef.current += 1;
    return postMutation('/auth/logout', { method: 'POST' });
  }, [postMutation]);

  const handleAuthInvalidated = useCallback(async detail => {
    if (detail?.code === 'ORIGIN_NOT_ALLOWED') {
      setError(detail?.message || 'Connection unavailable from this browser origin.');
      return;
    }
    if (revalidatingRef.current) return;
    revalidatingRef.current = true;
    const expectedUserId = userRef.current?.id ?? null;
    const activeSignal = unmountAbortRef.current?.signal ?? null;
    const revalEpoch = authEpochRef.current;

    setChecking(true);
    setError('');
    try {
      const data = await fetchAuthSessionMe({
        signal: activeSignal,
        epoch: revalEpoch,
        onRetry: () => { if (!activeSignal?.aborted && revalEpoch === authEpochRef.current) setWaking(true); }
      });
      if (activeSignal?.aborted || revalEpoch !== authEpochRef.current) return;
      const serverUser = data?.user ?? null;
      if (!serverUser || typeof serverUser.id !== 'string') {
        authEpochRef.current += 1;
        setUser(null);
        setSelectedNav(null);
        setModerationRoute(false);
        setLegalSection(null);
        clearModerationHash();
        clearLegalHash();
        setProfileDirty(false);
        setPendingNavTarget(null);
        setAuthMode('register');
        setDisplayName('');
        setEmail('');
        setAdultAttested(false);
        setStep('email');
        setCode('');
        setResendAvailableAt(0);
        setSessionConflict(false);
        setError(detail?.message || 'Sign in again.');
        setAuthOpen(true);
        return;
      }
      if (detail?.reason === 'identity_mismatch') {
        if (serverUser.id !== expectedUserId) {
          setSelectedNav(null);
          setModerationRoute(false);
          setLegalSection(null);
          clearModerationHash();
          clearLegalHash();
          setUser(serverUser);
          setCode('');
          setResendAvailableAt(0);
          setSessionConflict(false);
          setNotice('Your signed-in session changed in another tab and was reloaded from the server.');
        } else {
          setSessionConflict(true);
          setError('Your active account does not match the real-time connection. Sign out and sign in again.');
        }
        return;
      }
      if (detail?.reason === 'server_disconnect' && serverUser.id === expectedUserId) {
        // Only a successful HTTP check of the same account permits a fresh
        // connection generation. Previous matches/intents have already cleared.
        setSessionConflict(false);
        return;
      }
      setSessionConflict(true);
      setError(detail?.message || 'Real-time session could not be verified. Sign out and sign in again.');
    } catch (e) {
      if (activeSignal?.aborted || e?.aborted || revalEpoch !== authEpochRef.current) return;
      if (e?.status === 401 || e?.status === 403) {
        authEpochRef.current += 1;
        setUser(null);
        setSelectedNav(null);
        setModerationRoute(false);
        setLegalSection(null);
        clearModerationHash();
        clearLegalHash();
        setStep('email');
        setCode('');
        setResendAvailableAt(0);
        setSessionConflict(false);
        setError(detail?.message || 'Sign in again.');
        setAuthOpen(true);
      } else {
        setError(e?.message || 'Could not revalidate your session.');
      }
    } finally {
      if (!activeSignal?.aborted && revalEpoch === authEpochRef.current) {
        setWaking(false);
        setChecking(false);
      }
      revalidatingRef.current = false;
    }
  }, [fetchAuthSessionMe]);

  const matchmaking = useMatchmaking({
    apiUrl: baseUrl,
    user,
    checking,
    autoConnect: !sessionConflict,
    fetchImpl,
    now,
    timers,
    ...(healthTimeoutMs !== undefined ? { healthTimeoutMs } : {}),
    ...(coldStartMaxWaitMs !== undefined ? { coldStartMaxWaitMs } : {}),
    ...(coldStartAttemptTimeoutMs !== undefined ? { coldStartAttemptTimeoutMs } : {}),
    ...(coldStartInitialDelayMs !== undefined ? { coldStartInitialDelayMs } : {}),
    ...(coldStartMaxDelayMs !== undefined ? { coldStartMaxDelayMs } : {}),
    ...(coldStartMaxAttempts !== undefined ? { coldStartMaxAttempts } : {}),
    onAuthInvalidated: handleAuthInvalidated,
    logoutRequest: performLogoutRequest
  });

  const closeAuthModal = useCallback(() => {
    setAuthOpen(false);
    if (typeof heroTriggerRef.current?.focus === 'function') {
      heroTriggerRef.current.focus();
    }
  }, []);

  const openAuthModal = useCallback(() => {
    const currentNow = runtimeRef.current.now();
    if (Number.isFinite(currentNow)) {
      setResendClockNow(currentNow);
    }
    setAuthOpen(true);
    const rt = runtimeRef.current;
    if (!rt.coldStartPolicy.enabled || checking || userRef.current) return;
    const idleLongEnough = lastHealthyAtRef.current === null
      || (Number.isFinite(currentNow) && currentNow - lastHealthyAtRef.current >= 12 * 60 * 1000);
    const warmCooldownElapsed = lastWarmAttemptAtRef.current === null
      || (Number.isFinite(currentNow) && currentNow - lastWarmAttemptAtRef.current >= 60 * 1000);
    if (!idleLongEnough || !warmCooldownElapsed) return;

    if (Number.isFinite(currentNow)) {
      lastWarmAttemptAtRef.current = currentNow;
    }
    warmReadiness({ signal: unmountAbortRef.current?.signal ?? null }).catch(() => {});
  }, [checking, warmReadiness]);

  useEffect(() => {
    if (authOpen && !user && !checking) {
      if (!wasAuthOpenRef.current || prevStepRef.current !== step) {
        if (step === 'verify' && typeof codeInputRef.current?.focus === 'function') {
          codeInputRef.current.focus();
        } else if (step === 'email') {
          if (authMode === 'register' && typeof displayNameInputRef.current?.focus === 'function') {
            displayNameInputRef.current.focus();
          } else if (authMode === 'signin' && typeof collegeEmailInputRef.current?.focus === 'function') {
            collegeEmailInputRef.current.focus();
          }
        }
      }
    }
    wasAuthOpenRef.current = Boolean(authOpen && !user);
    prevStepRef.current = step;
  }, [authMode, authOpen, checking, step, user]);

  useEffect(() => {
    if (!pendingNavTarget) return undefined;
    profileDirtyKeepRef.current?.focus?.();
    return undefined;
  }, [pendingNavTarget]);

  const resendRemainingMs = authOpen && !user && step === 'verify' && resendAvailableAt > resendClockNow
    ? Math.max(0, resendAvailableAt - resendClockNow)
    : 0;
  const resendSecondsLeft = resendRemainingMs > 0 ? Math.ceil(resendRemainingMs / 1000) : 0;

  useEffect(() => {
    if (!authOpen || user || checking || step !== 'verify' || resendRemainingMs <= 0) return undefined;
    const rt = runtimeRef.current;
    const stepDelay = Math.min(1000, Math.max(50, resendRemainingMs));
    const timerId = rt.timers.setTimeout(() => {
      const nextNow = rt.now();
      setResendClockNow(Number.isFinite(nextNow) ? nextNow : Date.now());
    }, stepDelay);
    return () => {
      rt.timers.clearTimeout(timerId);
    };
  }, [authOpen, checking, resendRemainingMs, step, user]);

  async function requestCode(event) {
    event.preventDefault();
    if (submitInFlightRef.current || busy) return;
    submitInFlightRef.current = true;
    setError(''); setNotice(''); setBusy(true);
    try {
      const payload = authMode === 'signin'
        ? { email, mode: 'signin' }
        : { email, displayName, adultAttested, mode: 'register' };
      await postMutation('/auth/request-otp', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const currentNow = runtimeRef.current.now();
      const baseTs = Number.isFinite(currentNow) ? currentNow : Date.now();
      setResendClockNow(baseTs);
      setResendAvailableAt(baseTs + OTP_RESEND_COOLDOWN_MS);
      setStep('verify');
      setNotice(
        authMode === 'signin'
          ? 'If an eligible account exists for this college email, check your inbox for a six-digit sign-in code. In local development, check your API terminal.'
          : 'Check your college inbox for the six-digit code. In local development, check your API terminal.'
      );
    } catch (e) {
      if (!e?.aborted) setError(e.message);
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function resendCode() {
    if (submitInFlightRef.current || busy || resendSecondsLeft > 0) return;
    submitInFlightRef.current = true;
    setError(''); setNotice(''); setBusy(true);
    try {
      const payload = authMode === 'signin'
        ? { email, mode: 'signin' }
        : { email, displayName, adultAttested, mode: 'register' };
      await postMutation('/auth/request-otp', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const currentNow = runtimeRef.current.now();
      const baseTs = Number.isFinite(currentNow) ? currentNow : Date.now();
      setResendClockNow(baseTs);
      setResendAvailableAt(baseTs + OTP_RESEND_COOLDOWN_MS);
      setNotice('A new six-digit code was sent if delivery is active for this campus domain.');
    } catch (e) {
      if (!e?.aborted) setError(e.message);
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function verifyCode(event) {
    event.preventDefault();
    if (submitInFlightRef.current || busy) return;
    submitInFlightRef.current = true;
    setError(''); setNotice(''); setBusy(true);
    try {
      await postMutation('/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ email, code })
      });
      const loginEpoch = ++authEpochRef.current;
      const response = await fetchAuthSessionMe({
        signal: unmountAbortRef.current?.signal ?? null,
        epoch: loginEpoch
      });
      if (loginEpoch !== authEpochRef.current) return;
      setSessionConflict(false);
      setSelectedNav(null);
      setLegalSection(null);
      clearLegalHash();
      setUser(response.user);
      setDisplayName('');
      setEmail('');
      setAdultAttested(false);
      setCode('');
      setResendAvailableAt(0);
      setAuthOpen(false);
    } catch (e) {
      if (!e?.aborted) setError(e.message);
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function executeSignOut() {
    if (submitInFlightRef.current || busy || matchmaking.state?.loggingOut) return;
    submitInFlightRef.current = true;
    setError('');
    setBusy(true);
    try {
      const result = await matchmaking.logout(performLogoutRequest);
      if (result?.ok) {
        setWaking(false);
        setChecking(false);
        revalidatingRef.current = false;
        setUser(null);
        setSelectedNav(null);
        setModerationRoute(false);
        setLegalSection(null);
        clearModerationHash();
        clearLegalHash();
        setProfileDirty(false);
        setPendingNavTarget(null);
        setSessionConflict(false);
        setAuthMode('register');
        setDisplayName('');
        setEmail('');
        setAdultAttested(false);
        setStep('email');
        setCode('');
        setResendAvailableAt(0);
        setNotice('You have signed out.');
        setAuthOpen(true);
      } else {
        setError(result?.error || 'Could not sign out. Please try again.');
      }
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
    }
  }

  function signOut() {
    if (submitInFlightRef.current || busy || matchmaking.state?.loggingOut) return;
    if (profileDirtyRef.current) {
      setPendingNavTarget({ kind: 'signout' });
      return;
    }
    executeSignOut();
  }

  const isDisabledMode = matchmaking.health?.status === 'disabled';
  const effectiveNav = moderationRoute
    ? 'moderation'
    : legalSection
      ? 'legal'
      : (selectedNav ?? (isDisabledMode ? 'discover' : 'chats'));

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const baseTitle = 'chatZy | Your campus, connected';
    if (!user) {
      if (legalSection) {
        const legalLabel = LEGAL_SECTIONS.find(item => item.key === legalSection)?.label;
        document.title = legalLabel ? `${legalLabel} · chatZy` : baseTitle;
      } else {
        document.title = baseTitle;
      }
      return () => {
        document.title = baseTitle;
      };
    }
    const pageLabels = {
      discover: 'Discover',
      profile: 'My Profile',
      chats: 'Chats',
      privacy: 'Settings / Privacy',
      moderation: 'Moderation',
      legal: LEGAL_SECTIONS.find(item => item.key === legalSection)?.label || 'Trust & Policy'
    };
    const sectionTitle = pageLabels[effectiveNav];
    document.title = sectionTitle ? `${sectionTitle} · chatZy` : baseTitle;
    return () => {
      document.title = baseTitle;
    };
  }, [effectiveNav, legalSection, user]);

  const connectionLabel = isDisabledMode
    ? 'paused on server'
    : matchmaking.connected
      ? 'connected'
      : matchmaking.health?.status === 'unreachable'
        ? 'unavailable'
        : matchmaking.viewMode === 'unavailable'
          ? 'blocked'
          : matchmaking.state?.transport === 'disconnected' && matchmaking.state?.notice?.code === 'SERVICE_UNAVAILABLE'
            ? 'unavailable'
            : 'connecting…';

  const chatsNavBadge = isDisabledMode
    ? { label: 'Paused', tone: 'is-paused' }
    : matchmaking.call?.status === 'INCOMING'
      ? { label: 'Incoming', tone: 'is-live' }
      : matchmaking.viewMode === 'matched'
        ? { label: 'Live', tone: 'is-live' }
        : (matchmaking.viewMode === 'queued' || matchmaking.viewMode === 'matching')
          ? { label: 'Searching', tone: 'is-live' }
          : null;

  const openLegalPage = useCallback((sectionKey, { closeAuth = false } = {}) => {
    const targetKey = sectionKey || 'privacy-policy';
    if (closeAuth) {
      setAuthOpen(false);
    }
    if (userRef.current && (selectedNavRef.current === 'profile' || selectedNavRef.current === 'privacy') && profileDirtyRef.current && !legalSection) {
      setPendingNavTarget({ kind: 'legal', legalKey: targetKey });
      return;
    }
    setModerationRoute(false);
    clearModerationHash();
    setLegalSection(targetKey);
    try {
      const nextHash = legalHashFor(targetKey);
      if (typeof window !== 'undefined' && window.location && nextHash && window.location.hash !== nextHash) {
        window.location.hash = nextHash;
      }
    } catch {
      /* noop */
    }
  }, [legalSection]);

  const closeLegalPage = useCallback(() => {
    setLegalSection(null);
    clearLegalHash();
  }, []);

  useEffect(() => {
    if (wasLegalRef.current && !legalSection && !authOpen) {
      if (user) {
        document.getElementById('workspace-main')?.focus?.();
      } else if (typeof heroTriggerRef.current?.focus === 'function') {
        heroTriggerRef.current.focus();
      }
    }
    wasLegalRef.current = Boolean(legalSection);
  }, [authOpen, legalSection, user]);

  const authCard = (
    <Card as="section" className="login-card" padding="none" aria-label="Authentication">
      {checking ? (
        <LoadingState
          className="loading"
          message="Checking your session…"
          detail={waking ? 'Connecting to campus server (may take up to a minute on cold start).' : null}
        />
      ) : (
        <>
          <div className="card-symbol" aria-hidden="true">
            <ChatZyLogoMark size={44} surface="dark" decorative />
          </div>
          <div className="step-label">
            {step === 'email'
              ? (authMode === 'signin' ? 'RETURNING STUDENT' : 'CAMPUS SIGN IN')
              : 'ONE MORE STEP'}
          </div>
          <h2>
            {step === 'email'
              ? (authMode === 'signin' ? 'Welcome back.' : 'Get verified.')
              : 'Check your inbox.'}
          </h2>
          <p className="card-subtitle">
            {step === 'email'
              ? (authMode === 'signin'
                ? 'Enter your college email to get a one-time sign-in code. Your existing display name and privacy settings stay unchanged.'
                : 'Use your institution-issued email address to register and sign in to chatZy.')
              : `Enter the six-digit code sent to ${email}.`}
          </p>
          {step === 'email' ? (
            <>
              <TabGroup
                mode="tablist"
                ariaLabel="Sign in or registration mode"
                className="auth-mode-tabs"
                buttonClassName="ui-tab auth-mode-tab"
                value={authMode}
                onChange={nextMode => {
                  setAuthMode(nextMode);
                  setError('');
                  setNotice('');
                }}
                items={[
                  { key: 'register', label: 'New student' },
                  { key: 'signin', label: 'Returning student' }
                ]}
              />
              <form onSubmit={requestCode}>
                {authMode === 'register' && (
                  <Field id="displayName" label="Display name">
                    <TextInput
                      ref={displayNameInputRef}
                      id="displayName"
                      value={displayName}
                      onChange={e => setDisplayName(e.target.value)}
                      placeholder="Your preferred campus name"
                      minLength={2}
                      maxLength={60}
                      required
                    />
                  </Field>
                )}
                <Field
                  id="collegeEmail"
                  label="College email"
                  hintId="collegeEmailHint"
                  hint={(
                    <>
                      Supported institutional domains (such as <code>.edu</code> or <code>.ac.in</code>) depend on this server&apos;s campus allowlist.
                    </>
                  )}
                >
                  <TextInput
                    ref={collegeEmailInputRef}
                    id="collegeEmail"
                    type="email"
                    autoComplete="email"
                    describedBy="collegeEmailHint"
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="you@yourcollege.edu"
                    required
                  />
                </Field>
                {authMode === 'register' && (
                  <label className="checkline">
                    <input type="checkbox" checked={adultAttested} onChange={e => setAdultAttested(e.target.checked)} required />
                    <span>I confirm I am at least 18 years old and agree to use chatZy respectfully across participating campuses.</span>
                  </label>
                )}
                <Button type="submit" variant="primary" size="lg" block className="primary-button" disabled={busy}>
                  {busy
                    ? 'Sending…'
                    : (authMode === 'signin' ? 'Send sign-in code' : 'Send verification code')}{' '}
                  <span aria-hidden="true">→</span>
                </Button>
              </form>
            </>
          ) : (
            <form onSubmit={verifyCode}>
              <Field id="verificationCode" label="Six-digit verification code">
                <OtpInput
                  ref={codeInputRef}
                  id="verificationCode"
                  value={code}
                  onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
                  placeholder="000000"
                  required
                />
              </Field>
              <Button type="submit" variant="primary" size="lg" block className="primary-button" disabled={busy || code.length !== 6}>
                {busy ? 'Verifying…' : 'Verify & continue'} <span aria-hidden="true">→</span>
              </Button>
              <div className="auth-verify-actions">
                <Button
                  type="button"
                  variant="secondary"
                  className="resend-button"
                  disabled={busy || resendSecondsLeft > 0}
                  onClick={resendCode}
                >
                  {resendSecondsLeft > 0 ? `Resend code (${resendSecondsLeft}s)` : 'Resend code'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="back-button"
                  onClick={() => {
                    setStep('email');
                    setResendAvailableAt(0);
                    setError('');
                    setNotice('');
                  }}
                >
                  ← Change email
                </Button>
              </div>
            </form>
          )}
        </>
      )}
      {notice && <Alert as="p" variant="notice" tone="success" className="notice">{notice}</Alert>}
      {error && <Alert as="p" variant="notice" tone="error" className="error">{error}</Alert>}
      <div className="card-bottom">
        <span>Built for verified campuses · Not affiliated with any institution</span>
        <div className="auth-legal-inline" aria-label="Legal and safety policies">
          <a
            href={legalHashFor('privacy-policy')}
            onClick={e => { e.preventDefault(); openLegalPage('privacy-policy', { closeAuth: true }); }}
          >
            Privacy Policy
          </a>
          <span aria-hidden="true">·</span>
          <a
            href={legalHashFor('terms')}
            onClick={e => { e.preventDefault(); openLegalPage('terms', { closeAuth: true }); }}
          >
            Terms
          </a>
          <span aria-hidden="true">·</span>
          <a
            href={legalHashFor('eligibility')}
            onClick={e => { e.preventDefault(); openLegalPage('eligibility', { closeAuth: true }); }}
          >
            18+ &amp; Safety
          </a>
        </div>
      </div>
    </Card>
  );

  if (user) {
    const applyNavTarget = target => {
      if (!target) return;
      if (target.kind === 'moderation') {
        clearLegalHash();
        setLegalSection(null);
        if (typeof window !== 'undefined' && window.location && window.location.hash !== '#moderation') {
          window.location.hash = '#moderation';
        }
        setModerationRoute(true);
        return;
      }
      if (target.kind === 'legal') {
        clearModerationHash();
        setModerationRoute(false);
        const key = target.legalKey || 'privacy-policy';
        setLegalSection(key);
        const nextHash = legalHashFor(key);
        if (typeof window !== 'undefined' && window.location && nextHash && window.location.hash !== nextHash) {
          window.location.hash = nextHash;
        }
        return;
      }
      if (moderationRoute) {
        setModerationRoute(false);
        clearModerationHash();
      }
      if (legalSection) {
        setLegalSection(null);
        clearLegalHash();
      }
      setSelectedNav(target.navKey);
    };

    const handleNavChange = nextKey => {
      const leavingProfileEditor = (effectiveNav === 'profile' || effectiveNav === 'privacy') && !legalSection;
      const crossingPanel = nextKey !== 'profile' && nextKey !== 'privacy';
      if (leavingProfileEditor && crossingPanel && profileDirty) {
        setPendingNavTarget({ kind: 'nav', navKey: nextKey });
        return;
      }
      applyNavTarget({ kind: 'nav', navKey: nextKey });
    };

    const handleConfirmDiscardNav = () => {
      const target = pendingNavTarget;
      setPendingNavTarget(null);
      setProfileDiscardSignal(prev => prev + 1);
      setProfileDirty(false);
      if (target?.kind === 'signout') {
        executeSignOut();
        return;
      }
      applyNavTarget(target);
    };

    const mobileStatusTone = isDisabledMode
      ? 'neutral'
      : matchmaking.connected
        ? 'success'
        : matchmaking.viewMode === 'unavailable' || matchmaking.health?.status === 'unreachable'
          ? 'danger'
          : 'info';
    const mobileStatusShort = isDisabledMode
      ? 'Matching paused'
      : matchmaking.connected
        ? 'Matching live'
        : connectionLabel;

    return (
      <div className="matchmaking-shell">
        <a href="#workspace-main" className="skip-to-main">Skip to workspace content</a>
        <header className="matchmaking-topbar">
          <ChatZyWordmark size="md" surface="dark" />
          <Badge tone="neutral" className="early-badge desktop-only-badge">Verified campuses</Badge>
          {isMobileTopbar && (
            <div className="topbar-mobile-session" aria-label="Account session and quick actions">
              <div className="topbar-mobile-identity">
                <span className="topbar-mobile-avatar" aria-hidden="true">
                  {user.displayName?.slice(0, 1).toUpperCase() || '?'}
                </span>
                <span className="topbar-mobile-name" title={user.email}>
                  {user.displayName}
                </span>
                <Badge dot tone={mobileStatusTone} className="topbar-mobile-status">
                  {mobileStatusShort}
                </Badge>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="compact"
                className="topbar-signout-btn"
                onClick={signOut}
                disabled={busy || matchmaking.state?.loggingOut}
              >
                {busy || matchmaking.state?.loggingOut ? 'Signing out…' : 'Sign out'}
              </Button>
            </div>
          )}
        </header>

        <main className="matchmaking-grid">
          <nav className="workspace-nav-shell" aria-label="Workspace sections">
            <TabGroup
              mode="nav"
              ariaLabel="Workspace sections"
              className="workspace-nav"
              buttonClassName="workspace-nav-btn"
              value={effectiveNav}
              onChange={handleNavChange}
              items={NAV_ITEMS.map(item => ({
                ...item,
                currentPage: true,
                pressedRole: false,
                badge: item.key === 'chats' && chatsNavBadge ? (
                  <Badge
                    tone={chatsNavBadge.tone === 'is-live' ? 'success' : 'neutral'}
                    className={`workspace-nav-badge ${chatsNavBadge.tone}`}
                  >
                    {chatsNavBadge.label}
                  </Badge>
                ) : null
              }))}
            />
          </nav>

          <div id="workspace-main" className="workspace-primary" tabIndex={-1}>
            {effectiveNav === 'moderation' ? (
              <AdminModerationPanel
                user={user}
                apiUrl={baseUrl}
                fetchImpl={fetchImpl}
                now={now}
                timers={timers}
                coldStartPolicy={coldStartPolicy}
                postTimeoutMs={postTimeoutMs}
                onClose={() => {
                  setModerationRoute(false);
                  clearModerationHash();
                }}
              />
            ) : effectiveNav === 'legal' ? (
              <LegalSafetyPages
                section={legalSection}
                matchingEnabled={!isDisabledMode}
                isSignedIn
                onSelectSection={nextKey => openLegalPage(nextKey)}
                onBack={closeLegalPage}
              />
            ) : effectiveNav === 'chats' ? (
              <MatchmakingPanel
                matchmaking={matchmaking}
                onOpenAuth={openAuthModal}
                onNavigate={handleNavChange}
              />
            ) : (
              <ProfileDiscoveryPanel
                user={user}
                apiUrl={baseUrl}
                fetchImpl={fetchImpl}
                now={now}
                timers={timers}
                coldStartPolicy={coldStartPolicy}
                postTimeoutMs={postTimeoutMs}
                activeSection={effectiveNav}
                hideSectionTabs
                matchingEnabled={!isDisabledMode}
                discardSignal={profileDiscardSignal}
                onDirtyChange={setProfileDirty}
                onSectionChange={next => handleNavChange(next || 'discover')}
                onUserUpdated={nextUser => {
                  setUser(prev => (prev && prev.id === nextUser.id ? { ...prev, displayName: nextUser.displayName } : prev));
                }}
              />
            )}
          </div>

          <Card as="aside" className="matchmaking-account-card" padding="none" aria-label="Verified account and session controls">
            <div className="step-label">EMAIL VERIFIED</div>
            <h2>You&apos;re connected.</h2>
            <p className="matchmaking-account-meta">
              Signed in with a verified college email across participating college domains.
            </p>
            <div className="account">
              <span className="account-avatar" aria-hidden="true">
                {user.displayName?.slice(0, 1).toUpperCase() || '?'}
              </span>
              <div>
                <strong>{user.displayName}</strong>
                <small>{user.email}</small>
                {user.collegeDomain && (
                  <small className="account-college">@{user.collegeDomain}</small>
                )}
              </div>
            </div>

            <div className="socket-row" role="status">
              <span className={matchmaking.connected ? 'signal on' : 'signal'} />
              <span>Live matching: {connectionLabel}</span>
            </div>

            <Button
              type="button"
              variant="primary"
              size="lg"
              block
              className="primary-button matchmaking-signout-btn"
              onClick={signOut}
              disabled={busy || matchmaking.state?.loggingOut}
            >
              {busy || matchmaking.state?.loggingOut ? 'Signing out…' : 'Sign out'}
            </Button>
            {notice && <Alert as="p" variant="notice" tone="success" className="notice">{notice}</Alert>}
            {error && <Alert as="p" variant="notice" tone="error" className="error">{error}</Alert>}
          </Card>
        </main>

        <footer>
          <p className="footer-caption">
            chatZy · Built for verified college campuses · Not affiliated with any institution
          </p>
          <nav className="footer-legal-nav" aria-label="Legal and safety information">
            {LEGAL_SECTIONS.map(item => (
              <a
                key={item.key}
                href={legalHashFor(item.key)}
                className="footer-legal-link"
                aria-current={legalSection === item.key ? 'page' : undefined}
                onClick={e => {
                  e.preventDefault();
                  openLegalPage(item.key);
                }}
              >
                {item.label}
              </a>
            ))}
          </nav>
        </footer>

        <Modal
          open={Boolean(pendingNavTarget)}
          onClose={() => setPendingNavTarget(null)}
          ariaLabel="Unsaved profile changes"
          closeAriaLabel="Close unsaved changes dialog"
          overlayClassName="profile-detail-overlay"
          dialogClassName="profile-detail-dialog"
          dialogRef={profileDirtyDialogRef}
          showCloseButton={false}
        >
          <div className="step-label">UNSAVED PROFILE EDITS</div>
          <h3 className="matchmaking-title">
            {pendingNavTarget?.kind === 'signout'
              ? 'Sign out with unsaved profile changes?'
              : 'Discard unsaved profile changes?'}
          </h3>
          <p className="card-subtitle">
            {pendingNavTarget?.kind === 'signout'
              ? 'You have edits on your campus profile that have not been saved yet. Keep editing to save them, or sign out and discard them.'
              : 'You have edits on your campus profile that have not been saved yet. Keep editing to save them, or discard them to restore your last saved profile.'}
          </p>
          <div className="matchmaking-actions">
            <Button
              ref={profileDirtyKeepRef}
              type="button"
              variant="primary"
              onClick={() => setPendingNavTarget(null)}
            >
              Keep editing
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={handleConfirmDiscardNav}
            >
              {pendingNavTarget?.kind === 'signout' ? 'Sign out & discard' : 'Discard changes'}
            </Button>
          </div>
        </Modal>
      </div>
    );
  }

  return (
    <div className="landing-page">
      <header className="hero-topbar">
        <ChatZyWordmark size="md" surface="dark" />
        <Badge tone="neutral" className="early-badge">Verified campuses</Badge>
      </header>

      {legalSection ? (
        <main id="legal-main" className="legal-page-main" tabIndex={-1}>
          <LegalSafetyPages
            section={legalSection}
            matchingEnabled={false}
            isSignedIn={false}
            onSelectSection={nextKey => openLegalPage(nextKey)}
            onBack={closeLegalPage}
          />
        </main>
      ) : (
        <main className="hero-stage">
          <div className="hero-copy-col">
            <p className="matchmaking-eyebrow">College Social &amp; Campus Commons</p>
            <h1 className="hero-title">
              Connect across verified <em>college campuses.</em>
            </h1>
            <p className="hero-lead">
              Set up your campus profile, explore classmates across participating institutions, and join 1:1 text, audio, and video conversations when live rooms are active.
            </p>
            <ul className="hero-highlights" aria-label="Platform highlights">
              <li>College-email OTP sign-in</li>
              <li>Opt-in directory privacy</li>
              <li>Ephemeral live chat</li>
            </ul>
            <div className="hero-cta-row">
              <button
                ref={heroTriggerRef}
                className="hero-join"
                type="button"
                onClick={openAuthModal}
              >
                <span>Start chatting</span><span aria-hidden="true">→</span>
              </button>
              <p className="hero-caption">A vibrant, verified space for college students to connect.</p>
            </div>
          </div>

          <div className="hero-visual-col">
            <div className="hero-art-frame">
              <HeroBrandPreview />
            </div>
          </div>
        </main>
      )}

      <footer className="landing-footer">
        <p className="footer-caption">
          chatZy · Built for verified college campuses · Not affiliated with any institution
        </p>
        <nav className="footer-legal-nav" aria-label="Legal and safety information">
          {LEGAL_SECTIONS.map(item => (
            <a
              key={item.key}
              href={legalHashFor(item.key)}
              className="footer-legal-link"
              aria-current={legalSection === item.key ? 'page' : undefined}
              onClick={e => {
                e.preventDefault();
                openLegalPage(item.key);
              }}
            >
              {item.label}
            </a>
          ))}
        </nav>
      </footer>

      <Modal
        open={authOpen}
        onClose={closeAuthModal}
        ariaLabel="Join chatZy"
        closeAriaLabel="Close sign in"
        overlayClassName="auth-overlay"
        dialogClassName="auth-dialog"
        dialogRef={authDialogRef}
      >
        {authCard}
      </Modal>
    </div>
  );
}
