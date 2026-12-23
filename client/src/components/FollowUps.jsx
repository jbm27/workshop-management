import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';

/** Kenyan number for wa.me: digits only, 07xx / 01xx -> 2547xx / 2541xx. Empty if unusable. */
function whatsappNumber(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('0')) d = `254${d.slice(1)}`;
  else if (d.length === 9 && /^[17]/.test(d)) d = `254${d}`;
  return d.length >= 11 ? d : '';
}

function daysAgo(iso) {
  if (!iso) return '';
  const d = new Date(`${String(iso).replace(' ', 'T')}Z`);
  const days = Math.floor((Date.now() - d.getTime()) / 864e5);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return `${days} days ago`;
}

/** Homer's wording (21 Dec 2026). The customer's first name, or "there" if no name is on record. */
function followUpMessage(job) {
  const first = String(job.customer_name || '').trim().split(/\s+/)[0] || 'there';
  return (
    `Hi ${first}, this is Homer from Chequered Flag. Just checking in after your car was with us. ` +
    'Is everything running well? Let us know if everything is all good.'
  );
}

/**
 * Dashboard: customers whose cars have been completed / released and haven't been followed up yet.
 * Name, number plate, the issues on the job card and the phone number, with call / WhatsApp and a
 * "Followed up" button that takes the job off the list.
 */
export default function FollowUps() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(null);

  const load = () =>
    api.jobs
      .followUps()
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((e) => setError(e.message || 'Could not load follow-ups'));
  useEffect(() => {
    load();
  }, []);

  const markDone = async (job) => {
    const note = window.prompt(
      `Followed up with ${job.customer_name || 'the customer'} (${job.registration})?\n\nAdd a short note if you like (e.g. "Happy, all good" or "Brakes still noisy, booked back in").`,
      '',
    );
    if (note === null) return;
    setBusy(job.id);
    try {
      await api.jobs.markFollowedUp(job.id, { note });
      setData((d) => ({ ...d, jobs: d.jobs.filter((j) => j.id !== job.id) }));
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(null);
    }
  };

  const jobs = data?.jobs || [];
  return (
    <div className="card fu-card">
      <div className="fu-head">
        <h3 style={{ margin: 0 }}>
          Customers to follow up {data && <span className="fu-count">{jobs.length}</span>}
        </h3>
        <span className="fu-sub">Cars completed or released in the last {data?.days || 30} days, not followed up yet</span>
      </div>
      {error && <p style={{ color: "#b91c1c" }}>{error}</p>}
      {!data && !error && <p className="fu-sub">Loading…</p>}
      {data && jobs.length === 0 && <p className="fu-sub">All caught up. Nobody to follow up with right now.</p>}
      {jobs.length > 0 && (
        <div className="table-wrap">
          <table className="fu-table">
            <thead>
              <tr>
                <th>Customer</th>
                <th>Number plate</th>
                <th>Issues</th>
                <th>Phone</th>
                <th>Went home</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {jobs.map((j) => {
                const wa = whatsappNumber(j.phone);
                const issues = [j.description, ...(j.tasks || [])].filter(Boolean);
                return (
                  <tr key={j.id}>
                    <td data-label="Customer">
                      <strong>{j.customer_name || 'No customer'}</strong>
                      {j.company_name && j.company_name !== j.customer_name && <div className="fu-muted">{j.company_name}</div>}
                    </td>
                    <td data-label="Number plate">
                      <span className="fu-plate">{j.registration || '—'}</span>
                      <div className="fu-muted">{[j.make, j.model].filter(Boolean).join(' ')}</div>
                    </td>
                    <td className="fu-issues" data-label="Issues">
                      {issues.length ? (
                        <ul>
                          {issues.slice(0, 4).map((t, i) => (
                            <li key={i}>{t}</li>
                          ))}
                          {issues.length > 4 && <li className="fu-muted">+{issues.length - 4} more</li>}
                        </ul>
                      ) : (
                        <span className="fu-muted">No issues written on the job card</span>
                      )}
                      <Link to={`/jobs/${j.id}`} className="fu-muted">
                        Job {j.job_number}
                      </Link>
                    </td>
                    <td data-label="Phone">
                      {j.phone ? (
                        <>
                          <a href={`tel:${String(j.phone).replace(/\s/g, '')}`} className="fu-phone">
                            {j.phone}
                          </a>
                          {wa && (
                            <div>
                              <a
                                className="fu-wa"
                                href={`https://wa.me/${wa}?text=${encodeURIComponent(followUpMessage(j))}`}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                WhatsApp
                              </a>
                            </div>
                          )}
                        </>
                      ) : (
                        <span className="fu-muted">No phone number</span>
                      )}
                    </td>
                    <td data-label="Went home">
                      {daysAgo(j.went_home_at)}
                      <div className="fu-muted">{j.status === 'completed' ? 'Completed' : 'Released'}</div>
                    </td>
                    <td className="fu-action">
                      <button type="button" className="btn fu-done" disabled={busy === j.id} onClick={() => markDone(j)}>
                        ✓ Followed up
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
