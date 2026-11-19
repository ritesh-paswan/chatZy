import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000';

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
  const [socketStatus, setSocketStatus] = useState('disconnected');

  useEffect(() => {
    let active = true;
    api('/auth/me')
      .then(data => { if (active) setUser(data.user); })
      .catch(e => { if (active && e.status !== 401) setError(e.message); })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!user) return;
    const socket = io(API_URL, { withCredentials: true, autoConnect: true });
    socket.on('connect', () => setSocketStatus('connected'));
    socket.on('disconnect', () => setSocketStatus('disconnected'));
    socket.on('connect_error', () => setSocketStatus('blocked'));
    return () => { socket.disconnect(); setSocketStatus('disconnected'); };
  }, [user]);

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
      setUser(response.user);
      setCode('');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function signOut() {
    setError(''); setBusy(true);
    try {
      await api('/auth/logout', { method: 'POST' });
      setUser(null);
      setStep('email');
      setNotice('You have signed out.');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="chatZy home">
          <span className="brand-mark" aria-hidden="true"><span /><span /><span /></span>
          <span>chat<span className="brand-accent">Zy</span></span>
        </a>
        <span className="early-badge"><span className="status-dot" /> Early access · Phase 0</span>
      </header>

      <main className="main-grid">
        <section className="intro">
          <div className="eyebrow">Verified students. Real connections.</div>
          <h1>Meet beyond your <em>usual circle.</em></h1>
          <p className="intro-copy">A more accountable way to meet fellow college students. Your college email opens the door; safety and consent come first.</p>
          <div className="benefits">
            <div className="benefit"><span className="benefit-icon">✓</span><span>Verified college email required</span></div>
            <div className="benefit"><span className="benefit-icon">✓</span><span>Private authentication and protected sessions</span></div>
            <div className="benefit"><span className="benefit-icon">✓</span><span>Text, audio and video planned for later phases</span></div>
          </div>
          <div className="project-note"><strong>This is an authentication prototype.</strong> Random matching, live calls and reporting are not implemented yet. Do not use it for public stranger chat.</div>
        </section>

        <section className="login-card" aria-label="Authentication">
          {checking ? <p className="loading">Checking your session…</p> : user ? (
            <>
              <div className="card-symbol">✓</div>
              <div className="step-label">EMAIL VERIFIED</div>
              <h2>You're connected.</h2>
              <p className="card-subtitle">Your authenticated chatZy account is ready for the next development phase.</p>
              <div className="account">
                <span className="account-avatar">{user.displayName?.slice(0, 1).toUpperCase()}</span>
                <div><strong>{user.displayName}</strong><small>{user.email}</small></div>
              </div>
              <div className="socket-row"><span className={socketStatus === 'connected' ? 'signal on' : 'signal'} />Real-time authentication: {socketStatus}</div>
              <button type="button" className="primary-button" onClick={signOut} disabled={busy}>Sign out</button>
            </>
          ) : (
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
      </main>
      <footer>chatZy · Phase 0 · Safety-first by design</footer>
    </div>
  );
}
