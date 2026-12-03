import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';

function fmtDate(s) {
  if (!s) return null;
  const d = new Date(String(s).length <= 10 ? `${s}T00:00:00` : String(s).replace(' ', 'T') + (String(s).includes('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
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

  const load = () => {
    setError('');
    api.admin
      .teamStatsPartsBoard()
      .then(setData)
      .catch((e) => setError(e.message || 'Could not load the parts board'));
  };
  useEffect(load, []);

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
            </div>
          </div>
          <div className="pb-actions">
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
