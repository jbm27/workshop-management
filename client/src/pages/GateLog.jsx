import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAdmin } from '../auth/AdminContext';
import { FUEL_LEVEL_OPTIONS } from '../utils/jobMileageFuel';

/**
 * Gate log (Homer, 21 Dec 2026), like the gate log on the hire site. Made for the askari's phone: the cars in
 * progress in the workshop, a search box to find one fast (plate, car, customer or job number), then the mileage
 * and fuel when it comes back from a test drive. It saves a test drive on the job card, the same as "Add test
 * drive" on the job page. No prices, phone numbers or job details.
 */

/** "KCD 985R", "kcd985r" and "985" all find KCD 985R. */
function squash(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function km(n) {
  return n == null ? '—' : `${Number(n).toLocaleString('en-US')} km`;
}

function ago(sqlTime) {
  if (!sqlTime) return '';
  const t = Date.parse(String(sqlTime).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return '';
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

function LogForm({ car, onSaved, onCancel }) {
  const [reading, setReading] = useState('');
  const [fuel, setFuel] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const inputRef = useRef(null);
  const clean = reading.replace(/[,\s]/g, '');
  const number = Number(clean);
  const looksLow = clean !== '' && Number.isFinite(number) && car.last_odometer != null && number < car.last_odometer;
  const bigJump = clean !== '' && Number.isFinite(number) && car.last_odometer != null && number - car.last_odometer > 300;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  async function save() {
    setError('');
    if (!/^\d+$/.test(clean)) return setError('Enter the mileage on the dashboard, numbers only.');
    if (looksLow) return setError(`That is lower than the last reading (${km(car.last_odometer)}). Please check the dashboard.`);
    if (!fuel) return setError('Tap the fuel level.');
    setSaving(true);
    try {
      await api.jobs.gateLog(car.id, { odometer: number, fuel, notes: note });
      onSaved(`${car.registration} logged back at ${km(number)} · ${fuel}.`);
    } catch (err) {
      setError(String(err?.message || 'It could not be saved. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="gate-form">
      <label className="gate-label" htmlFor={`km-${car.id}`}>
        Mileage now (km on the dashboard)
      </label>
      <input
        id={`km-${car.id}`}
        ref={inputRef}
        className="gate-km"
        inputMode="numeric"
        autoComplete="off"
        value={reading}
        onChange={(e) => setReading(e.target.value)}
        placeholder={car.last_odometer != null ? `Last: ${car.last_odometer.toLocaleString('en-US')}` : 'e.g. 152400'}
      />
      {looksLow && <p className="gate-warn">Lower than the last reading ({km(car.last_odometer)}). Please check.</p>}
      {!looksLow && bigJump && (
        <p className="gate-warn">That is {(number - car.last_odometer).toLocaleString('en-US')} km since the last reading. Please check.</p>
      )}
      <span className="gate-label">Fuel now</span>
      <div className="gate-fuel" role="group" aria-label="Fuel level">
        {FUEL_LEVEL_OPTIONS.map((level) => (
          <button
            key={level}
            type="button"
            aria-pressed={fuel === level}
            className={fuel === level ? 'is-on' : ''}
            onClick={() => setFuel(level)}
          >
            {level}
          </button>
        ))}
      </div>
      <label className="gate-label" htmlFor={`note-${car.id}`}>
        Note (optional)
      </label>
      <input
        id={`note-${car.id}`}
        className="gate-note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Who drove it, warning light, noise…"
      />
      {error && (
        <p role="alert" className="gate-error">
          {error}
        </p>
      )}
      <div className="gate-actions">
        <button type="button" className="gate-btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="gate-btn gate-btn--dark" disabled={saving} onClick={save}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  );
}

export default function GateLog() {
  const { admin } = useAdmin();
  const [cars, setCars] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(null);

  async function load() {
    try {
      const rows = await api.jobs.gateList();
      setCars(Array.isArray(rows) ? rows : []);
      setError('');
    } catch (err) {
      setError(String(err?.message || 'The list could not be loaded.'));
    }
  }

  useEffect(() => {
    load();
    const timer = window.setInterval(load, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const shown = useMemo(() => {
    const list = cars || [];
    const needle = squash(q);
    if (!needle) return list;
    return list.filter((c) =>
      [c.registration, c.vehicle, c.customer, c.job_number].some((field) => squash(field).includes(needle)),
    );
  }, [cars, q]);

  const today = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date());

  return (
    <div className="gate">
      <h1 className="gate-title">Gate log</h1>
      <p className="gate-sub">
        {today} · {admin?.display_name || admin?.username}
      </p>
      <p className="gate-help">
        When a car comes back from a <strong>test drive</strong>, find it below and write down the <strong>mileage</strong>{' '}
        and <strong>fuel</strong>.
      </p>

      <div className="gate-search">
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search plate, car or customer…"
          aria-label="Search the cars in the workshop"
          autoComplete="off"
          enterKeyHint="search"
        />
        {q && (
          <button type="button" className="gate-clear" onClick={() => setQ('')} aria-label="Clear search">
            ×
          </button>
        )}
      </div>
      <p className="gate-count">
        {cars == null
          ? ''
          : q
            ? `${shown.length} of ${cars.length} cars in progress`
            : `${cars.length} car${cars.length === 1 ? '' : 's'} in progress`}
      </p>

      {notice && (
        <p role="status" className="gate-notice">
          ✓ {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="gate-error gate-error--box">
          {error}
        </p>
      )}
      {cars == null && !error && <p className="gate-sub">Loading…</p>}
      {cars && shown.length === 0 && (
        <p className="gate-empty">{q ? `No car in progress matches “${q}”.` : 'No cars in progress in the workshop.'}</p>
      )}

      <ul className="gate-list">
        {shown.map((car) => {
          const noMileageIn = car.mileage_in == null;
          return (
            <li key={car.id} className={`gate-car${open === car.id ? ' is-open' : ''}`}>
              <button
                type="button"
                className="gate-car-head"
                disabled={noMileageIn}
                aria-expanded={open === car.id}
                onClick={() => {
                  setNotice('');
                  setOpen(open === car.id ? null : car.id);
                }}
              >
                <span className="gate-car-main">
                  <strong className="gate-plate">{car.registration}</strong>
                  <span className="gate-car-meta">
                    {[car.vehicle, car.customer].filter(Boolean).join(' · ')}
                    {car.job_number ? ` · Job ${car.job_number}` : ''}
                  </span>
                  <span className="gate-car-last">
                    {noMileageIn
                      ? 'The office must save the mileage in first'
                      : car.test_drive_count > 0
                        ? `Last back: ${km(car.last_odometer)} · ${car.last_fuel || '—'} · ${ago(car.last_logged_at)}`
                        : `Mileage in: ${km(car.mileage_in)}${car.last_fuel ? ` · ${car.last_fuel}` : ''}`}
                  </span>
                </span>
                {!noMileageIn && (
                  <span className={`gate-pill${car.test_drive_count > 0 ? ' gate-pill--done' : ''}`}>
                    {car.test_drive_count > 0
                      ? `${car.test_drive_count} drive${car.test_drive_count === 1 ? '' : 's'}`
                      : 'Log back'}
                  </span>
                )}
              </button>
              {open === car.id && (
                <LogForm
                  car={car}
                  onCancel={() => setOpen(null)}
                  onSaved={async (text) => {
                    setOpen(null);
                    setNotice(text);
                    setQ('');
                    await load();
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
