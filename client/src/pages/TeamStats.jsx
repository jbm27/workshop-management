import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAdmin } from '../auth/AdminContext';
import { api } from '../api';
import PartsBoard from '../components/PartsBoard';
import { FEATURES } from '../utils/features';
import { WeeklyReportModal, LogPositiveModal } from '../components/TeamStatsExtras';

function kesWhole(n) {
  const x = Math.round(Number(n));
  if (Number.isNaN(x)) return '—';
  return `KES ${x.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

function defaultDateRange() {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - 30);
  const iso = (d) => d.toISOString().slice(0, 10);
  return { from: iso(from), to: iso(to) };
}

function idleReasonLabel(reason) {
  if (reason === 'waiting_spares') return 'Waiting for spares';
  if (reason === 'no_work') return 'No work to do';
  if (reason === 'annual_leave') return 'Annual leave';
  if (reason === 'sick_leave') return 'Sick leave';
  if (reason === 'compassionate_leave') return 'Compassionate leave';
  return 'Idle time';
}

export default function TeamStats() {
  const { admin } = useAdmin();
  const canManage = admin?.permissions?.can_manage_team_members;

  const [{ from, to }, setRange] = useState(defaultDateRange);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [filterUserId, setFilterUserId] = useState('');
  const [userOptions, setUserOptions] = useState([]);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [detailModal, setDetailModal] = useState(null); // { type: 'parts'|'hours', member, rows, loading, error }
  const [errorsModal, setErrorsModal] = useState(null); // { member, rows, allTime, loading, error }
  const [logForm, setLogForm] = useState(null); // open "Log error" form state
  const [partsBoardOpen, setPartsBoardOpen] = useState(false);
  const [weeklyOpen, setWeeklyOpen] = useState(false);
  const [positiveFor, setPositiveFor] = useState(null); // null = closed; '' = choose; id = that member

  useEffect(() => {
    if (!canManage) return;
    api.admin.users
      .list()
      .then(setUserOptions)
      .catch(() => setUserOptions([]));
  }, [canManage]);

  const load = () => {
    setLoading(true);
    setError('');
    api.admin
      .teamStats({
        from,
        to,
        include_inactive: includeInactive,
        admin_user_id: filterUserId || undefined,
      })
      .then(setData)
      .catch((e) => {
        setData(null);
        setError(String(e?.message || 'Could not load statistics.'));
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (!canManage) return;
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canManage]);

  const applyFilters = (e) => {
    e?.preventDefault?.();
    load();
  };

  const totals = useMemo(() => {
    const m = data?.members || [];
    const qty = m.reduce((s, r) => s + Number(r.parts_quantity_total || 0), 0);
    const val = m.reduce((s, r) => s + Number(r.parts_value_total || 0), 0);
    const wastedWait = m.reduce((s, r) => s + Number(r.wasted_hours_waiting_spares || 0), 0);
    const wastedNo = m.reduce((s, r) => s + Number(r.wasted_hours_no_work || 0), 0);
    const absentAnnual = m.reduce((s, r) => s + Number(r.absent_hours_annual_leave || 0), 0);
    const absentSick = m.reduce((s, r) => s + Number(r.absent_hours_sick_leave || 0), 0);
    const absentCompassionate = m.reduce((s, r) => s + Number(r.absent_hours_compassionate_leave || 0), 0);
    return {
      partsQty: Math.round((qty + Number.EPSILON) * 1000) / 1000,
      partsValue: Math.round(val + Number.EPSILON),
      hoursWorked: Math.round(m.reduce((s, r) => s + Number(r.hours_worked || 0), 0) * 100) / 100,
      hours: Math.round(m.reduce((s, r) => s + r.hours_logged, 0) * 100) / 100,
      wastedHoursWaitingSpares: Math.round((wastedWait + Number.EPSILON) * 100) / 100,
      wastedHoursNoWork: Math.round((wastedNo + Number.EPSILON) * 100) / 100,
      wastedHours: Math.round((wastedWait + wastedNo + Number.EPSILON) * 100) / 100,
      absentHoursAnnualLeave: Math.round((absentAnnual + Number.EPSILON) * 100) / 100,
      absentHoursSickLeave: Math.round((absentSick + Number.EPSILON) * 100) / 100,
      absentHoursCompassionateLeave: Math.round((absentCompassionate + Number.EPSILON) * 100) / 100,
      absentHours: Math.round((absentAnnual + absentSick + absentCompassionate + Number.EPSILON) * 100) / 100,
      errorsMinor: m.reduce((s, r) => s + Number(r.errors_minor || 0), 0),
      errorsMajor: m.reduce((s, r) => s + Number(r.errors_major || 0), 0),
      repeatWork: Math.round(m.reduce((s, r) => s + Number(r.repeat_work_cost || 0), 0) + Number.EPSILON),
    };
  }, [data]);

  // Errors and positives for one person in the selected period (opened from the Errors or Positives column).
  const openErrors = async (member) => {
    setErrorsModal({ member, rows: [], positives: [], allTime: null, loading: true, error: '' });
    try {
      const [out, pos] = await Promise.all([
        api.admin.teamStatsErrors(member.id, { from, to }),
        api.admin.teamPositives(member.id, { from, to }).catch(() => ({ rows: [] })),
      ]);
      setErrorsModal({ member, rows: out.rows || [], positives: pos.rows || [], allTime: out.all_time, loading: false, error: '' });
    } catch (e) {
      setErrorsModal({ member, rows: [], positives: [], allTime: null, loading: false, error: String(e?.message || 'Could not load errors.') });
    }
  };
  const deletePositive = async (row) => {
    if (!window.confirm('Remove this positive? Only do this if it was logged by mistake.')) return;
    try {
      await api.admin.deleteTeamPositive(row.id);
      if (errorsModal) openErrors(errorsModal.member);
      load();
    } catch (err) {
      alert(err.message);
    }
  };

  const openLogError = (member) => {
    setLogForm({
      admin_user_id: member ? String(member.id) : '',
      severity: 'minor',
      occurred_on: new Date().toISOString().slice(0, 10),
      job_number: '',
      description: '',
      busy: false,
      error: '',
    });
  };

  const submitLogError = async (e) => {
    e.preventDefault();
    if (!logForm) return;
    setLogForm((f) => ({ ...f, busy: true, error: '' }));
    try {
      await api.admin.logTeamError({
        admin_user_id: Number(logForm.admin_user_id),
        severity: logForm.severity,
        occurred_on: logForm.occurred_on,
        job_number: logForm.job_number.trim() || undefined,
        description: logForm.description,
      });
      const member = (data?.members || []).find((m) => String(m.id) === String(logForm.admin_user_id));
      setLogForm(null);
      load();
      if (errorsModal && member && errorsModal.member.id === member.id) openErrors(member);
    } catch (err) {
      setLogForm((f) => ({ ...f, busy: false, error: String(err?.message || 'Could not save.') }));
    }
  };

  const deleteError = async (row) => {
    if (!window.confirm('Delete this error entry? Only do this if it was logged by mistake.')) return;
    try {
      await api.admin.deleteTeamError(row.id);
      if (errorsModal) openErrors(errorsModal.member);
      load();
    } catch (err) {
      alert(err.message);
    }
  };

  const partsDetailTotals = useMemo(() => {
    if (!detailModal || detailModal.type !== 'parts' || detailModal.loading) return null;
    const rows = detailModal.rows || [];
    let qty = 0;
    let val = 0;
    for (const r of rows) {
      qty += Number(r.quantity) || 0;
      val += Number(r.sale_line_value) || 0;
    }
    return {
      qty: Math.round((qty + Number.EPSILON) * 1000) / 1000,
      value: Math.round(val + Number.EPSILON),
    };
  }, [detailModal]);

  const hoursDetailTotals = useMemo(() => {
    if (!detailModal || detailModal.type !== 'hours' || detailModal.loading) return null;
    let total = 0;
    let job = 0;
    let wait = 0;
    let noWork = 0;
    let annualLeave = 0;
    let sickLeave = 0;
    let compassionateLeave = 0;
    for (const r of detailModal.rows || []) {
      const h = Number(r.hours) || 0;
      total += h;
      if (r.entry_type === 'idle') {
        if (r.idle_reason === 'waiting_spares') wait += h;
        else if (r.idle_reason === 'no_work') noWork += h;
        else if (r.idle_reason === 'annual_leave') annualLeave += h;
        else if (r.idle_reason === 'sick_leave') sickLeave += h;
        else if (r.idle_reason === 'compassionate_leave') compassionateLeave += h;
      } else {
        job += h;
      }
    }
    const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
    return {
      hours: r2(total),
      jobHours: r2(job),
      wastedWaiting: r2(wait),
      wastedNoWork: r2(noWork),
      absentAnnualLeave: r2(annualLeave),
      absentSickLeave: r2(sickLeave),
      absentCompassionateLeave: r2(compassionateLeave),
    };
  }, [detailModal]);

  const openParts = async (member) => {
    setDetailModal({ type: 'parts', member, rows: [], loading: true, error: '' });
    try {
      const out = await api.admin.teamStatsParts(member.id, { from, to });
      setDetailModal({ type: 'parts', member, rows: out.rows || [], loading: false, error: '' });
    } catch (e) {
      setDetailModal({ type: 'parts', member, rows: [], loading: false, error: String(e?.message || 'Could not load parts details.') });
    }
  };

  const openHours = async (member) => {
    setDetailModal({ type: 'hours', member, rows: [], loading: true, error: '' });
    try {
      const out = await api.admin.teamStatsHours(member.id, { from, to });
      setDetailModal({ type: 'hours', member, rows: out.rows || [], loading: false, error: '' });
    } catch (e) {
      setDetailModal({ type: 'hours', member, rows: [], loading: false, error: String(e?.message || 'Could not load hours details.') });
    }
  };

  const openRepeatWork = async (member) => {
    setDetailModal({ type: 'repeat', member, rows: [], loading: true, error: '' });
    try {
      const out = await api.admin.teamStatsRepeatWork(member.id, { from, to });
      setDetailModal({ type: 'repeat', member, rows: out.rows || [], total: out.total, loading: false, error: '' });
    } catch (e) {
      setDetailModal({ type: 'repeat', member, rows: [], loading: false, error: String(e?.message || 'Could not load repeat work.') });
    }
  };

  if (!canManage) {
    return (
      <div style={{ padding: '1rem' }}>
        <h1 className="page-title">Team statistics</h1>
        <p style={{ color: 'var(--text-muted)' }}>You do not have permission to view team statistics.</p>
      </div>
    );
  }

  return (
    <>
      <h1 className="page-title">Team statistics</h1>
      <p style={{ color: 'var(--text-muted)', marginTop: 0, maxWidth: '52rem' }}>
        Use this report to review activity in a date range. <strong>Parts</strong> is the total quantity on LPO and IPR
        lines that person confirmed as received (combined). <strong>Parts value</strong> is the sum of (quantity ×
        invoice line sale unit price) for those lines — the customer-facing price on the invoice, not supplier cost.
        Lines without a linked invoice item contribute quantity only (no sale value). <strong>Hours worked</strong> is
        time clocked in on the biometric machine. <strong>Hours logged</strong> comes from time logs on jobs.{' '}
        <strong>Repeat work</strong> is that person&apos;s equal share of closed repeat-job costs (open repeats are not
        counted yet).
      </p>

      <form className="card" style={{ marginBottom: '1rem' }} onSubmit={applyFilters}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))',
            gap: '0.75rem',
            alignItems: 'end',
          }}
        >
          <div className="form-group" style={{ margin: 0 }}>
            <label>From</label>
            <input type="date" value={from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} required />
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label>To</label>
            <input type="date" value={to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} required />
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label>Team member</label>
            <select value={filterUserId} onChange={(e) => setFilterUserId(e.target.value)}>
              <option value="">All</option>
              {userOptions.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.display_name || u.username}
                  {!u.active ? ' (inactive)' : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <input type="checkbox" checked={includeInactive} onChange={(e) => setIncludeInactive(e.target.checked)} />
              Include inactive accounts
            </label>
          </div>
          <div>
            <button type="submit" className="btn primary" disabled={loading}>
              {loading ? 'Loading…' : 'Apply'}
            </button>
          </div>
        </div>
      </form>

      {error ? (
        <div className="card" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', marginBottom: '1rem' }}>
          {error}
        </div>
      ) : null}

      {data && !loading && (
        <p style={{ color: 'var(--text-muted)', marginTop: 0 }}>
          Period <strong>{data.from}</strong> to <strong>{data.to}</strong> (all listed members) —{' '}
          <strong>{totals.partsQty.toLocaleString(undefined, { maximumFractionDigits: 3 })}</strong> parts,{' '}
          <strong>{kesWhole(totals.partsValue)}</strong> parts value,{' '}
          <strong>{totals.hoursWorked.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong> hours worked,{' '}
          <strong>{totals.hours.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong> hours logged,{' '}
          <strong>{totals.wastedHours.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong> wasted hours
          (<strong>{totals.wastedHoursWaitingSpares.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>{' '}
          waiting for spares,{' '}
          <strong>{totals.wastedHoursNoWork.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong> no work),{' '}
          <strong>{totals.absentHours.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong> absent hours
          (<strong>{totals.absentHoursAnnualLeave.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>{' '}
          annual leave,{' '}
          <strong>{totals.absentHoursSickLeave.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong> sick leave,{' '}
          <strong>{totals.absentHoursCompassionateLeave.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>{' '}
          compassionate leave),{' '}
          <strong>{totals.errorsMinor}</strong> minor and <strong>{totals.errorsMajor}</strong> major errors,{' '}
          <strong>{kesWhole(totals.repeatWork)}</strong> repeat work.
        </p>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginBottom: '0.5rem' }}>
        <button type="button" className="btn" onClick={() => setPartsBoardOpen(true)}>
          Mechanic Parts Grid
        </button>
        <button type="button" className="btn" onClick={() => setWeeklyOpen(true)}>
          Weekly report
        </button>
        <button type="button" className="btn ts-pos-btn" onClick={() => setPositiveFor('')}>
          + Log positive
        </button>
        <button type="button" className="btn primary" onClick={() => openLogError(null)}>
          + Log error
        </button>
      </div>
      {partsBoardOpen && <PartsBoard onClose={() => setPartsBoardOpen(false)} />}
      {weeklyOpen && (
        <WeeklyReportModal members={userOptions.length ? userOptions : data?.members || []} onClose={() => setWeeklyOpen(false)} />
      )}
      {positiveFor !== null && (
        <LogPositiveModal
          members={userOptions.length ? userOptions : data?.members || []}
          initialMemberId={positiveFor}
          onClose={() => {
            setPositiveFor(null);
            load();
            if (errorsModal) openErrors(errorsModal.member);
          }}
        />
      )}

      <div className="card">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Team member</th>
                <th>Role</th>
                <th>Parts (qty)</th>
                <th>Parts value</th>
                <th>Hours worked</th>
                <th>Hours logged</th>
                <th>Waiting for spares</th>
                <th>No work</th>
                <th>Annual leave</th>
                <th>Sick leave</th>
                <th>Compassionate leave</th>
                <th title="Equal share of internal cost on closed repeat jobs this person was named responsible for">
                  Repeat work
                </th>
                {FEATURES.tips && (
                  <th title="Tips from customers, confirmed in the period (split between the mechanics on the job)">Tips</th>
                )}
                <th title={`Praise logged and good customer ratings (4-5 stars)${FEATURES.tips ? ' and tips' : ''} in the period. Click to see them.`}>Positives</th>
                <th title="Mistakes logged against this person in the period. Click the numbers to see them.">
                  Errors
                  <div className="ts-err-sub">minor · major</div>
                </th>
                <th />
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={FEATURES.tips ? 16 : 15}>Loading…</td>
                </tr>
              )}
              {!loading && data && data.members.length === 0 && (
                <tr>
                  <td colSpan={FEATURES.tips ? 16 : 15} className="empty">
                    No team members match the filters.
                  </td>
                </tr>
              )}
              {!loading &&
                data &&
                data.members.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>{r.display_name || r.username}</strong>
                      {!r.active ? <span style={{ color: 'var(--text-muted)' }}> (inactive)</span> : null}
                    </td>
                    <td>{r.is_mechanic ? 'Mechanic' : 'Staff'}</td>
                    <td>{Number(r.parts_quantity_total || 0).toLocaleString(undefined, { maximumFractionDigits: 3 })}</td>
                    <td>{kesWhole(r.parts_value_total)}</td>
                    <td>{Number(r.hours_worked || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
                    <td>{r.hours_logged.toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
                    <td>
                      {Number(r.wasted_hours_waiting_spares || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    </td>
                    <td>
                      {Number(r.wasted_hours_no_work || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    </td>
                    <td>
                      {Number(r.absent_hours_annual_leave || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    </td>
                    <td>
                      {Number(r.absent_hours_sick_leave || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    </td>
                    <td>
                      {Number(r.absent_hours_compassionate_leave || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => openRepeatWork(r)}
                        title="Equal share of closed repeat jobs this person was named responsible for"
                      >
                        {kesWhole(r.repeat_work_cost)}
                      </button>
                    </td>
                    {FEATURES.tips && (
                      <td style={{ whiteSpace: 'nowrap' }}>{r.tips_total ? `KES ${Number(r.tips_total).toLocaleString()}` : '—'}</td>
                    )}
                    <td>
                      <button
                        type="button"
                        className={`ts-pos-cell${r.positives_count ? ' on' : ''}`}
                        onClick={() => openErrors(r)}
                        title="Click to see positives and errors"
                      >
                        {r.positives_count || 0}
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="ts-err-cell"
                        onClick={() => openErrors(r)}
                        title={`${r.errors_minor || 0} minor, ${r.errors_major || 0} major — click to view or log errors`}
                        aria-label={`${r.errors_minor || 0} minor and ${r.errors_major || 0} major errors. View errors`}
                      >
                        <span className={`ts-err minor${r.errors_minor ? ' on' : ''}`}>{r.errors_minor || 0}</span>
                        <span className={`ts-err major${r.errors_major ? ' on' : ''}`}>{r.errors_major || 0}</span>
                      </button>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <button type="button" className="btn" onClick={() => openHours(r)}>View hours</button>
                        <button type="button" className="btn" onClick={() => openParts(r)}>View parts</button>
                      </div>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </div>

      {errorsModal && (
        <div className="modal-overlay" onClick={() => setErrorsModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 'min(960px, 95vw)' }}>
            <header>
              Positives &amp; errors — {errorsModal.member.display_name || errorsModal.member.username}
              <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', fontWeight: 400, marginTop: '0.25rem' }}>
                Date filter: {from} to {to}
                {errorsModal.allTime &&
                  ` · all time: ${errorsModal.allTime.minor} minor, ${errorsModal.allTime.major} major`}
              </div>
            </header>
            <div className="body">
              {errorsModal.error ? (
                <div className="card" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', marginBottom: '0.75rem' }}>
                  {errorsModal.error}
                </div>
              ) : null}
              <h4 className="ts-modal-h ts-modal-h-pos">Positives ({errorsModal.loading ? '…' : (errorsModal.positives || []).length})</h4>
              {!errorsModal.loading && (errorsModal.positives || []).length === 0 && (
                <p className="empty" style={{ margin: '0 0 1rem' }}>No positives in this period yet.</p>
              )}
              {(errorsModal.positives || []).length > 0 && (
                <ul className="ts-pos-list" style={{ marginBottom: '1.25rem' }}>
                  {errorsModal.positives.map((p, i) => (
                    <li key={`${p.kind}-${p.id || p.job_id}-${i}`}>
                      <span className="ts-pos-date">
                        {p.at ? new Date(String(p.at).length <= 10 ? `${p.at}T00:00:00` : String(p.at).replace(' ', 'T') + 'Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : ''}
                      </span>
                      <span className={`ts-pos-kind ${p.kind}`}>
                        {p.kind === 'tip' ? 'Tip' : p.kind === 'rating' ? `★ ${p.rating}/5` : 'Praise'}
                      </span>
                      <span style={{ flex: 1 }}>
                        {p.kind === 'tip'
                          ? `KES ${Number(p.amount).toLocaleString()} from the customer${p.message ? ` – "${p.message}"` : ''}`
                          : p.kind === 'rating'
                            ? `Customer rated the job ${p.rating} out of 5${p.feedback ? `: "${p.feedback}"` : ''}`
                            : p.description}
                        {p.job_id ? (
                          <>
                            {' · '}
                            <Link to={`/jobs/${p.job_id}`} onClick={() => setErrorsModal(null)}>
                              {p.job_number}
                            </Link>
                            {p.registration ? <span style={{ color: 'var(--text-muted)' }}> {p.registration}</span> : null}
                          </>
                        ) : null}
                        {p.kind === 'logged' && p.logged_by ? <span style={{ color: 'var(--text-muted)' }}> · by {p.logged_by}</span> : null}
                      </span>
                      {p.kind === 'logged' && (
                        <button type="button" className="ts-pos-del" onClick={() => deletePositive(p)} aria-label="Remove positive">
                          ×
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <h4 className="ts-modal-h ts-modal-h-err">Errors ({errorsModal.loading ? '…' : errorsModal.rows.length})</h4>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Severity</th>
                      <th>What went wrong</th>
                      <th>Job / Vehicle</th>
                      <th>Logged by</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {errorsModal.loading && (
                      <tr>
                        <td colSpan={6}>Loading…</td>
                      </tr>
                    )}
                    {!errorsModal.loading && errorsModal.rows.length === 0 && (
                      <tr>
                        <td colSpan={6} className="empty">No errors logged in this period.</td>
                      </tr>
                    )}
                    {errorsModal.rows.map((row) => (
                      <tr key={row.id}>
                        <td style={{ whiteSpace: 'nowrap' }}>{row.occurred_on}</td>
                        <td>
                          <span className={`ts-err-label ${row.severity}`}>{row.severity === 'major' ? 'Major' : 'Minor'}</span>
                        </td>
                        <td style={{ whiteSpace: 'pre-wrap', maxWidth: '26rem' }}>{row.description}</td>
                        <td>
                          {row.job_id ? (
                            <Link to={`/jobs/${row.job_id}`} onClick={() => setErrorsModal(null)}>
                              {row.job_number}
                            </Link>
                          ) : (
                            '—'
                          )}
                          {row.registration && (
                            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                              {[row.registration, row.make, row.model].filter(Boolean).join(' ')}
                            </div>
                          )}
                        </td>
                        <td>{row.logged_by || '—'}</td>
                        <td>
                          <button type="button" className="btn danger" style={{ padding: '0.2rem 0.5rem', fontSize: '0.8rem' }} onClick={() => deleteError(row)}>
                            Delete
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <footer>
              <button type="button" className="btn" onClick={() => setErrorsModal(null)}>Close</button>
              <button type="button" className="btn ts-pos-btn" onClick={() => setPositiveFor(errorsModal.member.id)}>
                + Log positive
              </button>
              <button type="button" className="btn primary" onClick={() => openLogError(errorsModal.member)}>
                + Log error for {errorsModal.member.display_name || errorsModal.member.username}
              </button>
            </footer>
          </div>
        </div>
      )}

      {logForm && (
        <div className="modal-overlay" onClick={() => !logForm.busy && setLogForm(null)} style={{ zIndex: 1100 }}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 'min(560px, 95vw)' }}>
            <header>Log an error</header>
            <form className="body" onSubmit={submitLogError}>
              {logForm.error ? (
                <div className="card" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', marginBottom: '0.75rem' }}>
                  {logForm.error}
                </div>
              ) : null}
              <div className="form-group">
                <label>Team member</label>
                <select
                  value={logForm.admin_user_id}
                  onChange={(e) => setLogForm((f) => ({ ...f, admin_user_id: e.target.value }))}
                  required
                >
                  <option value="">Choose…</option>
                  {(userOptions.length ? userOptions : data?.members || []).map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.display_name || u.username}
                      {u.is_mechanic ? ' (mechanic)' : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label>Severity</label>
                <div className="ts-sev-choice">
                  {[
                    ['minor', 'Minor', 'Small slip, quickly put right (e.g. part fitted the wrong way, missed a clip)'],
                    ['major', 'Major', 'Serious or costly (e.g. damage, safety risk, vehicle came back)'],
                  ].map(([val, label, hint]) => (
                    <label key={val} className={`ts-sev ${val}${logForm.severity === val ? ' on' : ''}`}>
                      <input
                        type="radio"
                        name="severity"
                        value={val}
                        checked={logForm.severity === val}
                        onChange={() => setLogForm((f) => ({ ...f, severity: val }))}
                      />
                      <strong>{label}</strong>
                      <span>{hint}</span>
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div className="form-group">
                  <label>Date</label>
                  <input
                    type="date"
                    value={logForm.occurred_on}
                    onChange={(e) => setLogForm((f) => ({ ...f, occurred_on: e.target.value }))}
                    required
                  />
                </div>
                <div className="form-group">
                  <label>Job number (optional)</label>
                  <input
                    value={logForm.job_number}
                    onChange={(e) => setLogForm((f) => ({ ...f, job_number: e.target.value }))}
                    placeholder="e.g. J47094"
                  />
                </div>
              </div>
              <div className="form-group">
                <label>What went wrong</label>
                <textarea
                  rows={3}
                  value={logForm.description}
                  onChange={(e) => setLogForm((f) => ({ ...f, description: e.target.value }))}
                  placeholder="What happened, and what was done to put it right"
                  maxLength={1000}
                  required
                />
              </div>
            </form>
            <footer>
              <button type="button" className="btn" onClick={() => setLogForm(null)} disabled={logForm.busy}>Cancel</button>
              <button type="button" className="btn primary" onClick={submitLogError} disabled={logForm.busy}>
                {logForm.busy ? 'Saving…' : 'Save error'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {detailModal && (
        <div className="modal-overlay" onClick={() => setDetailModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 'min(1100px, 95vw)' }}>
            <header>
              {detailModal.type === 'parts'
                ? 'Parts received details'
                : detailModal.type === 'repeat'
                  ? 'Repeat work'
                  : 'Hours details'}{' '}
              —{' '}
              {detailModal.member.display_name || detailModal.member.username}
              <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', fontWeight: 400, marginTop: '0.25rem' }}>
                Date filter: {from} to {to}
              </div>
            </header>
            <div className="body">
              {detailModal.error ? (
                <div className="card" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', marginBottom: '0.75rem' }}>
                  {detailModal.error}
                </div>
              ) : null}
              {detailModal.type === 'parts' && !detailModal.loading && !detailModal.error && partsDetailTotals && (
                <p style={{ margin: '0 0 0.75rem', fontSize: '0.95rem' }}>
                  <strong>Period totals (this member):</strong>{' '}
                  <strong>{partsDetailTotals.qty.toLocaleString(undefined, { maximumFractionDigits: 3 })}</strong>{' '}
                  parts (quantity received),{' '}
                  <strong>{kesWhole(partsDetailTotals.value)}</strong> sale value (same basis as the overview).
                </p>
              )}
              {detailModal.type === 'repeat' && !detailModal.loading && !detailModal.error && (
                <p style={{ margin: '0 0 0.75rem', fontSize: '0.95rem' }}>
                  <strong>Period total (this member):</strong> <strong>{kesWhole(detailModal.total)}</strong> — equal
                  share of closed repeat jobs they were named responsible for. Open repeats are not counted yet.
                </p>
              )}
              {detailModal.type === 'hours' && !detailModal.loading && !detailModal.error && hoursDetailTotals && (
                <p style={{ margin: '0 0 0.75rem', fontSize: '0.95rem' }}>
                  <strong>Period total (this member):</strong>{' '}
                  <strong>{hoursDetailTotals.hours.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>{' '}
                  hours logged (
                  <strong>{hoursDetailTotals.jobHours.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>{' '}
                  job,{' '}
                  <strong>
                    {hoursDetailTotals.wastedWaiting.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                  </strong>{' '}
                  waiting for spares,{' '}
                  <strong>
                    {hoursDetailTotals.wastedNoWork.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                  </strong>{' '}
                  no work,{' '}
                  <strong>
                    {hoursDetailTotals.absentAnnualLeave.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                  </strong>{' '}
                  annual leave,{' '}
                  <strong>
                    {hoursDetailTotals.absentSickLeave.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                  </strong>{' '}
                  sick leave,{' '}
                  <strong>
                    {hoursDetailTotals.absentCompassionateLeave.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                  </strong>{' '}
                  compassionate leave).
                </p>
              )}
              <div className="table-wrap">
                <table>
                  <thead>
                    {detailModal.type === 'parts' ? (
                      <tr>
                        <th>Date</th>
                        <th>Document</th>
                        <th>Description</th>
                        <th>Qty</th>
                        <th>Sale unit</th>
                        <th>Sale value</th>
                        <th>Job / Vehicle</th>
                      </tr>
                    ) : detailModal.type === 'repeat' ? (
                      <tr>
                        <th>Closed</th>
                        <th>Job</th>
                        <th>Type</th>
                        <th>Job cost</th>
                        <th>Share</th>
                        <th>Split</th>
                      </tr>
                    ) : (
                      <tr>
                        <th>Date</th>
                        <th>Activity</th>
                        <th>Hours</th>
                        <th>Job / Vehicle</th>
                        <th>Notes</th>
                      </tr>
                    )}
                  </thead>
                  <tbody>
                    {detailModal.loading && (
                      <tr>
                        <td colSpan={detailModal.type === 'parts' ? 7 : detailModal.type === 'repeat' ? 6 : 5}>Loading…</td>
                      </tr>
                    )}
                    {!detailModal.loading && detailModal.rows.length === 0 && (
                      <tr>
                        <td colSpan={detailModal.type === 'parts' ? 7 : detailModal.type === 'repeat' ? 6 : 5} className="empty">
                          No records for this period.
                        </td>
                      </tr>
                    )}
                    {!detailModal.loading && detailModal.type === 'parts' &&
                      detailModal.rows.map((r) => (
                        <tr key={`${r.doc_type}-${r.doc_ref}-${r.line_id}-${r.received_confirmed_at}`}>
                          <td>{String(r.received_confirmed_at || '').slice(0, 10) || '—'}</td>
                          <td>{String(r.doc_type || '').toUpperCase()} {r.doc_ref}</td>
                          <td>{r.line_description || '—'}</td>
                          <td>{Number(r.quantity || 0).toLocaleString(undefined, { maximumFractionDigits: 3 })}</td>
                          <td>{kesWhole(r.sale_unit_price || 0)}</td>
                          <td>{kesWhole(r.sale_line_value || 0)}</td>
                          <td>{r.job_number || '—'}{r.vehicle_registration ? ` · ${r.vehicle_registration}` : ''}</td>
                        </tr>
                      ))}
                    {!detailModal.loading && detailModal.type === 'repeat' &&
                      detailModal.rows.map((r) => (
                        <tr key={`rw-${r.job_id}`}>
                          <td>{String(r.completed_at || '').slice(0, 10) || '—'}</td>
                          <td>
                            <Link to={`/jobs/${r.job_id}`}>{r.job_number || `Job #${r.job_id}`}</Link>
                          </td>
                          <td>{r.standalone ? 'Standalone' : 'Linked repeat'}</td>
                          <td>{kesWhole(r.total_cost)}</td>
                          <td>{kesWhole(r.share)}</td>
                          <td>1 / {r.responsible_count}</td>
                        </tr>
                      ))}
                    {!detailModal.loading && detailModal.type === 'hours' &&
                      detailModal.rows.map((r) => (
                        <tr key={`h-${r.id}`}>
                          <td>{String(r.worked_at || '').slice(0, 10) || '—'}</td>
                          <td>{r.entry_type === 'idle' ? idleReasonLabel(r.idle_reason) : 'Job work'}</td>
                          <td>{Number(r.hours || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
                          <td>
                            {r.entry_type === 'idle' ? '—' : r.job_number || '—'}
                            {r.vehicle_registration ? ` · ${r.vehicle_registration}` : ''}
                            {(r.vehicle_make || r.vehicle_model) ? ` · ${[r.vehicle_make, r.vehicle_model].filter(Boolean).join(' ')}` : ''}
                          </td>
                          <td>{r.notes || '—'}</td>
                        </tr>
                      ))}
                  </tbody>
                  {detailModal.type === 'parts' && !detailModal.loading && detailModal.rows.length > 0 && partsDetailTotals ? (
                    <tfoot>
                      <tr style={{ borderTop: '2px solid var(--border)' }}>
                        <td colSpan={3} style={{ textAlign: 'right', fontWeight: 600, color: 'var(--text-muted)' }}>
                          Totals
                        </td>
                        <td style={{ fontWeight: 600 }}>
                          {partsDetailTotals.qty.toLocaleString(undefined, { maximumFractionDigits: 3 })}
                        </td>
                        <td style={{ color: 'var(--text-muted)' }}>—</td>
                        <td style={{ fontWeight: 600 }}>{kesWhole(partsDetailTotals.value)}</td>
                        <td />
                      </tr>
                    </tfoot>
                  ) : null}
                  {detailModal.type === 'hours' && !detailModal.loading && detailModal.rows.length > 0 && hoursDetailTotals ? (
                    <tfoot>
                      <tr style={{ borderTop: '2px solid var(--border)' }}>
                        <td style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Total</td>
                        <td />
                        <td style={{ fontWeight: 600 }}>
                          {hoursDetailTotals.hours.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                        </td>
                        <td colSpan={2} />
                      </tr>
                    </tfoot>
                  ) : null}
                </table>
              </div>
            </div>
            <footer>
              <button type="button" className="btn" onClick={() => setDetailModal(null)}>Close</button>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}
