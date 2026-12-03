import { useCallback, useEffect, useRef, useState } from 'react';
import { api, setPortalSession } from '../api';
import { WHATSAPP, PHONE_TEL } from './PortalShell';

/** PIN entry shown as boxes; one real (invisible) input underneath so phones show the number pad. */
function PinBoxes({ length, value, onChange, onComplete, error, autoFocus, label }) {
  const ref = useRef(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus, length]);
  return (
    <div className="pin-boxes-wrap" onClick={() => ref.current?.focus()}>
      <div className="pin-boxes" aria-hidden="true">
        {Array.from({ length }).map((_, i) => (
          <div
            key={i}
            className={`pin-box${i < value.length ? ' f' : ''}${i === value.length ? ' cur' : ''}${error ? ' err' : ''}`}
          >
            {i < value.length ? '●' : ''}
          </div>
        ))}
      </div>
      <input
        ref={ref}
        className="pin-input"
        type="password"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={length}
        value={value}
        aria-label={label}
        onChange={(e) => {
          const v = e.target.value.replace(/\D/g, '').slice(0, length);
          onChange(v);
          if (v.length === length) onComplete?.(v);
        }}
      />
    </div>
  );
}

/**
 * Wraps the customer portal: the first visit asks the customer to choose a PIN (4 digits, or 6),
 * later visits ask for it. "Keep me logged in" lasts 90 days on that device.
 */
export default function PortalPinGate({ token, children }) {
  const [status, setStatus] = useState(null); // { name, pin_set, pin_length, logged_in }
  const [loadError, setLoadError] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [step, setStep] = useState(0); // setup: 0 = about you, 1 = choose PIN, 2 = confirm
  const [details, setDetails] = useState({ name: '', phone: '', email: '' });
  const [len, setLen] = useState(4);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const check = useCallback(() => {
    if (!token) return;
    api.customerPortal
      .authStatus(token)
      .then((s) => {
        setStatus(s);
        setLen(s.pin_length || 4);
      })
      .catch((e) => setLoadError(e.message || 'This link could not be opened'));
  }, [token]);

  useEffect(check, [check]);
  useEffect(() => {
    const onRequired = () => {
      setPortalSession(token, '');
      setStatus((s) => (s ? { ...s, logged_in: false } : s));
      check();
    };
    window.addEventListener('cf-portal-auth-required', onRequired);
    return () => window.removeEventListener('cf-portal-auth-required', onRequired);
  }, [token, check]);

  const enter = (out) => {
    setPortalSession(token, out.session);
    setPin('');
    setPin2('');
    setStep(0);
    setError('');
    setStatus((s) => ({ ...s, pin_set: true, logged_in: true }));
  };

  const login = async (value) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      enter(await api.customerPortal.login(token, value, remember));
    } catch (e) {
      setError(e.message || "That PIN isn't right. Please try again.");
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  const save = async (confirmValue) => {
    if (busy) return;
    if (confirmValue !== pin) {
      setError("The two PINs don't match. Please choose your PIN again.");
      setPin('');
      setPin2('');
      setStep(1);
      return;
    }
    setBusy(true);
    setError('');
    try {
      enter(
        await api.customerPortal.setPin(token, pin, remember, {
          name: details.name.trim(),
          phone: details.phone.trim() || undefined,
          email: details.email.trim() || undefined,
        }),
      );
    } catch (e) {
      setError(e.message || 'Could not save your PIN');
      if (/name|phone|email/i.test(e.message || '')) setStep(0);
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    try {
      await api.customerPortal.logout(token);
    } catch {
      /* ignore */
    }
    setPortalSession(token, '');
    setStatus((s) => ({ ...s, logged_in: false }));
  };

  if (loadError) return <div className="page-title">{loadError}</div>;
  if (!status) return <div className="page-title">Loading…</div>;
  if (status.logged_in) {
    return (
      <>
        {children}
        <div className="pin-logout">
          <button type="button" onClick={logout}>
            Log out of the portal
          </button>
        </div>
      </>
    );
  }

  const who = (
    <div className="pin-who">
      <div className="pin-shield" aria-hidden="true">
        🔒
      </div>
      <div>
        <b>{status.name}</b>
        Customer portal · Chequered Flag workshop
      </div>
    </div>
  );
  const keep = (
    <label className="pin-check">
      <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Keep me logged in on this
      device for 90 days
    </label>
  );
  const help = (
    <div className="pin-foot">
      Forgotten your PIN? <a href={PHONE_TEL}>Call</a> or{' '}
      <a href={WHATSAPP} target="_blank" rel="noopener noreferrer">
        WhatsApp us
      </a>{' '}
      and we'll reset it, then you can choose a new one.
    </div>
  );

  if (!status.pin_set) {
    return (
      <div className="card pin-card">
        <div className="cf-eyebrow-sm">Welcome</div>
        <h1 className="pin-title">Set up your portal PIN</h1>
        <p className="pin-lead">
          Choose a PIN to keep your jobs, quotes, invoices and payments private. You'll use it each time you open this link.
        </p>
        {who}
        {step === 0 ? (
          <form
            className="pin-about"
            onSubmit={(e) => {
              e.preventDefault();
              if (details.name.trim().length < 2) return setError('Please enter your name.');
              setError('');
              setStep(1);
            }}
          >
            <div className="pin-label">About you</div>
            <label className="pin-field">
              <span>Your name *</span>
              <input
                type="text"
                autoComplete="name"
                value={details.name}
                onChange={(e) => setDetails((d) => ({ ...d, name: e.target.value }))}
                placeholder="e.g. Jane Wanjiru"
                maxLength={80}
                autoFocus
              />
            </label>
            <label className="pin-field">
              <span>Phone number (optional)</span>
              <input
                type="tel"
                autoComplete="tel"
                inputMode="tel"
                value={details.phone}
                onChange={(e) => setDetails((d) => ({ ...d, phone: e.target.value }))}
                placeholder="e.g. 0712 345 678"
                maxLength={20}
              />
            </label>
            <label className="pin-field">
              <span>Email (optional)</span>
              <input
                type="email"
                autoComplete="email"
                value={details.email}
                onChange={(e) => setDetails((d) => ({ ...d, email: e.target.value }))}
                placeholder="e.g. jane@example.com"
                maxLength={120}
              />
            </label>
            {error && <div className="pin-err">{error}</div>}
            <button type="submit" className="pin-btn" style={{ marginTop: '1rem' }} disabled={details.name.trim().length < 2}>
              Next: choose your PIN
            </button>
          </form>
        ) : step === 1 ? (
          <>
            <div className="pin-label">Choose a {len}-digit PIN</div>
            <PinBoxes
              key={`set-${len}`}
              length={len}
              value={pin}
              onChange={(v) => {
                setPin(v);
                setError('');
              }}
              onComplete={() => setTimeout(() => setStep(2), 150)}
              autoFocus
              label={`Choose a ${len}-digit PIN`}
            />
            <button
              type="button"
              className="pin-switch"
              onClick={() => {
                setLen(len === 4 ? 6 : 4);
                setPin('');
              }}
            >
              {len === 4 ? 'Use a 6-digit PIN instead' : 'Use a 4-digit PIN instead'}
            </button>
          </>
        ) : (
          <>
            <div className="pin-label">Enter the same PIN again</div>
            <PinBoxes
              key="confirm"
              length={len}
              value={pin2}
              onChange={(v) => {
                setPin2(v);
                setError('');
              }}
              autoFocus
              error={!!error}
              label="Enter the same PIN again"
            />
            <button
              type="button"
              className="pin-switch"
              onClick={() => {
                setStep(1);
                setPin('');
                setPin2('');
              }}
            >
              ← Start again
            </button>
          </>
        )}
        {step > 0 && (
          <>
            {error && <div className="pin-err">{error}</div>}
            {keep}
            <button
              type="button"
              className="pin-btn"
              disabled={busy || (step === 1 ? pin.length !== len : pin2.length !== len)}
              onClick={() => (step === 1 ? setStep(2) : save(pin2))}
            >
              {busy ? 'Saving…' : step === 1 ? 'Next' : 'Save PIN and continue'}
            </button>
            <button type="button" className="pin-switch" style={{ margin: '0.75rem auto 0' }} onClick={() => setStep(0)}>
              ← Back to your details
            </button>
          </>
        )}
        {help}
      </div>
    );
  }

  return (
    <div className="card pin-card">
      <div className="cf-eyebrow-sm">Welcome back</div>
      <h1 className="pin-title">Enter your PIN</h1>
      <p className="pin-lead">For your security, enter your portal PIN to see your vehicle's progress and documents.</p>
      {who}
      <div className="pin-label">Your {len}-digit PIN</div>
      <PinBoxes
        key={`login-${len}`}
        length={len}
        value={pin}
        onChange={(v) => {
          setPin(v);
          setError('');
        }}
        onComplete={(v) => login(v)}
        autoFocus
        error={!!error}
        label="Your PIN"
      />
      {error && <div className="pin-err">{error}</div>}
      {keep}
      <button type="button" className="pin-btn" disabled={busy || pin.length !== len} onClick={() => login(pin)}>
        {busy ? 'Checking…' : 'Log in'}
      </button>
      {help}
    </div>
  );
}
