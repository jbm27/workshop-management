import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { formatCustomerLabel } from '../utils/customerLabel';

/** "12 days" in the workshop, counted in calendar days from when the job was opened. */
function daysIn(since) {
  if (!since) return null;
  const start = new Date(String(since).replace(' ', 'T') + (String(since).includes('Z') ? '' : 'Z'));
  if (Number.isNaN(start.getTime())) return null;
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.max(0, Math.round((day(new Date()) - day(start)) / 86400000));
}

function DaysInWorkshop({ since }) {
  const days = daysIn(since);
  if (days == null) return null;
  const level = days >= 14 ? 'pb-age-long' : days >= 7 ? 'pb-age-mid' : '';
  return (
    <div className={`pb-age ${level}`} title={`Job opened ${new Date(String(since).replace(' ', 'T') + 'Z').toLocaleString()}`}>
      {days === 0 ? 'In since today' : `${days} day${days === 1 ? '' : 's'} in`}
    </div>
  );
}

function PartStatus({ p }) {
  if (Number(p.fitted)) return <span className="pb-status pb-fitted">✓ Fitted</span>;
  if (Number(p.received)) return <span className="pb-status pb-received">✓ Received · to fit</span>;
  return <span className="pb-status pb-waiting">Waiting</span>;
}

/**
 * Mechanic Parts Grid for the morning meeting: one row per In progress car (longest in first):
 * vehicle + days in, LPO parts with status, tasks, and the mechanics on it. Printable.
 */
export default function PartsBoard({ onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const load = () => {
    setError('');
    api.admin
      .teamStatsPartsBoard()
      .then(setData)
      .catch((e) => setError(e.message || 'Could not load the grid'));
  };
  useEffect(load, []);

  const vehicles = data?.vehicles || [];
  const waiting = vehicles.reduce((n, v) => n + (v.waiting || 0), 0);
  const today = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  return (
    <div className="modal-overlay pb-overlay" onClick={onClose}>
      <div className="modal pb-modal" onClick={(e) => e.stopPropagation()}>
        <header className="pb-header">
          <div>
            Mechanic Parts Grid
            <div className="pb-sub">
              {today}
              {data && ` · ${vehicles.length} car${vehicles.length === 1 ? '' : 's'} in progress · ${waiting} part${waiting === 1 ? '' : 's'} waiting`}
            </div>
          </div>
          <div className="pb-actions">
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
          {data && vehicles.length === 0 && <p className="pb-empty">No cars are in progress right now.</p>}
          {vehicles.length > 0 && (
            <div className="table-wrap">
              <table className="pb-table pb-grid">
                <thead>
                  <tr>
                    <th>Vehicle</th>
                    <th>Parts (LPO)</th>
                    <th>Tasks</th>
                    <th>Mechanics</th>
                  </tr>
                </thead>
                <tbody>
                  {vehicles.map((v) => (
                    <tr key={v.job_id}>
                      <td className="pb-veh" data-label="Vehicle">
                        <Link to={`/jobs/${v.job_id}`} className="pb-reg" title={`${v.job_number} · ${[v.make, v.model].filter(Boolean).join(' ')}`}>
                          {v.registration || v.job_number}
                        </Link>
                        {(v.customer_name || v.customer_company) && (
                          <span className="pb-owner">{formatCustomerLabel({ name: v.customer_name, company_name: v.customer_company })}</span>
                        )}
                        {(v.make || v.model) && <div className="pb-model">{[v.make, v.model].filter(Boolean).join(' ')}</div>}
                        <DaysInWorkshop since={v.created_at} />
                      </td>
                      <td data-label="Parts (LPO)" className={v.parts.length === 0 ? 'pb-empty-cell' : undefined}>
                        {v.parts.length === 0 ? (
                          <span className="pb-muted">—</span>
                        ) : (
                          <ul className="pb-list">
                            {v.parts.map((p) => (
                              <li key={p.id}>
                                <span>
                                  {p.description}
                                  {Number(p.quantity) !== 1 ? <span className="pb-muted"> × {Number(p.quantity)}</span> : null}
                                </span>
                                <PartStatus p={p} />
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td data-label="Tasks" className={v.tasks.length === 0 ? 'pb-empty-cell' : undefined}>
                        {v.tasks.length === 0 ? (
                          <span className="pb-muted">—</span>
                        ) : (
                          <ul className="pb-list pb-tasks">
                            {v.tasks.map((t) => (
                              <li key={t.id} className={Number(t.completed) ? 'done' : undefined}>
                                <span className="pb-tick" aria-hidden="true">{Number(t.completed) ? '✓' : ''}</span>
                                {t.description}
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td data-label="Mechanics">
                        {v.mechanics.length === 0 ? (
                          <span className="pb-unassigned">Not assigned</span>
                        ) : (
                          <ul className="pb-list pb-tasks">
                            {v.mechanics.map((m, i) => (
                              <li key={`${m.name}-${i}`}>
                                {m.name}
                                {m.external && <span className="pb-ext">External</span>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
