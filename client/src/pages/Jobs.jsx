import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { REPEAT_REASONS } from '../utils/repeatReasons';
import { useAdmin } from '../auth/AdminContext';
import { FUEL_LEVEL_OPTIONS } from '../utils/jobMileageFuel';

const JOB_STATUS_LABEL = {
  pending: 'In progress',
  in_progress: 'In progress',
  vehicle_released: 'Vehicle released',
  completed: 'Complete',
  cancelled: 'Cancelled',
};

function jobStatusLabel(status) {
  if (!status) return '—';
  return JOB_STATUS_LABEL[status] || status.replace(/_/g, ' ');
}

const EMPTY_CUSTOMER = { name: '', company_name: '', registration_number: '', email: '', phone: '', address: '', notes: '' };
const EMPTY_VEHICLE = { registration: '', make: '', model: '', year: '', vin: '', notes: '' };
const ADD_NEW = '__add_new__';
const VALUABLE_ITEMS = ['Spare wheel', 'Wheel caps', 'Jack', 'Wheel spanner', 'Tool kit', '1st aid kit'];
const JOB_DESCRIPTION_MAX_LEN = 60;
const JOBS_PAGE_SIZE = 200;

function parseValuables(value) {
  const raw = String(value || '').trim();
  if (!raw) return { selected: new Set(), notes: '' };

  const selected = new Set();
  const checklistMatch = raw.match(/Checklist:\s*([^\n\r]*)/i);
  if (checklistMatch?.[1]) {
    checklistMatch[1]
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((item) => {
        const canonical = VALUABLE_ITEMS.find((v) => v.toLowerCase() === item.toLowerCase());
        if (canonical) selected.add(canonical);
      });
  } else {
    // Backward compatibility for older free-text records.
    VALUABLE_ITEMS.forEach((item) => {
      if (new RegExp(`\\b${item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(raw)) {
        selected.add(item);
      }
    });
  }

  const notesMatch = raw.match(/Notes:\s*([\s\S]*)$/i);
  let notes = notesMatch?.[1]?.trim() || '';
  if (!checklistMatch && !notesMatch) notes = raw;

  return { selected, notes };
}

function buildValuablesPayload(checks, notes) {
  const selectedItems = VALUABLE_ITEMS.filter((item) => !!checks?.[item]);
  const parts = [];
  if (selectedItems.length) parts.push(`Checklist: ${selectedItems.join('; ')}`);
  const noteText = String(notes || '').trim();
  if (noteText) parts.push(`Notes: ${noteText}`);
  return parts.join('\n');
}

export default function Jobs() {
  const { admin } = useAdmin();
  const isMechanic = Boolean(admin?.is_mechanic);
  const [list, setList] = useState([]);
  const [completedJobs, setCompletedJobs] = useState([]);
  const [cancelledJobs, setCancelledJobs] = useState([]);
  const [vehicles, setVehicles] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [modal, setModal] = useState(null);
  const [customerOpen, setCustomerOpen] = useState(false);
  const [vehicleOpen, setVehicleOpen] = useState(false);
  const [relatedJobOpen, setRelatedJobOpen] = useState(false);
  const [relatedJobOptions, setRelatedJobOptions] = useState([]);
  const [showCompletedJobs, setShowCompletedJobs] = useState(false);
  const [showCancelledJobs, setShowCancelledJobs] = useState(false);
  const [loadingCompleted, setLoadingCompleted] = useState(false);
  const [loadingCancelled, setLoadingCancelled] = useState(false);
  const [form, setForm] = useState({
    customerId: '',
    vehicleId: '',
    customerSearch: '',
    vehicleSearch: '',
    tasks: [],
    description: '',
    notes: '',
    order_number: '',
    due_date: '',
    odometer_in: '',
    fuel_in: '',
    valuables_in_vehicle: '',
    valuables_checks: {},
    valuables_notes: '',
    is_repeat_job: false,
    repeat_reason: '',
    repeat_reason_notes: '',
    related_job_id: '',
    related_job_search: '',
    related_job_summary: '',
    related_job_status: '',
    newCustomer: { ...EMPTY_CUSTOMER },
    newVehicle: { ...EMPTY_VEHICLE },
  });

  const FUEL_OPTIONS = ['', ...FUEL_LEVEL_OPTIONS];

  const load = () => {
    setLoadError('');
    const params = {
      q: q || undefined,
      limit: JOBS_PAGE_SIZE,
    };
    // Default board = open workshop jobs only (not 9k completed history).
    // "all" opts into recent jobs across every status (API: any scope other than active).
    if (status === 'all') {
      params.scope = 'all';
    } else if (status) {
      params.status = status;
    } else if (!q) {
      params.scope = 'active';
    }
    return api.jobs
      .list(params)
      .then((rows) => {
        setList(Array.isArray(rows) ? rows : []);
        setLoadError('');
      })
      .catch((err) => {
        console.error(err);
        setList([]);
        setLoadError(
          err.message ||
            'Could not load jobs. Start the API (e.g. npm run dev in /server) — Vite expects it on port 3001.',
        );
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    setLoading(true);
    setShowCompletedJobs(false);
    setShowCancelledJobs(false);
    setCompletedJobs([]);
    setCancelledJobs([]);
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [status, q]);

  useEffect(() => {
    if (modal !== 'create' || isMechanic) return;
    // Explicit high limit for create-modal pickers only (not the board list).
    if (!customers.length) {
      api.customers.list({ limit: 1000 }).then(setCustomers).catch(console.error);
    }
    if (!vehicles.length) {
      api.vehicles.list({ limit: 1000 }).then(setVehicles).catch(console.error);
    }
  }, [modal, isMechanic, customers.length, vehicles.length]);

  useEffect(() => {
    if (!showCompletedJobs || status || q) return;
    setLoadingCompleted(true);
    api.jobs
      .list({ status: 'completed', limit: 200 })
      .then(setCompletedJobs)
      .catch(() => setCompletedJobs([]))
      .finally(() => setLoadingCompleted(false));
  }, [showCompletedJobs, status, q]);

  useEffect(() => {
    if (!showCancelledJobs || status || q) return;
    setLoadingCancelled(true);
    api.jobs
      .list({ status: 'cancelled', limit: 200 })
      .then(setCancelledJobs)
      .catch(() => setCancelledJobs([]))
      .finally(() => setLoadingCancelled(false));
  }, [showCancelledJobs, status, q]);

  useEffect(() => {
    if (modal !== 'create' || !form.is_repeat_job) return;
    const q = (form.related_job_search || '').trim();
    const run = () => {
      api.jobs
        .forRepeatLink(q || undefined)
        .then(setRelatedJobOptions)
        .catch(() => setRelatedJobOptions([]));
    };
    if (!q) {
      run();
      return undefined;
    }
    const t = setTimeout(run, 280);
    return () => clearTimeout(t);
  }, [modal, form.is_repeat_job, form.related_job_search]);

  const openCreate = () => {
    setForm({
      customerId: '',
      vehicleId: '',
      customerSearch: '',
      vehicleSearch: '',
      tasks: [],
      description: '',
      notes: '',
      order_number: '',
      due_date: '',
      odometer_in: '',
      fuel_in: '',
      valuables_in_vehicle: '',
      valuables_checks: {},
      valuables_notes: '',
      is_repeat_job: false,
      repeat_reason: '',
      repeat_reason_notes: '',
      related_job_id: '',
      related_job_search: '',
      related_job_summary: '',
      related_job_status: '',
      newCustomer: { ...EMPTY_CUSTOMER },
      newVehicle: { ...EMPTY_VEHICLE },
    });
    setModal('create');
  };

  const addTask = () => setForm((f) => ({ ...f, tasks: [...f.tasks, ''] }));
  const updateTask = (i, value) => setForm((f) => ({ ...f, tasks: f.tasks.map((t, j) => (j === i ? value : t)) }));
  const removeTask = (i) => setForm((f) => ({ ...f, tasks: f.tasks.filter((_, j) => j !== i) }));

  const customerSearchLower = (form.customerSearch || '').toLowerCase().trim();
  const filteredCustomers = customerSearchLower
    ? customers.filter(
        (c) =>
          (c.name || '').toLowerCase().includes(customerSearchLower) ||
          (c.email || '').toLowerCase().includes(customerSearchLower) ||
          (c.phone || '').toLowerCase().includes(customerSearchLower)
      )
    : customers;

  const vehicleSearchLower = (form.vehicleSearch || '').toLowerCase().trim();
  const filteredVehicles = vehicleSearchLower
    ? vehicles.filter(
        (v) =>
          (v.registration || '').toLowerCase().includes(vehicleSearchLower) ||
          (v.make || '').toLowerCase().includes(vehicleSearchLower) ||
          (v.model || '').toLowerCase().includes(vehicleSearchLower) ||
          (v.customer_name || '').toLowerCase().includes(vehicleSearchLower)
      )
    : vehicles;

  const isNewCustomer = form.customerId === ADD_NEW;
  const isNewVehicle = form.vehicleId === ADD_NEW;

  const submit = async (e) => {
    e.preventDefault();
    try {
      if ((form.description || '').trim().length > JOB_DESCRIPTION_MAX_LEN) {
        return alert(`Job description must be ${JOB_DESCRIPTION_MAX_LEN} characters or fewer.`);
      }
      let customerId;
      let vehicleId;

      if (form.is_repeat_job) {
        const rid = Number(form.related_job_id);
        if (!Number.isFinite(rid) || rid <= 0) return alert('Select the previous workshop job this repeat job relates to.');
        if (!form.repeat_reason) return alert('Choose why the car has come back.');
        if (form.repeat_reason === 'other' && !form.repeat_reason_notes.trim()) return alert('Add a short note saying what happened.');
        customerId = Number(form.customerId) || null;
        vehicleId = Number(form.vehicleId) || null;
        if (!vehicleId) return alert('Select a previous job — vehicle could not be determined.');
        if (!customerId) return alert('That job has no bill-to customer on file. Open the original job and set a customer, or create this repeat job without the repeat option.');
        if (form.related_job_status === 'completed') {
          const oi = form.odometer_in !== '' && form.odometer_in != null ? Number(form.odometer_in) : NaN;
          if (!Number.isFinite(oi) || oi < 0) {
            return alert('Enter mileage in (km) for this visit — the related job is already completed.');
          }
          if (!String(form.fuel_in || '').trim()) {
            return alert('Select fuel in for this visit — the related job is already completed.');
          }
          const hasVal =
            VALUABLE_ITEMS.some((item) => !!form.valuables_checks?.[item]) || String(form.valuables_notes || '').trim();
          if (!hasVal) {
            return alert('Record valuables for this visit (checklist and/or notes) — the related job is already completed.');
          }
        }
      } else {
        customerId = form.customerId === ADD_NEW ? null : Number(form.customerId) || null;
        if (isNewCustomer) {
          if (!form.newCustomer.name?.trim()) return alert('Customer name is required');
          const created = await api.customers.create(form.newCustomer);
          customerId = created.id;
        }
        if (!customerId) return alert('Select or add a customer (bill-to / who to invoice).');

        vehicleId = form.vehicleId === ADD_NEW ? null : Number(form.vehicleId) || null;
        if (isNewVehicle) {
          const created = await api.vehicles.create({ ...form.newVehicle, customer_id: null });
          vehicleId = created.id;
        }
        if (!vehicleId) return alert('Select or add a vehicle.');
      }

      const repeatSkipVehicleHandover = form.is_repeat_job && form.related_job_status === 'in_progress';
      const valuablesPayload = repeatSkipVehicleHandover
        ? ''
        : buildValuablesPayload(form.valuables_checks, form.valuables_notes);
      await api.jobs.create({
        vehicle_id: vehicleId,
        customer_id: customerId,
        description: form.description?.trim() || undefined,
        tasks: form.tasks.filter((t) => t && String(t).trim()),
        notes: form.notes,
        order_number: form.order_number?.trim() || undefined,
        due_date: form.due_date || undefined,
        odometer_in: repeatSkipVehicleHandover ? null : form.odometer_in ? Number(form.odometer_in) : null,
        fuel_in: repeatSkipVehicleHandover ? null : form.fuel_in || null,
        valuables_in_vehicle: repeatSkipVehicleHandover ? null : valuablesPayload || null,
        is_repeat_job: form.is_repeat_job || undefined,
        related_job_id: form.is_repeat_job ? Number(form.related_job_id) : undefined,
        repeat_reason: form.is_repeat_job ? form.repeat_reason : undefined,
        repeat_reason_notes: form.is_repeat_job ? form.repeat_reason_notes.trim() || undefined : undefined,
      });
      setModal(null);
      load();
      if (!form.is_repeat_job) {
        setVehicles((prev) => (isNewVehicle ? [...prev, { id: vehicleId, ...form.newVehicle }] : prev));
        setCustomers((prev) => (isNewCustomer ? [...prev, { id: customerId, ...form.newCustomer }] : prev));
      }
    } catch (err) {
      alert(err.message);
    }
  };

  const selectedCustomerName =
    form.customerId && form.customerId !== ADD_NEW
      ? customers.find((c) => String(c.id) === String(form.customerId))?.name ?? ''
      : form.customerId === ADD_NEW
        ? '➕ New customer'
        : '';

  const selectedVehicleLabel =
    form.vehicleId && form.vehicleId !== ADD_NEW
      ? (() => {
          const v = vehicles.find((v) => String(v.id) === String(form.vehicleId));
          return v ? [v.registration, v.make, v.model].filter(Boolean).join(' ') || `Vehicle #${v.id}` : '';
        })()
      : form.vehicleId === ADD_NEW
        ? '➕ New vehicle'
        : '';

  const customerInputValue = selectedCustomerName || form.customerSearch;
  const vehicleInputValue = selectedVehicleLabel || form.vehicleSearch;

  const relatedJobInputValue = form.related_job_summary || form.related_job_search;

  const showRepeatVehicleHandover =
    !form.is_repeat_job || (Boolean(form.related_job_id) && form.related_job_status !== 'in_progress');
  const repeatParentCompleted = form.is_repeat_job && form.related_job_status === 'completed';
  const searching = Boolean(String(q || '').trim());
  const filteringByStatus = Boolean(status) && status !== 'all';
  const viewingAllRecent = status === 'all';
  // Search always returns matching jobs of every status from the API. Do not strip
  // completed/cancelled here — that hid full customer history while "Open jobs" stayed selected.
  const activeJobs = filteringByStatus || viewingAllRecent || searching
    ? list
    : list.filter((j) => {
        const s = String(j.status);
        return s !== 'completed' && s !== 'cancelled';
      });
  const completedFromList = list.filter((j) => String(j.status) === 'completed');
  const cancelledFromList = list.filter((j) => String(j.status) === 'cancelled');
  const completedRows = filteringByStatus || viewingAllRecent || searching ? completedFromList : completedJobs;
  const cancelledRows = filteringByStatus || viewingAllRecent || searching ? cancelledFromList : cancelledJobs;
  const showHistorySections = !filteringByStatus && !viewingAllRecent && !searching;
  const completedInSearch = searching && !filteringByStatus ? completedFromList.length : 0;
  const cancelledInSearch = searching && !filteringByStatus ? cancelledFromList.length : 0;

  return (
    <>
      <h1 className="page-title">Jobs</h1>
      {isMechanic && (
        <p style={{ color: 'var(--text-muted)', marginTop: '-0.35rem', marginBottom: '1rem', maxWidth: '42rem' }}>
          You can open jobs that are <strong>in progress</strong> or <strong>vehicle released</strong> to view mileage and log test drives.
        </p>
      )}
      {!isMechanic && !searching && !status && (
        <p style={{ color: 'var(--text-muted)', marginTop: '-0.35rem', marginBottom: '1rem', maxWidth: '46rem' }}>
          Showing <strong>open workshop jobs</strong> only. MechanicDesk / completed history is not gone —
          choose <strong>Complete</strong> or <strong>All recent</strong> in the status filter, search by customer / job # / plate,
          or open <strong>Completed jobs</strong> below.
        </p>
      )}
      {!isMechanic && searching && !filteringByStatus && (
        <p style={{ color: 'var(--text-muted)', marginTop: '-0.35rem', marginBottom: '1rem', maxWidth: '46rem' }}>
          Search includes <strong>completed</strong> and cancelled history
          {completedInSearch || cancelledInSearch
            ? ` (${completedInSearch} complete${cancelledInSearch ? `, ${cancelledInSearch} cancelled` : ''} in these results)`
            : ''}
          . Narrow with the status filter if you only want open jobs.
        </p>
      )}
      <div className="search-bar">
        <input
          type="search"
          placeholder="Search customer, job #, plate, description (includes completed)…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="btn"
          style={{ width: 'auto' }}
          title={
            searching && !status
              ? 'While searching, the default includes completed history. Pick a status to narrow.'
              : undefined
          }
        >
          <option value="">{searching ? 'All matching (search)' : 'Open jobs'}</option>
          <option value="all">All recent</option>
          <option value="in_progress">In progress</option>
          <option value="vehicle_released">Vehicle released</option>
          <option value="completed">Complete</option>
          <option value="cancelled">Cancelled</option>
        </select>
        {!isMechanic && (
          <button type="button" className="btn primary" onClick={openCreate}>New job</button>
        )}
      </div>
      {loadError && (
        <div
          role="alert"
          style={{
            marginBottom: '1rem',
            padding: '0.75rem 1rem',
            borderRadius: 'var(--radius)',
            border: '1px solid var(--danger, #c44)',
            background: 'rgba(200, 60, 60, 0.12)',
            color: 'var(--text)',
          }}
        >
          {loadError}
        </div>
      )}
      <div className="card">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Job #</th>
                <th>Vehicle</th>
                <th>Customer</th>
                <th>Description</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={6}>Loading…</td></tr>}
              {!loading && !loadError && activeJobs.length === 0 && (
                <tr>
                  <td colSpan={6} className="empty">
                    {showHistorySections
                      ? 'No open jobs. Use status → Complete / All recent, search, or Completed jobs below for imported history.'
                      : viewingAllRecent
                        ? 'No recent jobs.'
                        : 'No jobs'}
                  </td>
                </tr>
              )}
              {!loading && activeJobs.map((j) => (
                <tr key={j.id}>
                  <td>
                    <strong>{j.job_number}</strong>
                    {Number(j.is_repeat_job) === 1 ? (
                      <span className="badge" style={{ marginLeft: '0.35rem', fontSize: '0.7rem', verticalAlign: 'middle' }}>
                        Repeat
                      </span>
                    ) : null}
                  </td>
                  <td>{[j.registration, j.make, j.model].filter(Boolean).join(' ') || '—'}</td>
                  <td>{j.customer_name}</td>
                  <td>{j.description || '—'}</td>
                  <td><span className={`badge ${j.status}`}>{jobStatusLabel(j.status)}</span></td>
                  <td>
                    <Link to={`/jobs/${j.id}`} className="btn">View</Link>
                  </td>
                </tr>
              ))}
              {!loading && !loadError && list.length >= JOBS_PAGE_SIZE && (
                <tr>
                  <td colSpan={6} style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                    Showing the {JOBS_PAGE_SIZE} most recent. Use search or the status filter for older jobs.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      {!loading && showHistorySections && (
        <div className="card" style={{ marginTop: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0 }}>Completed jobs</h3>
            <button
              type="button"
              className="btn"
              onClick={() => setShowCompletedJobs((v) => !v)}
            >
              {showCompletedJobs ? 'Hide history' : 'Show completed history'}
            </button>
          </div>
          {showCompletedJobs && (
            <div className="table-wrap" style={{ marginTop: '0.85rem' }}>
              <table>
                <thead>
                  <tr>
                    <th>Job #</th>
                    <th>Vehicle</th>
                    <th>Customer</th>
                    <th>Description</th>
                    <th>Status</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {loadingCompleted && (
                    <tr><td colSpan={6} className="empty">Loading…</td></tr>
                  )}
                  {!loadingCompleted && completedRows.length === 0 && (
                    <tr><td colSpan={6} className="empty">No completed jobs</td></tr>
                  )}
                  {!loadingCompleted && completedRows.map((j) => (
                    <tr key={j.id}>
                      <td>
                        <strong>{j.job_number}</strong>
                        {Number(j.is_repeat_job) === 1 ? (
                          <span className="badge" style={{ marginLeft: '0.35rem', fontSize: '0.7rem', verticalAlign: 'middle' }}>
                            Repeat
                          </span>
                        ) : null}
                      </td>
                      <td>{[j.registration, j.make, j.model].filter(Boolean).join(' ') || '—'}</td>
                      <td>{j.customer_name}</td>
                      <td>{j.description || '—'}</td>
                      <td><span className={`badge ${j.status}`}>{jobStatusLabel(j.status)}</span></td>
                      <td>
                        <Link to={`/jobs/${j.id}`} className="btn">View</Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!loadingCompleted && completedRows.length >= 200 && (
                <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginTop: '0.65rem' }}>
                  Showing the 200 most recent completed jobs. Use search or the status filter for older ones.
                </p>
              )}
            </div>
          )}
        </div>
      )}
      {!loading && showHistorySections && (
        <div className="card" style={{ marginTop: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0 }}>Cancelled jobs</h3>
            <button
              type="button"
              className="btn"
              onClick={() => setShowCancelledJobs((v) => !v)}
            >
              {showCancelledJobs ? 'Hide history' : 'Show cancelled history'}
            </button>
          </div>
          {showCancelledJobs && (
            <div className="table-wrap" style={{ marginTop: '0.85rem' }}>
              <table>
                <thead>
                  <tr>
                    <th>Job #</th>
                    <th>Vehicle</th>
                    <th>Customer</th>
                    <th>Description</th>
                    <th>Status</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {loadingCancelled && (
                    <tr><td colSpan={6} className="empty">Loading…</td></tr>
                  )}
                  {!loadingCancelled && cancelledRows.length === 0 && (
                    <tr><td colSpan={6} className="empty">No cancelled jobs</td></tr>
                  )}
                  {!loadingCancelled && cancelledRows.map((j) => (
                    <tr key={j.id}>
                      <td>
                        <strong>{j.job_number}</strong>
                        {Number(j.is_repeat_job) === 1 ? (
                          <span className="badge" style={{ marginLeft: '0.35rem', fontSize: '0.7rem', verticalAlign: 'middle' }}>
                            Repeat
                          </span>
                        ) : null}
                      </td>
                      <td>{[j.registration, j.make, j.model].filter(Boolean).join(' ') || '—'}</td>
                      <td>{j.customer_name}</td>
                      <td>{j.description || '—'}</td>
                      <td><span className={`badge ${j.status}`}>{jobStatusLabel(j.status)}</span></td>
                      <td>
                        <Link to={`/jobs/${j.id}`} className="btn">View</Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {modal === 'create' && (
        <div className="modal-overlay" onClick={() => setModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '560px' }}>
            <header>New job</header>
            <form className="body" onSubmit={submit}>
              <div className="form-group" style={{ marginBottom: '0.75rem' }}>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={!!form.is_repeat_job}
                    onChange={(e) => {
                      const on = e.target.checked;
                      setForm((f) =>
                        on
                          ? {
                              ...f,
                              is_repeat_job: true,
                              customerId: '',
                              vehicleId: '',
                              customerSearch: '',
                              vehicleSearch: '',
                              related_job_id: '',
                              related_job_search: '',
                              related_job_summary: '',
                              related_job_status: '',
                              newCustomer: { ...EMPTY_CUSTOMER },
                              newVehicle: { ...EMPTY_VEHICLE },
                            }
                          : {
                              ...f,
                              is_repeat_job: false,
                              related_job_id: '',
                              related_job_search: '',
                              related_job_summary: '',
                              related_job_status: '',
                              customerId: '',
                              vehicleId: '',
                              customerSearch: '',
                              vehicleSearch: '',
                              newCustomer: { ...EMPTY_CUSTOMER },
                              newVehicle: { ...EMPTY_VEHICLE },
                            },
                      );
                    }}
                    style={{ marginTop: '0.2rem' }}
                  />
                  <span>
                    <strong>Repeat job</strong> (goodwill rework — not billed to the customer)
                    <span style={{ display: 'block', fontSize: '0.82rem', color: 'var(--text-muted)', fontWeight: 400, marginTop: '0.35rem' }}>
                      When ticked, you only choose the <strong>previous workshop job</strong> — customer and vehicle are taken
                      from that job. No separate customer/vehicle step. Time logs and LPO/IPR still apply; reporting links repeat
                      costs to the job you pick.
                    </span>
                  </span>
                </label>
              </div>

              {form.is_repeat_job ? (
                <>
                <div className="form-group" style={{ position: 'relative' }}>
                  <label>Previous workshop job *</label>
                  <p style={{ margin: '0 0 0.5rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                    Search by job number, plate, or vehicle. This sets bill-to customer and vehicle for the new repeat job. Jobs
                    with <strong>Vehicle released</strong> cannot be chosen — the car must be in the workshop (set the original
                    job to <strong>In progress</strong> first).
                  </p>
                  <input
                    type="text"
                    placeholder="e.g. J1042 or registration…"
                    value={relatedJobInputValue}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        related_job_search: e.target.value,
                        related_job_id: '',
                        related_job_summary: '',
                        related_job_status: '',
                        customerId: '',
                        vehicleId: '',
                      })
                    }
                    onFocus={() => setRelatedJobOpen(true)}
                    onBlur={() => setTimeout(() => setRelatedJobOpen(false), 200)}
                    autoComplete="off"
                    required
                  />
                  {relatedJobOpen && (
                    <ul
                      style={{
                        position: 'absolute',
                        top: '100%',
                        left: 0,
                        right: 0,
                        margin: 0,
                        padding: 0,
                        listStyle: 'none',
                        maxHeight: '220px',
                        overflowY: 'auto',
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                        borderTop: 'none',
                        borderRadius: '0 0 var(--radius) var(--radius)',
                        zIndex: 10,
                        boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                      }}
                    >
                      {relatedJobOptions.length === 0 && (
                        <li style={{ padding: '0.5rem 0.75rem', color: 'var(--text-muted)' }}>No jobs match.</li>
                      )}
                      {relatedJobOptions.map((jrow) => {
                        const v = [jrow.registration, jrow.make, jrow.model].filter(Boolean).join(' ');
                        const cust = (jrow.customer_name || '').trim();
                        const blocked = String(jrow.status || '') === 'vehicle_released';
                        return (
                          <li
                            key={jrow.id}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              if (blocked) {
                                window.alert(
                                  'This job has status Vehicle released — the vehicle is not in the workshop. Open that job, set status to In progress, then select it here again.',
                                );
                                return;
                              }
                              const cid = jrow.customer_id != null && jrow.customer_id !== '' ? String(jrow.customer_id) : '';
                              const vid = jrow.vehicle_id != null && jrow.vehicle_id !== '' ? String(jrow.vehicle_id) : '';
                              const st = String(jrow.status || '');
                              setForm({
                                ...form,
                                related_job_id: String(jrow.id),
                                related_job_status: st,
                                related_job_search: '',
                                related_job_summary: `${jrow.job_number}${v ? ` · ${v}` : ''}${cust ? ` · ${cust}` : ''}`,
                                customerId: cid,
                                vehicleId: vid,
                                odometer_in: '',
                                fuel_in: '',
                                valuables_checks: {},
                                valuables_notes: '',
                              });
                              setRelatedJobOpen(false);
                            }}
                            style={{
                              padding: '0.5rem 0.75rem',
                              cursor: blocked ? 'not-allowed' : 'pointer',
                              borderBottom: '1px solid var(--border)',
                              opacity: blocked ? 0.5 : 1,
                            }}
                          >
                            <strong>{jrow.job_number}</strong>
                            <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginLeft: '0.35rem' }}>
                              {v || '—'}
                              {cust ? ` · ${cust}` : ''} · {jrow.status?.replace(/_/g, ' ') || '—'}
                              {blocked ? ' · not selectable' : ''}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {form.related_job_id && form.related_job_status === 'in_progress' && (
                    <p style={{ margin: '0.65rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                      Mileage in, fuel in, valuables, and test drives stay on the <strong>original in-progress job</strong>. You
                      do not re-enter them here.
                    </p>
                  )}
                </div>
                <div className="form-group">
                  <label>Why has the car come back? *</label>
                  <select
                    value={form.repeat_reason}
                    onChange={(e) => setForm({ ...form, repeat_reason: e.target.value })}
                    required
                  >
                    <option value="">— Choose a reason —</option>
                    {REPEAT_REASONS.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    style={{ marginTop: '0.4rem' }}
                    value={form.repeat_reason_notes}
                    onChange={(e) => setForm({ ...form, repeat_reason_notes: e.target.value })}
                    placeholder={form.repeat_reason === 'other' ? 'Say what happened *' : 'Note (optional), e.g. brake squeal after pad change'}
                    required={form.repeat_reason === 'other'}
                    maxLength={500}
                  />
                </div>
                </>
              ) : (
                <>
                  <div className="form-group" style={{ position: 'relative' }}>
                    <label>Vehicle *</label>
                    <input
                      type="text"
                      placeholder="Search or select vehicle (number plate, make, model)…"
                      value={vehicleInputValue}
                      onChange={(e) => setForm({ ...form, vehicleSearch: e.target.value, vehicleId: '' })}
                      onFocus={() => setVehicleOpen(true)}
                      onBlur={() => setTimeout(() => setVehicleOpen(false), 200)}
                      autoComplete="off"
                      required={!isNewVehicle && !form.vehicleId}
                    />
                    {vehicleOpen && (
                      <ul
                        style={{
                          position: 'absolute',
                          top: '100%',
                          left: 0,
                          right: 0,
                          margin: 0,
                          padding: 0,
                          listStyle: 'none',
                          maxHeight: '220px',
                          overflowY: 'auto',
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                          borderTop: 'none',
                          borderRadius: '0 0 var(--radius) var(--radius)',
                          zIndex: 10,
                          boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                        }}
                      >
                        {filteredVehicles.map((v) => (
                          <li
                            key={v.id}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setForm({ ...form, vehicleId: String(v.id), vehicleSearch: '' });
                              setVehicleOpen(false);
                            }}
                            style={{ padding: '0.5rem 0.75rem', cursor: 'pointer', borderBottom: '1px solid var(--border)' }}
                          >
                            {[v.registration, v.make, v.model].filter(Boolean).join(' ') || `Vehicle #${v.id}`}
                          </li>
                        ))}
                        <li
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setForm({ ...form, vehicleId: ADD_NEW, vehicleSearch: '' });
                            setVehicleOpen(false);
                          }}
                          style={{ padding: '0.5rem 0.75rem', cursor: 'pointer', fontWeight: 500 }}
                        >
                          ➕ Add new vehicle
                        </li>
                      </ul>
                    )}
                    {isNewVehicle && (
                      <div style={{ borderLeft: '3px solid var(--accent)', paddingLeft: '1rem', marginTop: '0.75rem' }}>
                        <div className="form-group">
                          <label>Registration (number plate)</label>
                          <input value={form.newVehicle.registration} onChange={(e) => setForm({ ...form, newVehicle: { ...form.newVehicle, registration: e.target.value } })} placeholder="e.g. KCA 123A" />
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                          <div className="form-group">
                            <label>Make</label>
                            <input value={form.newVehicle.make} onChange={(e) => setForm({ ...form, newVehicle: { ...form.newVehicle, make: e.target.value } })} placeholder="Make" />
                          </div>
                          <div className="form-group">
                            <label>Model</label>
                            <input value={form.newVehicle.model} onChange={(e) => setForm({ ...form, newVehicle: { ...form.newVehicle, model: e.target.value } })} placeholder="Model" />
                          </div>
                        </div>
                        <div className="form-group">
                          <label>Year</label>
                          <input type="number" min="1900" max="2100" value={form.newVehicle.year || ''} onChange={(e) => setForm({ ...form, newVehicle: { ...form.newVehicle, year: e.target.value } })} placeholder="Year" />
                        </div>
                        <div className="form-group">
                          <label>VIN</label>
                          <input value={form.newVehicle.vin} onChange={(e) => setForm({ ...form, newVehicle: { ...form.newVehicle, vin: e.target.value } })} placeholder="VIN (optional)" />
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="form-group" style={{ position: 'relative' }}>
                    <label>Customer (bill-to) *</label>
                    <input
                      type="text"
                      placeholder="Search or select customer…"
                      value={customerInputValue}
                      onChange={(e) => setForm({ ...form, customerSearch: e.target.value, customerId: '' })}
                      onFocus={() => setCustomerOpen(true)}
                      onBlur={() => setTimeout(() => setCustomerOpen(false), 200)}
                      autoComplete="off"
                      required={!isNewCustomer && !form.customerId}
                    />
                    {customerOpen && (
                      <ul
                        style={{
                          position: 'absolute',
                          top: '100%',
                          left: 0,
                          right: 0,
                          margin: 0,
                          padding: 0,
                          listStyle: 'none',
                          maxHeight: '220px',
                          overflowY: 'auto',
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                          borderTop: 'none',
                          borderRadius: '0 0 var(--radius) var(--radius)',
                          zIndex: 10,
                          boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                        }}
                      >
                        {filteredCustomers.map((c) => (
                          <li
                            key={c.id}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setForm({ ...form, customerId: String(c.id), customerSearch: '' });
                              setCustomerOpen(false);
                            }}
                            style={{ padding: '0.5rem 0.75rem', cursor: 'pointer', borderBottom: '1px solid var(--border)' }}
                          >
                            {c.name}
                            {(c.phone || c.email) && (
                              <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginLeft: '0.5rem' }}>
                                {[c.phone, c.email].filter(Boolean).join(' · ')}
                              </span>
                            )}
                          </li>
                        ))}
                        <li
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setForm({ ...form, customerId: ADD_NEW, customerSearch: '' });
                            setCustomerOpen(false);
                          }}
                          style={{ padding: '0.5rem 0.75rem', cursor: 'pointer', fontWeight: 500 }}
                        >
                          ➕ Add new customer
                        </li>
                      </ul>
                    )}
                    {isNewCustomer && (
                      <div style={{ borderLeft: '3px solid var(--accent)', paddingLeft: '1rem', marginTop: '0.75rem' }}>
                        <div className="form-group">
                          <label>Name *</label>
                          <input
                            value={form.newCustomer.name}
                            onChange={(e) => setForm({ ...form, newCustomer: { ...form.newCustomer, name: e.target.value } })}
                            required
                            placeholder="Contact or customer name"
                          />
                        </div>
                        <div className="form-group">
                          <label>Company name</label>
                          <input
                            value={form.newCustomer.company_name}
                            onChange={(e) => setForm({ ...form, newCustomer: { ...form.newCustomer, company_name: e.target.value } })}
                            placeholder="For business customers"
                          />
                        </div>
                        <div className="form-group">
                          <label>Registration number</label>
                          <input
                            value={form.newCustomer.registration_number}
                            onChange={(e) => setForm({ ...form, newCustomer: { ...form.newCustomer, registration_number: e.target.value } })}
                            placeholder="Business registration / PIN"
                          />
                        </div>
                        <div className="form-group">
                          <label>Phone</label>
                          <input value={form.newCustomer.phone} onChange={(e) => setForm({ ...form, newCustomer: { ...form.newCustomer, phone: e.target.value } })} placeholder="Phone" />
                        </div>
                        <div className="form-group">
                          <label>Email</label>
                          <input type="email" value={form.newCustomer.email} onChange={(e) => setForm({ ...form, newCustomer: { ...form.newCustomer, email: e.target.value } })} placeholder="Email" />
                        </div>
                        <div className="form-group">
                          <label>Address</label>
                          <input value={form.newCustomer.address} onChange={(e) => setForm({ ...form, newCustomer: { ...form.newCustomer, address: e.target.value } })} placeholder="Address" />
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '1rem 0' }} />
              <strong style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>Job details</strong>
              {showRepeatVehicleHandover && repeatParentCompleted && (
                <p style={{ margin: '0.65rem 0 0.75rem', fontSize: '0.82rem', color: 'var(--text-muted)', lineHeight: 1.45 }}>
                  The related job is <strong>complete</strong> — record this visit&apos;s mileage, fuel, and valuables below.
                  After you create this job, <strong>test drives</strong> are logged on the job page once mileage in is saved.
                </p>
              )}
              {showRepeatVehicleHandover && (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1rem' }}>
                    <div className="form-group" style={{ margin: 0 }}>
                      <label>Mileage in (km){repeatParentCompleted ? ' *' : ''}</label>
                      <input
                        type="number"
                        min="0"
                        value={form.odometer_in}
                        onChange={(e) => setForm({ ...form, odometer_in: e.target.value })}
                        placeholder="At drop-off"
                        required={repeatParentCompleted}
                      />
                    </div>
                    <div className="form-group" style={{ margin: 0 }}>
                      <label>Fuel in{repeatParentCompleted ? ' *' : ''}</label>
                      <select value={form.fuel_in} onChange={(e) => setForm({ ...form, fuel_in: e.target.value })} required={repeatParentCompleted}>
                        {FUEL_OPTIONS.map((opt) => (
                          <option key={opt || 'blank'} value={opt}>{opt || '—'}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="form-group">
                    <label>Valuables left in vehicle{repeatParentCompleted ? ' *' : ''}</label>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
                        gap: '0.5rem 0.75rem',
                        marginBottom: '0.75rem',
                      }}
                    >
                      {VALUABLE_ITEMS.map((item) => (
                        <label key={item} style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                          <input
                            type="checkbox"
                            checked={!!form.valuables_checks?.[item]}
                            onChange={(e) =>
                              setForm((f) => ({
                                ...f,
                                valuables_checks: { ...(f.valuables_checks || {}), [item]: e.target.checked },
                              }))
                            }
                          />
                          {item}
                        </label>
                      ))}
                    </div>
                    <label style={{ display: 'block', marginBottom: '0.35rem', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                      Notes (custom items)
                    </label>
                    <textarea
                      value={form.valuables_notes}
                      onChange={(e) => setForm({ ...form, valuables_notes: e.target.value })}
                      placeholder="Optional — any other items worth noting"
                      rows={3}
                      style={{ width: '100%', resize: 'vertical' }}
                    />
                  </div>
                </>
              )}
              <div className="form-group">
                <label>Job description</label>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: '0.5rem' }}>
                  Brief summary of the work required.
                </p>
                <textarea
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  rows={2}
                  maxLength={JOB_DESCRIPTION_MAX_LEN}
                  placeholder="e.g. Investigate front suspension knocking and service brakes"
                />
                <p style={{ marginTop: '0.35rem', marginBottom: 0, fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  {(form.description || '').length}/{JOB_DESCRIPTION_MAX_LEN}
                </p>
              </div>
              <div className="form-group">
                <label>Tasks</label>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: '0.5rem' }}>What needs to be done (e.g. Check brakes, Respray car)</p>
                {form.tasks.map((task, i) => (
                  <div key={i} style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem', alignItems: 'center' }}>
                    <input
                      type="text"
                      value={task}
                      onChange={(e) => updateTask(i, e.target.value)}
                      placeholder="Task description"
                      style={{ flex: 1 }}
                    />
                    <button type="button" className="btn" onClick={() => removeTask(i)} title="Remove task">×</button>
                  </div>
                ))}
                <button type="button" className="btn" onClick={addTask}>+ Add task</button>
              </div>
              <div className="form-group">
                <label>Order number</label>
                <input
                  value={form.order_number}
                  onChange={(e) => setForm({ ...form, order_number: e.target.value })}
                  placeholder="Customer PO / order number (shown on invoice)"
                />
              </div>
              <div className="form-group">
                <label>Due date</label>
                <input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} />
              </div>
              <div className="form-group">
                <label>Notes</label>
                <textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} placeholder="Internal notes" />
              </div>
            </form>
            <footer>
              <button type="button" className="btn" onClick={() => setModal(null)}>Cancel</button>
              <button type="submit" className="btn primary" onClick={submit}>Create job</button>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}
