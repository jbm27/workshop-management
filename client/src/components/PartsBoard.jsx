import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';

function fmtDate(s) {
  if (!s) return null;
  const d = new Date(String(s).length <= 10 ? `${s}T00:00:00` : String(s).replace(' ', 'T') + (String(s).includes('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** Local YYYY-MM-DD. */
function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The previous working day: yesterday, skipping Sunday (so on a Monday it's Saturday). */
function previousWorkingDay() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  if (d.getDay() === 0) d.setDate(d.getDate() - 1);
  return ymd(d);
}

/** "yesterday" / "Sat 28 Nov" for the chosen hours date. */
function dayLabel(dateStr) {
  const y = new Date();
  y.setDate(y.getDate() - 1);
  if (dateStr === ymd(y)) return 'yesterday';
  if (dateStr === ymd(new Date())) return 'today';
  const d = new Date(`${dateStr}T00:00:00`);
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

const fmtH = (n) => `${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })} h`;

/** Hours a mechanic logged on the chosen day: total, then jobs / idle / absent. */
function HoursOnDay({ hours }) {
  if (!hours) return null;
  const label = dayLabel(hours.date);
  if (!hours.total) {
    return <div className="pb-hours pb-hours-none">No hours logged {label}</div>;
  }
  const bits = [];
  if (hours.jobs) bits.push(`${fmtH(hours.jobs)} on ${hours.job_count} job${hours.job_count === 1 ? '' : 's'}`);
  if (hours.idle) bits.push(`${fmtH(hours.idle)} idle`);
  if (hours.absent) bits.push(`${fmtH(hours.absent)} absent`);
  return (
    <div className="pb-hours">
      <strong>{fmtH(hours.total)}</strong> logged {label}
      <div className="pb-muted">{bits.join(' · ')}</div>
    </div>
  );
}

/** "In workshop 3 days (since 30 Nov)", counted in calendar days from when the job was opened. */
function TimeInWorkshop({ since }) {
  if (!since) return null;
  const start = new Date(String(since).replace(' ', 'T') + (String(since).includes('Z') ? '' : 'Z'));
  if (Number.isNaN(start.getTime())) return null;
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.max(0, Math.round((day(new Date()) - day(start)) / 86400000));
  const label = days === 0 ? 'In workshop since today' : `In workshop ${days} day${days === 1 ? '' : 's'}`;
  const level = days >= 14 ? 'pb-age-long' : days >= 7 ? 'pb-age-mid' : '';
  return (
    <div className={`pb-age ${level}`} title={`Job opened ${start.toLocaleString()}`}>
      🕒 {label}
      {days > 0 && <span className="pb-muted"> (since {fmtDate(since)})</span>}
    </div>
  );
}

function PartStatus({ p }) {
  if (p.doc_type === 'lpo' && p.fitted) return <span className="pb-status pb-fitted">✓ Fitted</span>;
  if (p.received) {
    return p.doc_type === 'lpo' ? (
      <span className="pb-status pb-received" title={p.received_at ? `Received ${fmtDate(p.received_at)}` : undefined}>
        ✓ Received · to fit
      </span>
    ) : (
      <span className="pb-status pb-fitted" title="Issued from stores">✓ Collected</span>
    );
  }
  return <span className="pb-status pb-waiting">Waiting</span>;
}

/**
 * Morning meeting board: each mechanic, the In progress cars they're on, and the parts assigned
 * to them on each car (received / fitted / still waiting). Printable.
 */
export default function PartsBoard({ onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [hideEmpty, setHideEmpty] = useState(false);
  const [hoursDate, setHoursDate] = useState(previousWorkingDay);

  const load = () => {
    setError('');
    api.admin
      .teamStatsPartsBoard(hoursDate)
      .then(setData)
      .catch((e) => setError(e.message || 'Could not load the parts board'));
  };
  useEffect(load, [hoursDate]);

  const mechanics = (data?.mechanics || []).filter((m) => !hideEmpty || m.cars.length > 0);
  const totals = (data?.mechanics || []).reduce(
    (t, m) => ({ cars: t.cars + m.counts.cars, parts: t.parts + m.counts.parts, waiting: t.waiting + m.counts.waiting }),
    { cars: 0, parts: 0, waiting: 0 },
  );
  const today = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  return (
    <div className="modal-overlay pb-overlay" onClick={onClose}>
      <div className="modal pb-modal" onClick={(e) => e.stopPropagation()}>
        <header className="pb-header">
          <div>
            Mechanic Parts Grid
            <div className="pb-sub">
              {today} · In progress cars only
              {data && ` · ${totals.cars} car${totals.cars === 1 ? '' : 's'}, ${totals.parts} part${totals.parts === 1 ? '' : 's'}, ${totals.waiting} waiting`}
              {data?.hours_date && ` · hours from ${new Date(`${data.hours_date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}`}
            </div>
          </div>
          <div className="pb-actions">
            <label className="pb-toggle">
              Hours logged on
              <input
                type="date"
                value={hoursDate}
                max={ymd(new Date())}
                onChange={(e) => e.target.value && setHoursDate(e.target.value)}
                className="pb-date"
              />
            </label>
            <label className="pb-toggle">
              <input type="checkbox" checked={hideEmpty} onChange={(e) => setHideEmpty(e.target.checked)} /> Hide mechanics with
              nothing assigned
            </label>
            <button type="button" className="btn" onClick={load}>
              Refresh
            </button>
            <button type="button" className="btn primary" onClick={() => window.print()} disabled={!data}>
              Print
            </button>
            <button type="button" className="btn" onClick={onClose}>
              Close
            </button>
          </div>
        </header>
        <div className="body">
          {error && <div className="pb-error">{error}</div>}
          {!data && !error && <p className="pb-empty">Loading…</p>}
          {data && mechanics.length === 0 && <p className="pb-empty">No mechanics have cars or parts assigned right now.</p>}
          {data && mechanics.length > 0 && (
            <div className="table-wrap">
              <table className="pb-table">
                <thead>
                  <tr>
                    <th>Mechanic</th>
                    <th>Car</th>
                    <th>Part</th>
                    <th>Status</th>
                  </tr>
                </thead>
                {mechanics.map((m) => {
                  const mechRows = Math.max(1, m.cars.reduce((n, c) => n + Math.max(1, c.parts.length), 0));
                  const mechCell = (
                    <td rowSpan={mechRows} className="pb-mech">
                      <strong>{m.name}</strong>
                      {!m.is_mechanic && <div className="pb-muted">(staff)</div>}
                      <div className="pb-muted">
                        {m.counts.cars} car{m.counts.cars === 1 ? '' : 's'} · {m.counts.parts} part{m.counts.parts === 1 ? '' : 's'}
                      </div>
                      {m.counts.waiting > 0 && <div className="pb-flag">{m.counts.waiting} waiting</div>}
                      <HoursOnDay hours={m.hours} />
                    </td>
                  );
                  if (m.cars.length === 0) {
                    return (
                      <tbody key={m.id} className="pb-group">
                        <tr>
                          {mechCell}
                          <td colSpan={3} className="pb-muted">
                            Nothing assigned
                          </td>
                        </tr>
                      </tbody>
                    );
                  }
                  let first = true;
                  return (
                    <tbody key={m.id} className="pb-group">
                      {m.cars.flatMap((c) => {
                        const waiting = c.parts.filter((p) => !p.received).length;
                        const carCell = (
                          <td rowSpan={Math.max(1, c.parts.length)} className="pb-car">
                            <strong>{c.registration || '—'}</strong> {[c.make, c.model].filter(Boolean).join(' ')}
                            <TimeInWorkshop since={c.created_at} />
                            {c.hours_on_date > 0 && (
                              <div className="pb-car-hours">
                                ⏱ {fmtH(c.hours_on_date)} logged {dayLabel(data.hours_date || hoursDate)}
                              </div>
                            )}
                            <div className="pb-muted">
                              <Link to={`/jobs/${c.id}`}>{c.job_number}</Link>
                              {c.description ? ` · ${c.description}` : ''}
                            </div>
                            <div className="pb-muted">
                              {c.customer_name || ''}
                              {c.due_date ? `${c.customer_name ? ' · ' : ''}due ${fmtDate(c.due_date)}` : ''}
                            </div>
                            {waiting > 0 && <div className="pb-flag">⚠ Waiting on {waiting} part{waiting === 1 ? '' : 's'}</div>}
                          </td>
                        );
                        const rows = (c.parts.length ? c.parts : [null]).map((p, i) => {
                          const tr = (
                            <tr key={`${c.id}-${p ? `${p.doc_type}-${p.line_id}` : 'none'}`}>
                              {first && mechCell}
                              {i === 0 && carCell}
                              {p ? (
                                <>
                                  <td>
                                    {p.description}
                                    {Number(p.quantity) !== 1 ? <span className="pb-muted"> × {Number(p.quantity)}</span> : null}
                                    <div className="pb-muted">
                                      {p.doc_ref}
                                      {p.supplier_name ? ` · ${p.supplier_name}` : ''}
                                    </div>
                                  </td>
                                  <td>
                                    <PartStatus p={p} />
                                  </td>
                                </>
                              ) : (
                                <td colSpan={2} className="pb-muted">
                                  On the job · no parts assigned to them
                                </td>
                              )}
                            </tr>
                          );
                          first = false;
                          return tr;
                        });
                        return rows;
                      })}
                    </tbody>
                  );
                })}
              </table>
            </div>
          )}
          <p className="pb-note">
            A car shows under a mechanic when they're assigned to the job (Job details → Assigned mechanics) or have parts assigned to
            them on an approved LPO / IPR. Released and completed jobs drop off.
          </p>
        </div>
      </div>
    </div>
  );
}
