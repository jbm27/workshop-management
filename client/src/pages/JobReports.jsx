import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';

function kes(n) {
  const x = Number(n);
  if (Number.isNaN(x)) return '—';
  return `KES ${x.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function pct(n) {
  if (n == null || Number.isNaN(n)) return '—';
  return `${Number(n).toFixed(1)}%`;
}

function stars(rating) {
  const r = Math.round(Number(rating) || 0);
  if (r < 1) return '—';
  return '★'.repeat(Math.min(5, r)) + '☆'.repeat(Math.max(0, 5 - Math.min(5, r)));
}

/** Human-readable duration from elapsed hours (from job creation to first successful Send quote). */
function formatTimeToQuote(h) {
  if (h == null || !Number.isFinite(h)) return '—';
  if (h < 24) return `${h.toFixed(1)} h`;
  const d = Math.floor(h / 24);
  const rem = h - d * 24;
  return `${d}d ${rem.toFixed(1)} h`;
}

function formatDays(d) {
  if (d == null || !Number.isFinite(d)) return '—';
  if (d < 1) return `${(d * 24).toFixed(1)} h`;
  return `${d.toFixed(1)} d`;
}

function defaultFromTo() {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  return {
    from: from.toISOString().slice(0, 10),
    to: now.toISOString().slice(0, 10),
  };
}

export default function JobReports() {
  const [{ from, to }, setRange] = useState(() => defaultFromTo());
  const [dateBasis, setDateBasis] = useState('created');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [payload, setPayload] = useState(null);

  const fetchReport = (f, t, basis) => {
    if (!f || !t) {
      setError('Choose both from and to dates.');
      return;
    }
    setLoading(true);
    setError('');
    api.reports
      .jobsFinancial({ from: f, to: t, date_basis: basis })
      .then(setPayload)
      .catch((e) => {
        setError(e.message || 'Failed to load report');
        setPayload(null);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    const d = defaultFromTo();
    fetchReport(d.from, d.to, 'created');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const s = payload?.summary;
  const rows = payload?.rows || [];

  return (
    <>
      <h1 className="page-title">Job reports</h1>
      <p style={{ color: 'var(--text-muted)', marginTop: '-0.5rem', marginBottom: '1rem', maxWidth: '52rem' }}>
        Financial figures match each job&apos;s invoice (ex-VAT). Spares margin uses LPO cost; stores margin uses IPR
        cost; labour from time logs × rate. Linked repeat visit costs sit on the original job under Repeat job cost.
        Standalone goodwill repeats are their own row with no profit figures. Time is days from job creation until
        vehicle release or completion, or until now if the vehicle is still in.
      </p>

      <div className="card" style={{ marginBottom: '1rem' }}>
        <div style={{ display: 'flex', gap: '1rem', alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div className="form-group" style={{ margin: 0 }}>
            <label>From date</label>
            <input type="date" value={from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} />
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label>To date</label>
            <input type="date" value={to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} />
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label>Date basis</label>
            <select value={dateBasis} onChange={(e) => setDateBasis(e.target.value)}>
              <option value="created">Job created</option>
              <option value="completed">Job completed</option>
            </select>
          </div>
          <button type="button" className="btn primary" onClick={() => fetchReport(from, to, dateBasis)} disabled={loading}>
            {loading ? 'Loading…' : 'Apply'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              const d = defaultFromTo();
              setRange(d);
              setDateBasis('created');
              fetchReport(d.from, d.to, 'created');
            }}
          >
            Reset to this month
          </button>
        </div>
        {error ? <p style={{ color: 'var(--danger)', margin: '0.75rem 0 0' }}>{error}</p> : null}
      </div>

      {payload && !loading && (
        <div className="card" style={{ marginBottom: '1rem' }}>
          <h3 style={{ marginTop: 0 }}>
            Period summary ({payload.date_basis === 'completed' ? 'completed date' : 'created date'})
          </h3>
          <p style={{ fontSize: '0.88rem', color: 'var(--text-muted)', marginTop: 0 }}>
            Money columns are period totals (standalone goodwill rows are left out of profit and margin). Time, time to
            quote, margins, and rating are averages across jobs (rows without a value are omitted). Profit margin is
            total profit ÷ total revenue.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Jobs</th>
                  <th style={{ textAlign: 'right' }}>Time</th>
                  <th style={{ textAlign: 'right' }}>Time to quote</th>
                  <th style={{ textAlign: 'right' }}>Revenue</th>
                  <th style={{ textAlign: 'right' }}>Profit</th>
                  <th style={{ textAlign: 'right' }}>Profit margin</th>
                  <th style={{ textAlign: 'right' }}>Spares margin</th>
                  <th style={{ textAlign: 'right' }}>Stores margin</th>
                  <th style={{ textAlign: 'right' }}>Labour margin</th>
                  <th style={{ textAlign: 'right' }}>Repeat job cost</th>
                  <th style={{ textAlign: 'right' }}>Rating</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>{s.job_count}</td>
                  <td style={{ textAlign: 'right' }}>{formatDays(s.avg_job_bay_days)}</td>
                  <td
                    style={{ textAlign: 'right' }}
                    title={s.avg_time_to_quote_hours != null ? `${s.avg_time_to_quote_hours} h` : ''}
                  >
                    {formatTimeToQuote(s.avg_time_to_quote_hours)}
                  </td>
                  <td style={{ textAlign: 'right' }}>{kes(s.sum_revenue)}</td>
                  <td style={{ textAlign: 'right' }}>{kes(s.sum_profit)}</td>
                  <td style={{ textAlign: 'right' }}>{pct(s.profit_margin_pct)}</td>
                  <td style={{ textAlign: 'right' }}>{pct(s.avg_spares_margin_pct)}</td>
                  <td style={{ textAlign: 'right' }}>{pct(s.avg_stores_margin_pct)}</td>
                  <td style={{ textAlign: 'right' }}>{pct(s.avg_labour_margin_pct)}</td>
                  <td style={{ textAlign: 'right' }}>{kes(s.sum_repeat_job_costs ?? 0)}</td>
                  <td style={{ textAlign: 'right' }}>
                    {s.avg_customer_rating != null ? `${s.avg_customer_rating.toFixed(1)} / 5` : '—'}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          {s.repeat_reasons?.length > 0 && (
            <div style={{ marginTop: '1rem' }}>
              <h4 style={{ margin: '0 0 0.5rem' }}>Why cars came back</h4>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Reason</th>
                      <th style={{ textAlign: 'right' }}>Repeat visits</th>
                      <th style={{ textAlign: 'right' }}>Cost</th>
                      <th style={{ textAlign: 'right' }}>Share of repeat cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.repeat_reasons.map((t) => (
                      <tr key={t.reason}>
                        <td>{t.label}</td>
                        <td style={{ textAlign: 'right' }}>{t.count}</td>
                        <td style={{ textAlign: 'right' }}>{kes(t.cost)}</td>
                        <td style={{ textAlign: 'right' }}>
                          {s.sum_repeat_job_costs > 0 ? `${Math.round((t.cost / s.sum_repeat_job_costs) * 100)}%` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Jobs in period</h3>
        {loading && <p style={{ color: 'var(--text-muted)' }}>Loading…</p>}
        {!loading && rows.length === 0 && <p style={{ color: 'var(--text-muted)' }}>No jobs in this date range.</p>}
        {!loading && rows.length > 0 && (
          <div className="table-wrap job-reports-jobs-scroll">
            <table>
              <thead>
                <tr>
                  <th>Vehicle</th>
                  <th style={{ textAlign: 'right' }}>Time</th>
                  <th style={{ textAlign: 'right' }}>Time to quote</th>
                  <th style={{ textAlign: 'right' }}>Revenue</th>
                  <th style={{ textAlign: 'right' }}>Profit</th>
                  <th style={{ textAlign: 'right' }}>Profit margin</th>
                  <th style={{ textAlign: 'right' }}>Spares margin</th>
                  <th style={{ textAlign: 'right' }}>Stores margin</th>
                  <th style={{ textAlign: 'right' }}>Labour margin</th>
                  <th style={{ textAlign: 'right' }}>Repeat job cost</th>
                  <th>Rating</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.job_id} className={r.is_standalone_repeat ? 'job-report-standalone' : undefined}>
                    <td>
                      <Link to={`/jobs/${r.job_id}`}>{r.vehicle_label || r.job_number || '—'}</Link>
                      {r.is_standalone_repeat ? (
                        <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                          Standalone repeat{r.repeat_reason_label ? ` · ${r.repeat_reason_label}` : ''}
                        </span>
                      ) : null}
                      {!r.has_invoice && !r.is_standalone_repeat && (
                        <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)' }}>No invoice</span>
                      )}
                      {r.job_number ? (
                        <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)' }}>{r.job_number}</span>
                      ) : null}
                    </td>
                    <td
                      style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                      title={
                        r.work_stopped_at
                          ? 'Creation → earlier of vehicle release or completion'
                          : 'Still in garage (creation → now)'
                      }
                    >
                      {formatDays(r.job_bay_days)}
                    </td>
                    <td
                      style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                      title={r.quote_prepared_at ? `Quote sent: ${r.quote_prepared_at}` : ''}
                    >
                      {formatTimeToQuote(r.time_to_quote_hours)}
                    </td>
                    <td style={{ textAlign: 'right' }}>{r.is_standalone_repeat ? '—' : kes(r.revenue)}</td>
                    <td style={{ textAlign: 'right' }}>{r.is_standalone_repeat ? '—' : kes(r.profit)}</td>
                    <td style={{ textAlign: 'right' }}>{r.is_standalone_repeat ? '—' : pct(r.profit_margin_pct)}</td>
                    <td style={{ textAlign: 'right' }} title="From LPO cost vs related line revenue">
                      {r.is_standalone_repeat ? '—' : pct(r.spares_margin_pct)}
                    </td>
                    <td style={{ textAlign: 'right' }} title="From IPR (stores) cost vs related line revenue">
                      {r.is_standalone_repeat ? '—' : pct(r.stores_margin_pct)}
                    </td>
                    <td style={{ textAlign: 'right' }}>{r.is_standalone_repeat ? '—' : pct(r.labour_margin_pct)}</td>
                    <td
                      style={{ textAlign: 'right' }}
                      title={
                        r.is_standalone_repeat
                          ? 'Internal cost of this standalone goodwill job'
                          : r.repeat_visits?.length
                            ? r.repeat_visits.map((v) => `${v.job_number}: ${v.repeat_reason_label} (${kes(v.cost)})`).join('\n')
                            : 'Internal costs on all repeat visits linked to this job'
                      }
                    >
                      {kes(r.repeat_job_costs)}
                      {r.repeat_visits?.length > 0 && (
                        <div className="report-repeat-reasons">
                          {r.repeat_visits.map((v) => v.repeat_reason_label).join(', ')}
                        </div>
                      )}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }} title={r.customer_rating != null ? `${r.customer_rating} / 5` : ''}>
                      {stars(r.customer_rating)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
