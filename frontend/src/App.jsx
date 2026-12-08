import { useCallback, useEffect, useRef, useState } from 'react';
import { useMatchmaking } from './matchmaking/useMatchmaking.js';
import MatchmakingPanel from './matchmaking/MatchmakingPanel.jsx';

const API_URL = import.meta.env?.VITE_API_URL || 'http://localhost:4000';

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(`${API_URL}/api${path}`, {
      ...options,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
    });
  } catch {
    throw new Error('Could not connect to the server. Please try again.');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return body;
}

export default function App() {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [adultAttested, setAdultAttested] = useState(false);
  const [code, setCode] = useState('');
  const [step, setStep] = useState('email');
  const [user, setUser] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [sessionConflict, setSessionConflict] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);

  const userRef = useRef(null);
  userRef.current = user;
  const revalidatingRef = useRef(false);

  useEffect(() => {
    let active = true;
    api('/auth/me')
      .then(data => { if (active) setUser(data.user); })
      .catch(e => { if (active && e.status !== 401) setError(e.message); })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, []);

  const performLogoutRequest = useCallback(() => api('/auth/logout', { method: 'POST' }), []);

  const handleAuthInvalidated = useCallback(async detail => {
    if (detail?.code === 'ORIGIN_NOT_ALLOWED') {
      setError(detail?.message || 'Connection unavailable from this browser origin.');
      return;
    }
    if (revalidatingRef.current) return;
    revalidatingRef.current = true;
    const expectedUserId = userRef.current?.id ?? null;

    setChecking(true);
    setError('');
    try {
      const data = await api('/auth/me');
      const serverUser = data?.user ?? null;
      if (!serverUser || typeof serverUser.id !== 'string') {
        setUser(null);
        setStep('email');
        setCode('');
        setSessionConflict(false);
        setError(detail?.message || 'Sign in again.');
        setAuthOpen(true);
        return;
      }
      if (detail?.reason === 'identity_mismatch') {
        if (serverUser.id !== expectedUserId) {
          setUser(serverUser);
          setCode('');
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
      if (e?.status === 401 || e?.status === 403) {
        setUser(null);
        setStep('email');
        setCode('');
        setSessionConflict(false);
        setError(detail?.message || 'Sign in again.');
        setAuthOpen(true);
      } else {
        setError(e?.message || 'Could not revalidate your session.');
      }
    } finally {
      setChecking(false);
      revalidatingRef.current = false;
    }
  }, []);

  const matchmaking = useMatchmaking({
    apiUrl: API_URL,
    user,
    checking,
    autoConnect: !sessionConflict,
    onAuthInvalidated: handleAuthInvalidated,
    logoutRequest: performLogoutRequest
  });

  async function requestCode(event) {
    event.preventDefault();
    setError(''); setNotice(''); setBusy(true);
    try {
      await api('/auth/request-otp', {
        method: 'POST',
        body: JSON.stringify({ email, displayName, adultAttested })
      });
      setStep('verify');
      setNotice('Check your college inbox for the six-digit code. In local development, check your API terminal.');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function verifyCode(event) {
    event.preventDefault();
    setError(''); setNotice(''); setBusy(true);
    try {
      await api('/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ email, code })
      });
      const response = await api('/auth/me');
      setSessionConflict(false);
      setUser(response.user);
      setCode('');
      setAuthOpen(false);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function signOut() {
    setError('');
    setBusy(true);
    try {
      const result = await matchmaking.logout(performLogoutRequest);
      if (result?.ok) {
        setUser(null);
        setSessionConflict(false);
        setStep('email');
        setCode('');
        setNotice('You have signed out.');
        setAuthOpen(true);
      } else {
        setError(result?.error || 'Could not sign out. Please try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  const connectionLabel = matchmaking.health?.status === 'disabled'
    ? 'phase 0 · disabled'
    : matchmaking.connected
      ? 'connected'
      : matchmaking.health?.status === 'unreachable'
        ? 'unreachable'
        : matchmaking.viewMode === 'unavailable'
          ? 'blocked'
          : matchmaking.state?.transport === 'disconnected' && matchmaking.state?.notice?.code === 'SERVICE_UNAVAILABLE'
            ? 'unreachable'
            : 'connecting';

  const authCard = (
    <section className="login-card" aria-label="Authentication">
          {checking ? <p className="loading">Checking your session…</p> : (
            <>
              <div className="card-symbol">↗</div>
              <div className="step-label">{step === 'email' ? 'JOIN THE CAMPUS' : 'ONE MORE STEP'}</div>
              <h2>{step === 'email' ? 'Get verified.' : 'Check your inbox.'}</h2>
              <p className="card-subtitle">{step === 'email'
                ? 'Use your institute-issued email address to register or sign in.'
                : `Enter the six-digit code sent to ${email}.`}</p>
              {step === 'email' ? (
                <form onSubmit={requestCode}>
                  <label htmlFor="displayName">Display name</label>
                  <input id="displayName" value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Your preferred name" minLength={2} maxLength={60} required />
                  <label htmlFor="collegeEmail">College email</label>
                  <input id="collegeEmail" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@yourcollege.ac.in" required />
                  <label className="checkline">
                    <input type="checkbox" checked={adultAttested} onChange={e => setAdultAttested(e.target.checked)} required />
                    <span>I confirm I am at least 18 and agree to use this prototype responsibly.</span>
                  </label>
                  <button type="submit" className="primary-button" disabled={busy}>{busy ? 'Sending…' : 'Send verification code'} <span>→</span></button>
                </form>
              ) : (
                <form onSubmit={verifyCode}>
                  <label htmlFor="verificationCode">Six-digit verification code</label>
                  <input id="verificationCode" className="otp-input" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} placeholder="000000" required />
                  <button type="submit" className="primary-button" disabled={busy || code.length !== 6}>{busy ? 'Verifying…' : 'Verify & continue'} <span>→</span></button>
                  <button className="back-button" type="button" onClick={() => { setStep('email'); setError(''); setNotice(''); }}>← Change email</button>
                </form>
              )}
            </>
          )}
          {notice && <p role="status" className="notice">{notice}</p>}
          {error && <p role="alert" className="error">{error}</p>}
          <div className="card-bottom">Built for verified campuses · Not affiliated with any institution</div>
        </section>
  );

  if (user) {
    return (
      <div className="matchmaking-shell">
        <header className="matchmaking-topbar">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            <span>
              chat<span className="brand-accent">Zy</span>
            </span>
          </div>
          <span className="early-badge">Verified campuses · Phase 1</span>
        </header>

        <main className="matchmaking-grid">
          <aside className="matchmaking-account-card" aria-label="Verified account">
            <div className="card-symbol" aria-hidden="true">✓</div>
            <div className="step-label">EMAIL VERIFIED</div>
            <h2>You&apos;re connected.</h2>
            <p className="matchmaking-account-meta">
              Signed in with a verified college email and 18+ self-attestation across participating college domains.
            </p>
            <div className="account">
              <span className="account-avatar" aria-hidden="true">
                {user.displayName?.slice(0, 1).toUpperCase() || '?'}
              </span>
              <div>
                <strong>{user.displayName}</strong>
                <small>{user.email}</small>
              </div>
            </div>
            <div className="socket-row">
              <span className={matchmaking.connected ? 'signal on' : 'signal'} />
              Matchmaking connection: {connectionLabel}
            </div>
            <button
              type="button"
              className="primary-button matchmaking-signout-btn"
              onClick={signOut}
              disabled={busy || matchmaking.state?.loggingOut}
            >
              {busy || matchmaking.state?.loggingOut ? 'Signing out…' : 'Sign out'}
            </button>
            {notice && <p role="status" className="notice">{notice}</p>}
            {error && <p role="alert" className="error">{error}</p>}
            <div className="card-bottom">Built for verified campuses · Not affiliated with any institution</div>
          </aside>

          <MatchmakingPanel
            matchmaking={matchmaking}
            onOpenAuth={() => setAuthOpen(true)}
          />
        </main>

        <footer>
          chatZy Phase 1 · College-email verified &amp; 18+ self-attested matchmaking preview
        </footer>
      </div>
    );
  }

  return (
    <div className="landing-page">
      <main className="hero-stage">
        <img
          className="hero-art"
          src="/chatzy-home.png"
          alt="chatZy: Chat, Connect and Make Friends Across Colleges"
        />
        <button className="hero-join" type="button" onClick={() => setAuthOpen(true)}>
          <span>Start chatting</span><span aria-hidden="true">→</span>
        </button>
      </main>
      <p className="hero-caption">A vibrant, verified space for college students to connect.</p>
      {authOpen && (
        <div className="auth-overlay" role="dialog" aria-modal="true" aria-label="Join chatZy">
          <button className="overlay-backdrop" type="button" aria-label="Close sign in" onClick={() => setAuthOpen(false)} />
          <div className="auth-dialog">
            <button className="close-dialog" type="button" aria-label="Close sign in" onClick={() => setAuthOpen(false)}>×</button>
            {authCard}
          </div>
        </div>
      )}
    </div>
  );
}
