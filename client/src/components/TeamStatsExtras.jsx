import { useEffect, useState } from 'react';
import { api } from '../api';
import { FEATURES } from '../utils/features';

const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Monday of the week containing d. */
function mondayOf(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (x.getDay() + 6) % 7; // Mon = 0
  x.setDate(x.getDate() - day);
  return x;
}

/** Weekly report: pick a week (Mon–Sun) and everyone or one person, then download the PDF. */
export function WeeklyReportModal({ members, onClose }) {
  const lastMonday = mondayOf(new Date());
  lastMonday.setDate(lastMonday.getDate() - 7);
  const [monday, setMonday] = useState(ymd(lastMonday));
  const [who, setWho] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const start = mondayOf(new Date(`${monday}T00:00:00`));
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const label = `${start.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} – ${end.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}`;
  const shift = (weeks) => {
    const d = new Date(start);
    d.setDate(d.getDate() + weeks * 7);
    setMonday(ymd(d));
  };

  const download = async () => {
    setBusy(true);
    setError('');
    try {
      const blob = await api.admin.weeklyReportPdf({ from: ymd(start), to: ymd(end), admin_user_id: who || undefined });
      const url = URL.createObjectURL(blob);
      if (!window.open(url, '_blank', 'noopener,noreferrer')) {
        const a = document.createElement('a');
        a.href = url;
        a.download = `Weekly-report-${ymd(start)}.pdf`;
        a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      setError(e.message || 'Could not create the report');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={() => !busy && onClose()} style={{ zIndex: 1100 }}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 'min(520px, 95vw)' }}>
        <header>Weekly report</header>
        <div className="body">
          <div className="form-group">
            <label>Week</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn" onClick={() => shift(-1)} aria-label="Previous week">
                ←
              </button>
              <strong style={{ minWidth: '15rem', textAlign: 'center' }}>{label}</strong>
              <button type="button" className="btn" onClick={() => shift(1)} aria-label="Next week">
                →
              </button>
              <input type="date" value={monday} onChange={(e) => e.target.value && setMonday(e.target.value)} aria-label="Any day in the week" />
            </div>
          </div>
          <div className="form-group">
            <label>Who</label>
            <select value={who} onChange={(e) => setWho(e.target.value)}>
              <option value="">All mechanics (one page each)</option>
              {(members || []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.display_name || m.username}
                  {m.is_mechanic ? '' : ' (staff)'}
                </option>
              ))}
            </select>
          </div>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: 0 }}>
            Each page shows hours, parts fitted, amount made{FEATURES.tips ? ', tips' : ''}, errors, positives (including good
            customer ratings{FEATURES.tips ? ' and tips' : ''}) and the vehicles they worked on.
          </p>
          {error && <p style={{ color: 'var(--danger)', marginBottom: 0 }}>{error}</p>}
        </div>
        <footer>
          <button type="button" className="btn primary" onClick={download} disabled={busy}>
            {busy ? 'Preparing…' : 'Download PDF'}
          </button>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Log a positive (good work, praise) for a team member; shows their recent positives with remove. */
export function LogPositiveModal({ members, initialMemberId, onClose, onSaved }) {
  const [form, setForm] = useState({
    admin_user_id: initialMemberId ? String(initialMemberId) : '',
    occurred_on: ymd(new Date()),
    job_number: '',
    description: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [recent, setRecent] = useState([]);

  const loadRecent = (id) => {
    if (!id) return setRecent([]);
    api.admin.teamPositives(id).then(setRecent).catch(() => setRecent([]));
  };
  useEffect(() => loadRecent(form.admin_user_id), [form.admin_user_id]);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.admin.logTeamPositive({
        admin_user_id: Number(form.admin_user_id),
        occurred_on: form.occurred_on,
        job_number: form.job_number.trim() || undefined,
        description: form.description,
      });
      setForm((f) => ({ ...f, description: '', job_number: '' }));
      loadRecent(form.admin_user_id);
      onSaved?.();
    } catch (err) {
      setError(err.message || 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (row) => {
    if (!window.confirm('Remove this positive?')) return;
    try {
      await api.admin.deleteTeamPositive(row.id);
      loadRecent(form.admin_user_id);
    } catch (err) {
      alert(err.message);
    }
  };

  return (
    <div className="modal-overlay" onClick={() => !busy && onClose()} style={{ zIndex: 1100 }}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 'min(560px, 95vw)' }}>
        <header>Log a positive</header>
        <form className="body" onSubmit={submit}>
          {error && (
            <div className="card" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', marginBottom: '0.75rem' }}>{error}</div>
          )}
          <div className="form-group">
            <label>Team member</label>
            <select value={form.admin_user_id} onChange={(e) => setForm((f) => ({ ...f, admin_user_id: e.target.value }))} required>
              <option value="">Choose…</option>
              {(members || []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.display_name || u.username}
                  {u.is_mechanic ? ' (mechanic)' : ''}
                </option>
              ))}
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <div className="form-group">
              <label>Date</label>
              <input type="date" value={form.occurred_on} onChange={(e) => setForm((f) => ({ ...f, occurred_on: e.target.value }))} required />
            </div>
            <div className="form-group">
              <label>Job number (optional)</label>
              <input value={form.job_number} onChange={(e) => setForm((f) => ({ ...f, job_number: e.target.value }))} placeholder="e.g. J47094" />
            </div>
          </div>
          <div className="form-group">
            <label>What they did well</label>
            <textarea
              rows={3}
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              placeholder="e.g. Found the real cause of the noise first time; customer called to say thank you"
              maxLength={1000}
              required
            />
          </div>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save positive'}
          </button>
          {recent.length > 0 && (
            <div style={{ marginTop: '1rem' }}>
              <div style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.35rem' }}>Recent positives</div>
              <ul className="ts-pos-list">
                {recent.slice(0, 8).map((r) => (
                  <li key={r.id}>
                    <span className="ts-pos-date">{new Date(`${r.occurred_on}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</span>
                    <span>
                      {r.description}
                      {r.job_number ? <span style={{ color: 'var(--text-muted)' }}> · {r.job_number}</span> : null}
                    </span>
                    <button type="button" className="ts-pos-del" onClick={() => remove(r)} aria-label="Remove">
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </form>
        <footer>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
