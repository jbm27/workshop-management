import { Fragment, useEffect, useState, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { api } from '../api';
import { REPEAT_REASONS, repeatReasonLabel } from '../utils/repeatReasons';
import RepeatResponsiblePicker from '../components/RepeatResponsiblePicker';
import JobInvoiceLpoIprPanel from '../components/JobInvoiceLpoIprPanel';
import JobAttachments from '../components/JobAttachments';
import InvoiceLineVatSelect from '../components/InvoiceLineVatSelect';
import StockItemSearchInput from '../components/StockItemSearchInput';
import PartPriceSuggestions, { estimateNote, EstimateTag, UsedOptionTag } from '../components/PartPriceSuggestions';
import CustomerSearchInput from '../components/CustomerSearchInput';
import { useAdmin } from '../auth/AdminContext';
import { formatStockItemLabel } from '../utils/stockItemLabel';
import {
  invoiceLineNet,
  invoiceVatLabel,
  computeInvoiceTotalsFromLines,
  vatFromFormData,
  vatFromElementIds,
  vatModeFromLine,
} from '../utils/invoiceLineVat';
import { enrichItemsWithSectionTotals, isHeaderLine } from '../utils/invoiceLineSections';
import InvoiceSectionHeaderRow from '../components/InvoiceSectionHeaderRow';
import InvoiceLineDragHandle from '../components/InvoiceLineDragHandle';
import { InvoiceLineSubtextView, InvoiceLineSubtextField } from '../components/InvoiceLineSubtext';
import { InvoiceLineDiscountField, InvoiceLineDiscountView, readLineDiscountPercent } from '../components/InvoiceLineDiscount';
import InvoiceDocumentDiscountPanel from '../components/InvoiceDocumentDiscountPanel';
import InvoiceTotalsSummary from '../components/InvoiceTotalsSummary';
import InvoiceDocumentNotesPanel from '../components/InvoiceDocumentNotesPanel';
import EditableDocumentNumber from '../components/EditableDocumentNumber';
import { LineProgressToggle, LineProgressSteps, JobProgressBar, VehicleTestedTick } from '../components/LineProgress';
import { isItemLine, isTrackableLine, LINE_PROGRESS_STAGES, formatStageDate } from '../utils/lineProgress';
import { useInvoiceLineDragReorder } from '../hooks/useInvoiceLineDragReorder';
import { testDriveComputedRows, handoverComputed, formatKmDelta, FUEL_LEVEL_OPTIONS } from '../utils/jobMileageFuel';
import {
  canUseJobBilling,
  canDownloadJobInvoicePdf,
  canSetVehicleReleased,
  isJobInvoiceFullyPaid,
  intakeHandoverBlockedMessage,
  invoicePdfBlockedMessage,
  vehicleReleasedBlockedMessage,
  vehicleReleasedBlockedReasons,
  completeJobBlockedMessage,
} from '../utils/jobCardRules';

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

const VALUABLE_ITEMS = ['Spare wheel', 'Wheel caps', 'Jack', 'Wheel spanner', 'Tool kit', '1st aid kit'];
const JOB_DESCRIPTION_MAX_LEN = 60;

const emptyStockLineDraft = () => ({ query: '', stockItemId: null, unitPrice: '', purchasePrice: '' });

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

/** Quote item approved in portal (DB may send 0/1, "0"/"1", or null). */
function isQuoteLineApproved(line) {
  return Number(line?.approved) === 1;
}

function isLabourLine(it) {
  return String(it?.type || '').toLowerCase() === 'labour';
}

function lineSaleRevenue(it) {
  return (Number(it.quantity) || 0) * (Number(it.unit_price) || 0);
}

/** Internal line cost: LPO + IPR net where lines exist; else purchase × qty (labour uses total cost on the line). */
function lineInternalCost(it) {
  const lpo = Number(it.lpo_allocated_cost) || 0;
  const ipr = Number(it.ipr_allocated_cost) || 0;
  if (lpo > 0 || ipr > 0) return lpo + ipr;
  return (Number(it.quantity) || 0) * (Number(it.purchase_price) || 0);
}

function marginPct(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return (numerator / denominator) * 100;
}

/** Job report from the job invoice only (ex-VAT subtotal vs internal costs). */
function computeJobReport(invoice) {
  if (!invoice || invoice.type !== 'invoice' || !Array.isArray(invoice.items)) return null;
  const items = invoice.items;
  let labourRevenue = 0;
  let labourCost = 0;
  let sparesRevenue = 0;
  let sparesCost = 0;
  for (const it of items) {
    const rev = lineSaleRevenue(it);
    const cost = lineInternalCost(it);
    if (isLabourLine(it)) {
      labourRevenue += rev;
      labourCost += cost;
    } else {
      sparesRevenue += rev;
      sparesCost += cost;
    }
  }
  const sumLineRevenue = items.reduce((s, it) => s + lineSaleRevenue(it), 0);
  const revenue = Number.isFinite(Number(invoice.subtotal)) ? Number(invoice.subtotal) : sumLineRevenue;
  const totalCost = labourCost + sparesCost;
  const profit = revenue - totalCost;
  return {
    revenue,
    totalCost,
    profit,
    profitMarginPct: marginPct(profit, revenue),
    labourMarginPct: marginPct(labourRevenue - labourCost, labourRevenue),
    sparesMarginPct: marginPct(sparesRevenue - sparesCost, sparesRevenue),
  };
}

function formatMarginPct(pctVal) {
  if (pctVal == null || Number.isNaN(pctVal)) return '—';
  return `${pctVal.toFixed(1)}%`;
}

/** Plain-text message for WhatsApp / SMS with customer portal link. */
function buildQuotePortalMessage({ customerName, quoteNumber, jobNumber, vehicleLabel, totalFormatted, portalUrl }) {
  const name = String(customerName || '').trim() || 'there';
  const lines = [
    `Hi ${name},`,
    '',
    `Your quote ${quoteNumber || '—'} is ready for job ${jobNumber || '—'}.`,
  ];
  if (vehicleLabel) lines.push(`Vehicle: ${vehicleLabel}`);
  lines.push(
    '',
    `Quoted total: ${totalFormatted}`,
    '',
    'Please open our customer portal to review the line items and approve anything you would like us to proceed with:',
    String(portalUrl || ''),
    '',
    'Thank you.',
  );
  return lines.join('\n');
}
const MESSAGE_TITLES = { booked: 'Booked in', quote: 'Quote ready', ready: 'Ready for collection' };

/** Kenyan number for wa.me: digits only, 07xx / 01xx -> 2547xx / 2541xx. Empty if unusable. */
function whatsappNumber(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('0')) d = `254${d.slice(1)}`;
  else if (d.length === 9 && /^[17]/.test(d)) d = `254${d}`;
  return d.length >= 11 ? d : '';
}

function whatsappLink(phone, text) {
  const n = whatsappNumber(phone);
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}

function buildBookedInMessage({ customerName, jobNumber, vehicleLabel, dueDate, portalUrl }) {
  const name = String(customerName || '').trim() || 'there';
  const lines = [
    `Hi ${name},`,
    '',
    `Thank you for bringing ${vehicleLabel ? `your ${vehicleLabel}` : 'your vehicle'} to Chequered Flag. It is booked in with us under job ${jobNumber || '—'}.`,
  ];
  if (dueDate) lines.push(`We expect it to be ready by ${dueDate}.`);
  lines.push(
    '',
    'You can follow its progress, approve quotes and see your invoice here:',
    String(portalUrl || ''),
  );
  lines.push('', 'Thank you.');
  return lines.join('\n');
}

function buildReadyMessage({ customerName, jobNumber, vehicleLabel, invoiceNumber, totalFormatted, balanceFormatted, hasBalance, portalUrl }) {
  const name = String(customerName || '').trim() || 'there';
  const lines = [
    `Hi ${name},`,
    '',
    `Good news: ${vehicleLabel ? `your ${vehicleLabel}` : 'your vehicle'} is ready for collection (job ${jobNumber || '—'}).`,
  ];
  if (invoiceNumber) {
    lines.push('', `Invoice ${invoiceNumber}: total ${totalFormatted}${hasBalance ? `, balance to pay ${balanceFormatted}` : ' (paid, thank you)'}.`);
  }
  lines.push(
    '',
    hasBalance
      ? 'You can view the invoice and pay by M-Pesa (till 211143) in your portal:'
      : 'Your invoice and job details are in your portal:',
    String(portalUrl || ''),
  );
  lines.push('', 'We are open Mon–Fri 8am–5pm and Sat 8am–1pm. Thank you.');
  return lines.join('\n');
}

/**
 * "Next service due" for the job's vehicle. Shown to the customer in the portal with a "Book it" button.
 * If left empty, the portal shows an estimate (last visit + 10,000 km / 6 months), labelled as such.
 */
function NextServiceEditor({ job, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [km, setKm] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const hasValue = job.next_service_km != null || !!job.next_service_date;
  const label = [
    job.next_service_km != null ? `${Number(job.next_service_km).toLocaleString()} km` : null,
    job.next_service_date
      ? new Date(`${job.next_service_date}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
      : null,
  ]
    .filter(Boolean)
    .join(' or ');

  const start = () => {
    const suggestKm = Number(job.odometer_out ?? job.odometer_in);
    setKm(job.next_service_km != null ? String(job.next_service_km) : Number.isFinite(suggestKm) && suggestKm > 0 ? String(suggestKm + 10000) : '');
    if (job.next_service_date) setDate(job.next_service_date);
    else {
      const d = new Date();
      d.setMonth(d.getMonth() + 6);
      setDate(d.toISOString().slice(0, 10));
    }
    setEditing(true);
  };
  const save = async (clear = false) => {
    try {
      setBusy(true);
      const row = await api.vehicles.update(job.vehicle_id, {
        next_service_km: clear ? null : km === '' ? null : Number(km),
        next_service_date: clear ? null : date || null,
      });
      onSaved?.(row);
      setEditing(false);
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="next-service-box">
      <div className="next-service-head">
        <strong>Next service due</strong>
        {!editing && (
          <button type="button" className="btn" style={{ padding: '0.2rem 0.6rem', fontSize: '0.8rem' }} onClick={start}>
            {hasValue ? 'Edit' : 'Set'}
          </button>
        )}
      </div>
      {!editing && (
        <div style={{ fontSize: '0.9rem', color: hasValue ? 'var(--text)' : 'var(--text-muted)' }}>
          {hasValue ? label : 'Not set (customer sees an estimate: +10,000 km / 6 months)'}
        </div>
      )}
      {editing && (
        <div className="next-service-form">
          <label>
            <span>At km</span>
            <input type="number" min="0" step="500" value={km} onChange={(e) => setKm(e.target.value)} />
          </label>
          <label>
            <span>Or by date</span>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn primary" disabled={busy} onClick={() => save(false)}>Save</button>
            {hasValue && (
              <button type="button" className="btn" disabled={busy} onClick={() => save(true)}>Clear</button>
            )}
            <button type="button" className="btn" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Quote line → invoice status for staff: awaiting approval, ready to move, or already on the invoice. */
function QuoteLineInvoiceStatus({ line, canMove, onMove, onAddUnapproved }) {
  const muted = { fontSize: '0.8rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' };
  if (!isQuoteLineApproved(line) && line.declined_at) {
    return <span style={{ ...muted, color: 'var(--danger)' }}>Declined by customer</span>;
  }
  if (!isQuoteLineApproved(line)) {
    if (!canMove || !onAddUnapproved) return <span style={muted}>Awaiting approval</span>;
    return (
      <button type="button" className="btn" onClick={() => onAddUnapproved(line)}>
        Add to invoice
      </button>
    );
  }
  if (line.moved_to_invoice_at) return <span style={{ ...muted, color: 'var(--success)' }}>Moved to invoice</span>;
  if (!canMove) return <span style={muted}>Approved · moves when invoice is created</span>;
  return (
    <button type="button" className="btn primary" onClick={onMove}>
      Move to invoice
    </button>
  );
}

/** Repeat job: why the car came back (required on new repeat jobs; older ones can be filled in here). */
function RepeatReasonEditor({ job, canEdit, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState(job.repeat_reason || '');
  const [notes, setNotes] = useState(job.repeat_reason_notes || '');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!reason) return alert('Choose a reason');
    if (reason === 'other' && !notes.trim()) return alert('Add a short note saying what happened');
    setBusy(true);
    try {
      onSaved(await api.jobs.setRepeatReason(job.id, reason, notes.trim()));
      setEditing(false);
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy(false);
    }
  };
  if (!editing) {
    return (
      <div className="repeat-reason">
        <span className="repeat-reason-label">Why it came back:</span>{' '}
        <strong className={job.repeat_reason ? undefined : 'repeat-reason-missing'}>{repeatReasonLabel(job.repeat_reason)}</strong>
        {job.repeat_reason_notes ? <span style={{ color: 'var(--text-muted)' }}> · {job.repeat_reason_notes}</span> : null}
        {canEdit && (
          <button
            type="button"
            className="btn"
            style={{ marginLeft: '0.6rem', padding: '0.15rem 0.6rem', fontSize: '0.82rem' }}
            onClick={() => {
              setReason(job.repeat_reason || '');
              setNotes(job.repeat_reason_notes || '');
              setEditing(true);
            }}
          >
            {job.repeat_reason ? 'Change' : 'Add reason'}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="repeat-reason repeat-reason-edit">
      <select value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} aria-label="Why the car came back">
        <option value="">— Choose a reason —</option>
        {REPEAT_REASONS.map((r) => (
          <option key={r.value} value={r.value}>
            {r.label}
          </option>
        ))}
      </select>
      <input
        type="text"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        placeholder={reason === 'other' ? 'Say what happened *' : 'Note (optional)'}
        maxLength={500}
        disabled={busy}
      />
      <button type="button" className="btn primary" onClick={save} disabled={busy}>
        Save
      </button>
      <button type="button" className="btn" onClick={() => setEditing(false)} disabled={busy}>
        Cancel
      </button>
    </div>
  );
}

function RepeatResponsibleEditor({ job, canEdit, onSaved }) {
  const [users, setUsers] = useState([]);
  const [busy, setBusy] = useState(false);
  const selected = (job.repeat_responsibles || []).map((u) => u.id);
  useEffect(() => {
    if (!canEdit) return undefined;
    api.admin.users
      .assignable()
      .then((rows) => setUsers(rows || []))
      .catch(() => setUsers([]));
    return undefined;
  }, [canEdit]);
  const save = async (ids) => {
    if (!ids.length) return alert('Choose at least one employee responsible for this repeat job.');
    setBusy(true);
    try {
      onSaved(await api.jobs.setRepeatResponsibles(job.id, ids));
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy(false);
    }
  };
  if (!canEdit) {
    return (
      <div className="repeat-reason" style={{ marginTop: '0.85rem' }}>
        <span className="repeat-reason-label">Responsible:</span>{' '}
        {selected.length
          ? (job.repeat_responsibles || []).map((u) => u.display_name || u.username).join(', ')
          : 'Not recorded'}
      </div>
    );
  }
  return (
    <div style={{ marginTop: '0.85rem' }}>
      <RepeatResponsiblePicker users={users} selectedIds={selected} onChange={save} disabled={busy} />
    </div>
  );
}

/** Original job: its repeat visits, and what is still open on each (blocks releasing / completing this job). */
function RepeatVisitsCard({ visits }) {
  if (!visits?.length) return null;
  const open = visits.filter((v) => v.status !== 'completed' && v.status !== 'cancelled' && (v.open_tasks || v.open_lpo_ipr));
  return (
    <div className="card repeat-visits-card">
      <h3 style={{ marginTop: 0 }}>Repeat visits for this job</h3>
      {open.length > 0 && (
        <p className="repeat-visits-warn">
          ⚠ This job can't be released or completed until its repeat visits are finished, because they follow this job's
          status.
        </p>
      )}
      <ul className="repeat-visits-list">
        {visits.map((v) => {
          const isOpen = v.status !== 'completed' && v.status !== 'cancelled';
          const bits = [];
          if (isOpen && v.open_tasks) bits.push(`${v.open_tasks} task${v.open_tasks === 1 ? '' : 's'} not done`);
          if (isOpen && v.open_lpo_ipr) bits.push(`${v.open_lpo_ipr} LPO/IPR not finalised`);
          return (
            <li key={v.id}>
              <Link to={`/jobs/${v.id}`}>
                <strong>{v.job_number}</strong>
              </Link>
              <span style={{ color: 'var(--text-muted)' }}> · {String(v.status || '').replace(/_/g, ' ')}</span>
              <span> · {repeatReasonLabel(v.repeat_reason)}</span>
              {v.repeat_reason_notes ? <span style={{ color: 'var(--text-muted)' }}> ({v.repeat_reason_notes})</span> : null}
              {bits.length > 0 ? (
                <span className="repeat-visit-open"> · {bits.join(', ')}</span>
              ) : isOpen ? (
                <span className="repeat-visit-done"> · ready</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Supervisors choose which mechanics work on this job. Mechanics can only log hours on jobs they're
 * assigned to while the job is In progress.
 */
function AssignedMechanicsEditor({ job, onSaved }) {
  const [mechanics, setMechanics] = useState(null);
  const [adding, setAdding] = useState('');
  const [externalName, setExternalName] = useState('');
  const [busy, setBusy] = useState(false);
  const assigned = job.assigned_mechanics || [];
  const external = job.external_mechanics || [];
  const editable = job.status !== 'completed' && job.status !== 'cancelled';
  useEffect(() => {
    api.admin.users
      .assignable()
      .then((rows) => setMechanics((rows || []).filter((u) => u.is_mechanic)))
      .catch(() => setMechanics([]));
  }, []);
  const save = async (ids) => {
    setBusy(true);
    try {
      onSaved(await api.jobs.setMechanics(job.id, ids));
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy(false);
    }
  };
  const available = (mechanics || []).filter((m) => !assigned.some((a) => a.id === m.id));
  const run = async (fn) => {
    setBusy(true);
    try {
      onSaved(await fn());
      return true;
    } catch (err) {
      alert(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const addExternal = async () => {
    const name = externalName.trim();
    if (!name) return alert("Enter the external mechanic's name");
    if (await run(() => api.jobs.addExternalMechanic(job.id, name))) {
      setExternalName('');
      setAdding('');
    }
  };
  return (
    <div className="assigned-mechanics">
      <div className="assigned-mechanics-label">Assigned mechanics</div>
      <div className="assigned-mechanics-chips">
        {assigned.length === 0 && external.length === 0 && (
          <span style={{ color: 'var(--text-muted)', fontSize: '0.88rem' }}>None yet</span>
        )}
        {assigned.map((m) => (
          <span key={m.id} className="assigned-mechanic-chip">
            {m.display_name || m.username}
            {editable && (
              <button
                type="button"
                aria-label={`Remove ${m.display_name || m.username}`}
                disabled={busy}
                onClick={() => save(assigned.filter((a) => a.id !== m.id).map((a) => a.id))}
              >
                ×
              </button>
            )}
          </span>
        ))}
        {external.map((m) => (
          <span key={`ext-${m.id}`} className="assigned-mechanic-chip assigned-mechanic-external">
            {m.name}
            <span className="external-tag">External</span>
            {editable && (
              <button
                type="button"
                aria-label={`Remove ${m.name}`}
                disabled={busy}
                onClick={() => run(() => api.jobs.removeExternalMechanic(job.id, m.id))}
              >
                ×
              </button>
            )}
          </span>
        ))}
      </div>
      {editable && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.4rem' }}>
          <select value={adding} onChange={(e) => setAdding(e.target.value)} disabled={busy} aria-label="Mechanic to assign">
            <option value="">— Add mechanic —</option>
            {available.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name || m.username}
              </option>
            ))}
            <option value="external">External mechanic…</option>
          </select>
          {adding === 'external' && (
            <input
              type="text"
              value={externalName}
              onChange={(e) => setExternalName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addExternal();
                }
              }}
              placeholder="External mechanic's name"
              maxLength={80}
              disabled={busy}
              autoFocus
              aria-label="External mechanic's name"
              style={{ flex: '1 1 180px', minWidth: 0 }}
            />
          )}
          <button
            type="button"
            className="btn"
            disabled={!adding || busy || (adding === 'external' && !externalName.trim())}
            onClick={async () => {
              if (adding === 'external') return addExternal();
              await save([...assigned.map((a) => a.id), Number(adding)]);
              setAdding('');
            }}
          >
            {adding === 'external' ? 'Add' : 'Assign'}
          </button>
        </div>
      )}
      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
        Mechanics can log hours on this job only while it's In progress. External mechanics are recorded by name only (no login).
      </div>
    </div>
  );
}

export default function JobDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [job, setJob] = useState(null);
  const [loading, setLoading] = useState(true);
  const [statusMenuKey, setStatusMenuKey] = useState(0);
  const [readings, setReadings] = useState({
    odometer_in: '',
    odometer_out: '',
    fuel_in: '',
    fuel_out: '',
    valuables_in_vehicle: '',
  });
  const [readingsDirty, setReadingsDirty] = useState(false);
  const [valuablesChecks, setValuablesChecks] = useState({});
  const [valuablesNotes, setValuablesNotes] = useState('');
  const [closeJobModal, setCloseJobModal] = useState(false);
  const [closeReadings, setCloseReadings] = useState({ odometer_out: '', fuel_out: '' });
  const [tasks, setTasks] = useState([]);
  const [tasksDirty, setTasksDirty] = useState(false);
  const [quote, setQuote] = useState(null);
  const [quoteLoading, setQuoteLoading] = useState(true);
  const [addQuoteItem, setAddQuoteItem] = useState(false);
  const [addQuoteHeader, setAddQuoteHeader] = useState(false);
  const [quoteHeaderTitle, setQuoteHeaderTitle] = useState('');
  const [editingItemId, setEditingItemId] = useState(null);
  /** Quote lines whose progress tracker is expanded (all start collapsed). */
  const [openProgressLines, setOpenProgressLines] = useState(() => new Set());
  const [progressSavingId, setProgressSavingId] = useState(null);
  const [vehicleTestedSaving, setVehicleTestedSaving] = useState(false);
  const [editingHeaderTitle, setEditingHeaderTitle] = useState('');
  const [invoice, setInvoice] = useState(null);
  const [invoiceLoading, setInvoiceLoading] = useState(true);
  const [addInvoiceItem, setAddInvoiceItem] = useState(false);
  const [addInvoiceHeader, setAddInvoiceHeader] = useState(false);
  const [invoiceHeaderTitle, setInvoiceHeaderTitle] = useState('');
  const [editingInvoiceItemId, setEditingInvoiceItemId] = useState(null);
  const [editingInvoiceHeaderTitle, setEditingInvoiceHeaderTitle] = useState('');
  const [quoteLineDraft, setQuoteLineDraft] = useState(emptyStockLineDraft);
  const [invoiceLineDraft, setInvoiceLineDraft] = useState(emptyStockLineDraft);
  const [quoteEditStock, setQuoteEditStock] = useState({ query: '', stockItemId: null });
  const [invoiceEditStock, setInvoiceEditStock] = useState({ query: '', stockItemId: null });
  const [testDriveOdo, setTestDriveOdo] = useState('');
  const [testDriveFuel, setTestDriveFuel] = useState('');
  const [testDriveNotes, setTestDriveNotes] = useState('');
  const [editingTdId, setEditingTdId] = useState(null);
  const [editTdNotes, setEditTdNotes] = useState('');
  const [testDriveBusy, setTestDriveBusy] = useState(false);
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [payNotes, setPayNotes] = useState('');
  const [addingPay, setAddingPay] = useState(false);
  /** null | { phase: 'loading' } | { phase: 'ready', message: string } | { phase: 'error', error: string } */
  const [sendQuoteModal, setSendQuoteModal] = useState(null);
  const [sendQuoteCopied, setSendQuoteCopied] = useState(false);
  const [editDetailsModalOpen, setEditDetailsModalOpen] = useState(false);
  const [editDetailsBusy, setEditDetailsBusy] = useState(false);
  const [editDetailsForm, setEditDetailsForm] = useState({ description: '', notes: '', order_number: '' });
  const [editCvModalOpen, setEditCvModalOpen] = useState(false);
  const [editCvBusy, setEditCvBusy] = useState(false);
  const [pickedJobCustomer, setPickedJobCustomer] = useState(null);
  const [vehicleForm, setVehicleForm] = useState({
    customer_id: '',
    registration: '',
    make: '',
    model: '',
    year: '',
    vin: '',
  });

  const { admin } = useAdmin();
  const isMechanic = Boolean(admin?.is_mechanic);
  const canLogTestDrives = Boolean(admin?.permissions?.can_log_test_drives);
  const canReopenCompletedJobs = Boolean(admin?.permissions?.can_reopen_completed_jobs);
  const canRecordInvoicePayments = admin?.permissions?.can_record_invoice_payments;

  useEffect(() => {
    if (!editingItemId || !quote?.items) return;
    const it = quote.items.find((x) => x.id === editingItemId);
    if (it && !isLabourLine(it)) {
      setQuoteEditStock({ query: it.description || '', stockItemId: it.stock_item_id || null });
    }
  }, [editingItemId, quote]);

  useEffect(() => {
    if (!editingInvoiceItemId || !invoice?.items) return;
    const it = invoice.items.find((x) => x.id === editingInvoiceItemId);
    if (it && !isLabourLine(it)) {
      setInvoiceEditStock({ query: it.description || '', stockItemId: it.stock_item_id || null });
    }
  }, [editingInvoiceItemId, invoice]);

  useEffect(() => {
    api.jobs.get(id).then((j) => {
      const parsedValuables = parseValuables(j.valuables_in_vehicle);
      const nextChecks = {};
      VALUABLE_ITEMS.forEach((item) => {
        nextChecks[item] = parsedValuables.selected.has(item);
      });
      setJob(j);
      setReadings({
        odometer_in: j.odometer_in ?? '',
        odometer_out: j.odometer_out ?? '',
        fuel_in: j.fuel_in ?? '',
        fuel_out: j.fuel_out ?? '',
        valuables_in_vehicle: j.valuables_in_vehicle ?? '',
      });
      setValuablesChecks(nextChecks);
      setValuablesNotes(parsedValuables.notes || '');
      setTasks((j.tasks || []).map((t) => ({
        description: t.description || (typeof t === 'string' ? t : ''),
        completed: !!t.completed,
      })));
    }).catch(() => setJob(null)).finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    if (!id || admin?.is_mechanic) {
      if (admin?.is_mechanic) {
        setQuote(null);
        setQuoteLoading(false);
      }
      return;
    }
    setQuoteLoading(true);
    api.invoices
      .list({ job_id: id, type: 'quote' })
      .then((list) => (list.length ? api.invoices.get(list[0].id) : null))
      .then(setQuote)
      .catch(() => setQuote(null))
      .finally(() => setQuoteLoading(false));
  }, [id, admin?.is_mechanic]);

  useEffect(() => {
    if (!id || admin?.is_mechanic) {
      if (admin?.is_mechanic) {
        setInvoice(null);
        setInvoiceLoading(false);
      }
      return;
    }
    setInvoiceLoading(true);
    api.invoices
      .list({ job_id: id, type: 'invoice' })
      .then((list) => (list.length ? api.invoices.get(list[0].id) : null))
      .then(setInvoice)
      .catch(() => setInvoice(null))
      .finally(() => setInvoiceLoading(false));
  }, [id, admin?.is_mechanic]);

  const updateStatus = async (newStatus) => {
    if (job.status === 'completed' && newStatus !== 'completed' && !canReopenCompletedJobs) {
      alert('You do not have permission to reopen a completed job.');
      setStatusMenuKey((k) => k + 1);
      return;
    }
    if (newStatus === 'vehicle_released') {
      if (readingsDirty) {
        alert('Save mileage out and fuel out in the Mileage & fuel section before the vehicle can be released.');
        setStatusMenuKey((k) => k + 1);
        return;
      }
      if (tasksDirty) {
        alert('Save job tasks before the vehicle can be released.');
        setStatusMenuKey((k) => k + 1);
        return;
      }
      if (!canSetVehicleReleased(job, undefined, undefined, tasks)) {
        alert(vehicleReleasedBlockedMessage(job, undefined, undefined, tasks));
        setStatusMenuKey((k) => k + 1);
        return;
      }
    }
    if (newStatus === 'completed') {
      if (!isJobInvoiceFullyPaid(job, invoiceWithTotals)) {
        alert(completeJobBlockedMessage(invoiceWithTotals, invoiceBalance));
        setStatusMenuKey((k) => k + 1);
        return;
      }
      setCloseReadings({ odometer_out: job.odometer_out ?? '', fuel_out: job.fuel_out ?? '' });
      setCloseJobModal(true);
      return;
    }
    try {
      await api.jobs.update(id, { status: newStatus, completed_at: null });
      const j = await api.jobs.get(id);
      setJob(j);
    } catch (err) {
      alert(err.message);
    }
  };

  const submitCloseJob = async () => {
    if (!isJobInvoiceFullyPaid(job, invoiceWithTotals)) {
      alert(completeJobBlockedMessage(invoiceWithTotals, invoiceBalance));
      return;
    }
    try {
      await api.jobs.update(id, {
        status: 'completed',
        completed_at: new Date().toISOString(),
        odometer_out: closeReadings.odometer_out ? Number(closeReadings.odometer_out) : null,
        fuel_out: closeReadings.fuel_out || null,
      });
      const j = await api.jobs.get(id);
      setJob(j);
      setReadings((r) => ({
        ...r,
        odometer_out: closeReadings.odometer_out,
        fuel_out: closeReadings.fuel_out,
      }));
      setCloseJobModal(false);
      void refreshJobCardRules();
    } catch (err) {
      alert(err.message);
    }
  };

  const submitTestDrive = async (e) => {
    e?.preventDefault?.();
    const odo = Number(testDriveOdo);
    if (!Number.isFinite(odo) || odo < 0) return alert('Enter mileage in (km) when the vehicle returns to the workshop');
    if (!testDriveFuel) return alert('Select fuel in on return');
    setTestDriveBusy(true);
    try {
      const j = await api.jobs.addTestDrive(id, { odometer: odo, fuel: testDriveFuel, notes: testDriveNotes });
      setJob(j);
      setTestDriveOdo('');
      setTestDriveFuel('');
      setTestDriveNotes('');
    } catch (err) {
      alert(err.message);
    } finally {
      setTestDriveBusy(false);
    }
  };

  /** Save the notes on an already-logged test drive. */
  const saveTestDriveNotes = async (tdId, notes) => {
    try {
      setTestDriveBusy(true);
      const j = await api.jobs.updateTestDrive(id, tdId, { notes });
      setJob(j);
      setEditingTdId(null);
    } catch (err) {
      alert(err.message);
    } finally {
      setTestDriveBusy(false);
    }
  };

  const addTask = () => { setTasks((t) => [...t, { description: '', completed: false }]); setTasksDirty(true); };
  const updateTask = (i, value) => {
    setTasks((t) => t.map((x, j) => (j === i ? { ...x, description: value } : x)));
    setTasksDirty(true);
  };
  const toggleTaskCompleted = (i) => {
    setTasks((t) => t.map((x, j) => (j === i ? { ...x, completed: !x.completed } : x)));
    setTasksDirty(true);
  };
  const removeTask = (i) => { setTasks((t) => t.filter((_, j) => j !== i)); setTasksDirty(true); };

  const saveTasks = async () => {
    const taskList = tasks
      .filter((t) => t && String(t.description).trim())
      .map((t) => ({ description: String(t.description).trim(), completed: !!t.completed }));
    try {
      const updated = await api.jobs.update(id, { tasks: taskList });
      setJob(updated);
      setTasks((updated.tasks || []).map((t) => ({
        description: t.description || (typeof t === 'string' ? t : ''),
        completed: !!t.completed,
      })));
      setTasksDirty(false);
    } catch (err) {
      alert(err.message);
    }
  };

  const saveReadings = async () => {
    const mileageInLocked =
      job.status === 'vehicle_released' || job.status === 'completed';
    const fuelInLocked = job.fuel_in != null && String(job.fuel_in).trim() !== '';
    const showVH =
      !Number(job.is_repeat_job) ||
      (job.repeat_parent_completed ?? String(job.related_job_status) === 'completed');
    try {
      if (!showVH) {
        setReadingsDirty(false);
        return;
      }
      const updated = await api.jobs.update(id, {
        odometer_in: mileageInLocked
          ? job.odometer_in
          : readings.odometer_in
            ? Number(readings.odometer_in)
            : null,
        odometer_out: readings.odometer_out ? Number(readings.odometer_out) : null,
        fuel_in: fuelInLocked ? job.fuel_in : readings.fuel_in || null,
        fuel_out: readings.fuel_out || null,
        valuables_in_vehicle: buildValuablesPayload(valuablesChecks, valuablesNotes) || null,
      });
      const parsedValuables = parseValuables(updated.valuables_in_vehicle);
      const nextChecks = {};
      VALUABLE_ITEMS.forEach((item) => {
        nextChecks[item] = parsedValuables.selected.has(item);
      });
      setJob(updated);
      void refreshJobCardRules();
      setReadings({
        odometer_in: updated.odometer_in ?? '',
        odometer_out: updated.odometer_out ?? '',
        fuel_in: updated.fuel_in ?? '',
        fuel_out: updated.fuel_out ?? '',
        valuables_in_vehicle: updated.valuables_in_vehicle ?? '',
      });
      setValuablesChecks(nextChecks);
      setValuablesNotes(parsedValuables.notes || '');
      setReadingsDirty(false);
    } catch (err) {
      alert(err.message);
    }
  };

  const refreshJobCardRules = useCallback(async () => {
    try {
      const j = await api.jobs.get(id);
      setJob(j);
    } catch {
      /* ignore */
    }
  }, [id]);

  const createQuote = async () => {
    if (!canUseJobBilling(job)) {
      alert(intakeHandoverBlockedMessage());
      return;
    }
    try {
      const q = await api.jobs.createQuote(id);
      setQuote(q);
    } catch (err) {
      alert(err.message);
    }
  };

  const createInvoice = async () => {
    if (!canUseJobBilling(job)) {
      alert(intakeHandoverBlockedMessage());
      return;
    }
    try {
      const inv = await api.jobs.createInvoice(id);
      setInvoice(inv);
    } catch (err) {
      alert(err.message);
    }
  };

  const submitQuoteItem = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const description = quoteLineDraft.query.trim();
    const quantity = Number(fd.get('quantity')) || 1;
    const unit_price = Number(quoteLineDraft.unitPrice || fd.get('unit_price')) || 0;
    if (!description) return alert('Item description is required');
    let vat;
    try {
      vat = vatFromFormData(fd);
    } catch (err) {
      return alert(err.message);
    }
    try {
      await api.invoices.addItem(quote.id, {
        description,
        quantity,
        unit_price,
        subtext: String(fd.get('subtext') || '').trim() || undefined,
        discount_percent: readLineDiscountPercent(null) || Number(fd.get('discount_percent')) || 0,
        stock_item_id: quoteLineDraft.stockItemId || undefined,
        type: quoteLineDraft.stockItemId ? 'part' : undefined,
        price_estimated: quoteLineDraft.estimated ? 1 : undefined,
        price_estimate_note: quoteLineDraft.estimated && quoteLineDraft.estimate ? estimateNote(quoteLineDraft.estimate) : undefined,
        used_price: Number(quoteLineDraft.usedPrice) > 0 ? Number(quoteLineDraft.usedPrice) : undefined,
        ...vat,
      });
      const inv = await api.invoices.get(quote.id);
      setQuote(inv);
      setAddQuoteItem(false);
      setQuoteLineDraft(emptyStockLineDraft());
      e.target.reset();
    } catch (err) {
      alert(err.message);
    }
  };

  const updateQuoteItem = async (itemId, data) => {
    try {
      await api.invoices.updateItem(quote.id, itemId, data);
      const inv = await api.invoices.get(quote.id);
      setQuote(inv);
      setEditingItemId(null);
    } catch (err) {
      alert(err.message);
    }
  };

  const toggleProgressLine = (itemId) =>
    setOpenProgressLines((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });

  /** "Vehicle tested" is one tick for the whole job, shown under the quote total. */
  const setVehicleTested = async (done) => {
    if (!done && !window.confirm('Untick "Vehicle tested"? The customer will see the vehicle as not tested yet.')) return;
    try {
      setVehicleTestedSaving(true);
      const row = await api.jobs.setVehicleTested(id, done);
      setJob((j) => (j ? { ...j, ...row } : j));
    } catch (err) {
      alert(err.message);
    } finally {
      setVehicleTestedSaving(false);
    }
  };

  const setInvoiceLineProgress = async (itemId, stage, done) => {
    if (!invoice) return;
    if (!done) {
      const label = LINE_PROGRESS_STAGES.find((s) => s.key === stage)?.label || stage;
      if (!window.confirm(`Untick "${label}" for this line? The customer will see it as not done.`)) return;
    }
    try {
      setProgressSavingId(itemId);
      const updated = await api.invoices.setItemProgress(invoice.id, itemId, stage, done);
      setInvoice((inv) =>
        inv ? { ...inv, items: inv.items.map((x) => (x.id === itemId ? { ...x, ...updated } : x)) } : inv,
      );
    } catch (err) {
      alert(err.message);
    } finally {
      setProgressSavingId(null);
    }
  };

  const removeQuoteItem = async (itemId) => {
    if (!confirm('Remove this line from the quote?')) return;
    try {
      await api.invoices.deleteItem(quote.id, itemId);
      setQuote((q) => ({ ...q, items: q.items.filter((i) => i.id !== itemId) }));
      const inv = await api.invoices.get(quote.id);
      setQuote(inv);
    } catch (err) {
      alert(err.message);
    }
  };

  const submitQuoteHeader = async (e) => {
    e.preventDefault();
    const title = quoteHeaderTitle.trim();
    if (!title) return alert('Header title is required');
    try {
      await api.invoices.addItem(quote.id, { description: title, type: 'header' });
      const inv = await api.invoices.get(quote.id);
      setQuote(inv);
      setAddQuoteHeader(false);
      setQuoteHeaderTitle('');
    } catch (err) {
      alert(err.message);
    }
  };

  const submitInvoiceHeader = async (e) => {
    e.preventDefault();
    if (!invoice) return;
    const title = invoiceHeaderTitle.trim();
    if (!title) return alert('Header title is required');
    try {
      await api.invoices.addItem(invoice.id, { description: title, type: 'header' });
      const inv = await api.invoices.get(invoice.id);
      setInvoice(inv);
      setAddInvoiceHeader(false);
      setInvoiceHeaderTitle('');
    } catch (err) {
      alert(err.message);
    }
  };

  const submitInvoiceItem = async (e) => {
    e.preventDefault();
    if (!invoice) return;
    const fd = new FormData(e.target);
    const description = invoiceLineDraft.query.trim();
    const quantity = Number(fd.get('quantity')) || 1;
    const purchase_price = Number(invoiceLineDraft.purchasePrice || fd.get('purchase_price')) || 0;
    const unit_price = Number(invoiceLineDraft.unitPrice || fd.get('unit_price')) || 0;
    if (!description) return alert('Item description is required');
    let vat;
    try {
      vat = vatFromFormData(fd);
    } catch (err) {
      return alert(err.message);
    }
    try {
      await api.invoices.addItem(invoice.id, {
        description,
        quantity,
        unit_price,
        purchase_price,
        subtext: String(fd.get('subtext') || '').trim() || undefined,
        discount_percent: readLineDiscountPercent(null) || Number(fd.get('discount_percent')) || 0,
        stock_item_id: invoiceLineDraft.stockItemId || undefined,
        type: invoiceLineDraft.stockItemId ? 'part' : undefined,
        ...vat,
      });
      const inv = await api.invoices.get(invoice.id);
      setInvoice(inv);
      setAddInvoiceItem(false);
      setInvoiceLineDraft(emptyStockLineDraft());
      e.target.reset();
    } catch (err) {
      alert(err.message);
    }
  };

  const updateInvoiceItem = async (itemId, data) => {
    if (!invoice) return;
    const row = invoice.items.find((x) => x.id === itemId);
    if (!row) return;
    try {
      await api.invoices.updateItem(invoice.id, itemId, data);
      const inv = await api.invoices.get(invoice.id);
      setInvoice(inv);
      setEditingInvoiceItemId(null);
    } catch (err) {
      alert(err.message);
    }
  };

  const removeInvoiceItem = async (itemId) => {
    if (!invoice) return;
    if (!confirm('Remove this line from the invoice?')) return;
    try {
      await api.invoices.deleteItem(invoice.id, itemId);
      const inv = await api.invoices.get(invoice.id);
      setInvoice(inv);
    } catch (err) {
      alert(err.message);
    }
  };

  const addQuoteLineToInvoice = async (line) => {
    if (!invoice) {
      alert('Create an invoice first (see Invoice section above).');
      return;
    }
    if (isHeaderLine(line)) {
      try {
        await api.invoices.addItem(invoice.id, { description: line.description, type: 'header' });
        const inv = await api.invoices.get(invoice.id);
        setInvoice(inv);
      } catch (err) {
        alert(err.message);
      }
      return;
    }
    if (String(line.type || '').toLowerCase() === 'labour') {
      alert('Labour is already on the job invoice and stays in sync with time logs; you do not need to copy it from the quote.');
      return;
    }
    try {
      await api.invoices.addItem(invoice.id, {
        description: line.description,
        quantity: line.quantity ?? 1,
        unit_price: line.unit_price ?? 0,
        stock_item_id: line.stock_item_id || undefined,
        type: line.stock_item_id ? 'part' : line.type,
        subtext: line.subtext || undefined,
        discount_percent: line.discount_percent || 0,
        vat_rate: line.vat_rate,
        vat_exempt: line.vat_exempt,
      });
      const inv = await api.invoices.get(invoice.id);
      setInvoice(inv);
    } catch (err) {
      alert(err.message);
    }
  };

  const refreshInvoice = async () => {
    if (!invoice?.id) return;
    const inv = await api.invoices.get(invoice.id);
    setInvoice(inv);
  };

  const [claimBusy, setClaimBusy] = useState(null);
  const [tipBusy, setTipBusy] = useState(null);
  const confirmTip = async (tip) => {
    const names = (job?.assigned_mechanics || []).map((m) => m.display_name || m.username);
    if (!names.length) return alert('Assign the mechanics who worked on this job first (Job details → Assigned mechanics), so the tip goes to them.');
    const entered = window.prompt(
      `Confirm tip ${tip.mpesa_code} after checking it on the M-Pesa statement.\nIt will be split equally between: ${names.join(', ')}.\n\nAmount received (KES):`,
      String(tip.amount),
    );
    if (entered == null) return;
    setTipBusy(tip.id);
    try {
      setJob(await api.jobs.confirmTip(job.id, tip.id, Number(entered)));
    } catch (err) {
      alert(err.message);
    } finally {
      setTipBusy(null);
    }
  };
  const rejectTip = async (tip) => {
    const reason = window.prompt(`Reject tip ${tip.mpesa_code}? The customer will see this reason:`, 'We could not find this payment on our M-Pesa statement.');
    if (reason == null) return;
    setTipBusy(tip.id);
    try {
      setJob(await api.jobs.rejectTip(job.id, tip.id, reason));
    } catch (err) {
      alert(err.message);
    } finally {
      setTipBusy(null);
    }
  };
  const confirmPortalClaim = async (claim) => {
    if (!invoice?.id || !canRecordInvoicePayments) return;
    const entered = window.prompt(
      `Confirm M-Pesa ${claim.mpesa_code} after checking it on the M-Pesa statement.\nAmount received (KES):`,
      String(claim.amount),
    );
    if (entered == null) return;
    const amount = Number(entered);
    if (!(amount > 0)) return alert('Enter a positive amount');
    setClaimBusy(claim.id);
    try {
      setInvoice(await api.invoices.confirmPaymentClaim(invoice.id, claim.id, amount));
    } catch (err) {
      alert(err.message);
    } finally {
      setClaimBusy(null);
    }
  };
  const rejectPortalClaim = async (claim) => {
    if (!invoice?.id || !canRecordInvoicePayments) return;
    const reason = window.prompt(
      `Reject M-Pesa ${claim.mpesa_code}? The customer will see this reason:`,
      'We could not find this payment on our M-Pesa statement.',
    );
    if (reason == null) return;
    setClaimBusy(claim.id);
    try {
      setInvoice(await api.invoices.rejectPaymentClaim(invoice.id, claim.id, reason));
    } catch (err) {
      alert(err.message);
    } finally {
      setClaimBusy(null);
    }
  };

  const addCustomerPayment = async (e) => {
    e.preventDefault();
    if (!invoice?.id) return;
    if (!canRecordInvoicePayments) return alert('You do not have permission to record payments');
    const amount = Number(payAmount);
    if (!amount || amount <= 0) return alert('Enter a positive amount');
    setAddingPay(true);
    try {
      const updated = await api.invoices.addPayment(invoice.id, {
        amount,
        paid_at: payDate ? `${payDate}T12:00:00` : undefined,
        notes: payNotes.trim() || undefined,
      });
      setInvoice(updated);
      setPayAmount('');
      setPayNotes('');
      setPayDate(new Date().toISOString().slice(0, 10));
    } catch (err) {
      alert(err.message);
    } finally {
      setAddingPay(false);
    }
  };

  const saveInvoiceDocumentDiscount = async (fields) => {
    if (!invoice) return;
    try {
      const updated = await api.invoices.update(invoice.id, fields);
      setInvoice(updated);
    } catch (err) {
      alert(err.message);
      throw err;
    }
  };

  const saveQuoteDocumentDiscount = async (fields) => {
    if (!quote) return;
    try {
      const updated = await api.invoices.update(quote.id, fields);
      setQuote(updated);
    } catch (err) {
      alert(err.message);
      throw err;
    }
  };

  const saveInvoiceNotes = async (fields) => {
    if (!invoice) return;
    try {
      const updated = await api.invoices.update(invoice.id, fields);
      setInvoice(updated);
    } catch (err) {
      alert(err.message);
      throw err;
    }
  };

  const saveQuoteNotes = async (fields) => {
    if (!quote) return;
    try {
      const updated = await api.invoices.update(quote.id, fields);
      setQuote(updated);
    } catch (err) {
      alert(err.message);
      throw err;
    }
  };

  const removeCustomerPayment = async (paymentId) => {
    if (!invoice?.id) return;
    if (!canRecordInvoicePayments) return alert('You do not have permission to remove payments');
    if (!confirm('Remove this payment record?')) return;
    try {
      await api.invoices.deletePayment(invoice.id, paymentId);
      await refreshInvoice();
    } catch (err) {
      alert(err.message);
    }
  };


  /** Server moves every approved, not-yet-moved quote line onto the job invoice (unapproved lines never move). */
  const moveApprovedQuoteLinesToInvoice = async () => {
    if (!invoice) {
      alert('Create an invoice first (see Invoice section above).');
      return;
    }
    try {
      const { moved } = await api.jobs.moveApprovedQuoteLines(id);
      const [inv, q] = await Promise.all([api.invoices.get(invoice.id), quote ? api.invoices.get(quote.id) : null]);
      setInvoice(inv);
      if (q) setQuote(q);
      if (!moved) alert('Nothing to move: only items the customer has approved on the quote can go to the invoice.');
    } catch (err) {
      alert(err.message);
    }
  };

  const copyQuoteToInvoice = async () => {
    if (!quote || !invoice) {
      alert('You need both a quote and an invoice to copy items.');
      return;
    }
    if (!quote.items || !quote.items.length) {
      alert('No items on the quote to copy.');
      return;
    }
    if (!confirm('Copy all quote items into the invoice? This will add them to any existing invoice lines.')) return;
    try {
      const toCopy = quote.items.filter((it) => String(it.type || '').toLowerCase() !== 'labour');
      for (const it of toCopy) {
        if (isHeaderLine(it)) {
          await api.invoices.addItem(invoice.id, { description: it.description, type: 'header' });
          continue;
        }
        await api.invoices.addItem(invoice.id, {
          description: it.description,
          quantity: it.quantity ?? 1,
          unit_price: it.unit_price ?? 0,
          stock_item_id: it.stock_item_id || undefined,
          type: it.stock_item_id ? 'part' : it.type,
          subtext: it.subtext || undefined,
          discount_percent: it.discount_percent || 0,
          vat_rate: it.vat_rate,
          vat_exempt: it.vat_exempt,
        });
      }
      const inv = await api.invoices.get(invoice.id);
      setInvoice(inv);
    } catch (err) {
      alert(err.message);
    }
  };

  const fuelOptions = ['', ...FUEL_LEVEL_OPTIONS];

  const formatKes = (n) => {
    const x = Number(n);
    if (Number.isNaN(x)) return '—';
    return `KES ${x.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  };

  const quoteTotals = quote
    ? computeInvoiceTotalsFromLines(quote.items || [], { discount_percent: quote.discount_percent })
    : null;
  const invoiceTotals = invoice
    ? computeInvoiceTotalsFromLines(invoice.items || [], { discount_percent: invoice.discount_percent })
    : null;
  const invoiceWithTotals =
    invoice && invoiceTotals
      ? {
          ...invoice,
          subtotal: invoiceTotals.subtotal,
          tax_amount: invoiceTotals.tax_amount,
          total: invoiceTotals.total,
        }
      : invoice;
  const invoicePaidTotal = invoice
    ? Number(
        invoice.amount_paid
        ?? (invoice.payments || []).reduce((s, p) => s + Number(p.amount || 0), 0),
      ) || 0
    : 0;
  const invoiceBalance =
    invoiceTotals != null ? Math.round((invoiceTotals.total - invoicePaidTotal) * 100) / 100 : null;

  /** Ready-written WhatsApp message with the portal link: kind = 'booked' | 'quote' | 'ready'. */
  const openMessageModal = async (kind) => {
    if (!job) return;
    if (kind === 'quote' && !quote) return;
    const cid = job.customer_id;
    if (cid == null || !Number(cid)) {
      alert('This job has no bill-to customer. Set the customer on the job before sending a portal message.');
      return;
    }
    setSendQuoteCopied(false);
    setSendQuoteModal({ phase: 'loading', kind });
    try {
      const link = await api.customers.portalLink(Number(cid));
      const portalUrl = link.portal_url;
      const vehicleLabel = [job.make, job.model].filter(Boolean).join(' ') + (job.registration ? ` (${job.registration})` : '');
      let message;
      if (kind === 'quote') {
        await api.jobs.recordQuotePrepared(id);
        message = buildQuotePortalMessage({
          customerName: job.customer_name,
          quoteNumber: quote.invoice_number,
          jobNumber: job.job_number,
          vehicleLabel: [job.registration, job.make, job.model].filter(Boolean).join(' '),
          totalFormatted: formatKes(quoteTotals?.total ?? quote.total),
          portalUrl,
        });
        api.jobs.get(id).then(setJob).catch(() => {});
      } else if (kind === 'ready') {
        const hasBalance = invoiceBalance != null && invoiceBalance > 0;
        message = buildReadyMessage({
          customerName: job.customer_name,
          jobNumber: job.job_number,
          vehicleLabel,
          invoiceNumber: invoice?.invoice_number,
          totalFormatted: formatKes(invoiceTotals?.total ?? invoice?.total ?? 0),
          balanceFormatted: formatKes(invoiceBalance ?? 0),
          hasBalance,
          portalUrl,
        });
      } else {
        message = buildBookedInMessage({
          customerName: job.customer_name,
          jobNumber: job.job_number,
          vehicleLabel,
          dueDate: job.due_date ? new Date(job.due_date).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' }) : null,
          portalUrl,
        });
      }
      setSendQuoteModal({ phase: 'ready', kind, message, phone: job.customer_phone || '' });
    } catch (e) {
      setSendQuoteModal({ phase: 'error', kind, error: String(e?.message || 'Could not generate portal link.') });
    }
  };
  const openSendQuoteModal = () => openMessageModal('quote');

  const copySendQuoteMessage = async () => {
    if (sendQuoteModal?.phase !== 'ready') return;
    try {
      await navigator.clipboard.writeText(sendQuoteModal.message);
      setSendQuoteCopied(true);
      window.setTimeout(() => setSendQuoteCopied(false), 2500);
    } catch {
      alert('Could not copy automatically. Select the text in the box and press Ctrl+C (Cmd+C on Mac).');
    }
  };

  const closeSendQuoteModal = () => {
    setSendQuoteModal(null);
    setSendQuoteCopied(false);
  };

  const saveJobNumber = async (job_number) => {
    const updated = await api.jobs.update(id, { job_number });
    setJob(updated);
  };

  const saveInvoiceNumber = async (invoice_number) => {
    if (!invoice) return;
    const updated = await api.invoices.update(invoice.id, { invoice_number });
    setInvoice((prev) => (prev ? { ...prev, ...updated } : prev));
  };

  const saveQuoteNumber = async (invoice_number) => {
    if (!quote) return;
    const updated = await api.invoices.update(quote.id, { invoice_number });
    setQuote((prev) => (prev ? { ...prev, ...updated } : prev));
  };

  const saveJobDetails = async () => {
    if (!job || editDetailsBusy) return;
    if ((editDetailsForm.description || '').trim().length > JOB_DESCRIPTION_MAX_LEN) {
      alert(`Job description must be ${JOB_DESCRIPTION_MAX_LEN} characters or fewer.`);
      return;
    }
    setEditDetailsBusy(true);
    try {
      const updated = await api.jobs.update(id, {
        description: editDetailsForm.description.trim() || null,
        notes: editDetailsForm.notes.trim() || null,
        order_number: editDetailsForm.order_number.trim() || null,
      });
      setJob(updated);
      void refreshJobCardRules();
      setEditDetailsModalOpen(false);
    } catch (err) {
      alert(String(err?.message || 'Could not save job details.'));
    } finally {
      setEditDetailsBusy(false);
    }
  };

  const openEditCustomerVehicle = async () => {
    if (!job || job.status === 'completed') return;
    setEditCvBusy(true);
    try {
      const vehicle = await api.vehicles.get(job.vehicle_id);
      setPickedJobCustomer(
        job.customer_id != null
          ? {
              id: job.customer_id,
              name: job.customer_name || '',
              company_name: job.customer_company_name || null,
            }
          : null,
      );
      setVehicleForm({
        customer_id: job.customer_id != null ? String(job.customer_id) : '',
        registration: vehicle?.registration || '',
        make: vehicle?.make || '',
        model: vehicle?.model || '',
        year: vehicle?.year != null ? String(vehicle.year) : '',
        vin: vehicle?.vin || '',
      });
      setEditCvModalOpen(true);
    } catch (err) {
      alert(String(err?.message || 'Could not load customer/vehicle details.'));
    } finally {
      setEditCvBusy(false);
    }
  };

  const saveCustomerVehicle = async () => {
    if (!job) return;
    const cid = Number(vehicleForm.customer_id);
    if (!Number.isFinite(cid) || cid <= 0) {
      alert('Select the bill-to customer.');
      return;
    }
    const reg = String(vehicleForm.registration || '').trim();
    const yearRaw = String(vehicleForm.year || '').trim();
    const parsedYear = yearRaw === '' ? null : Number(yearRaw);
    if (parsedYear != null && (!Number.isFinite(parsedYear) || parsedYear < 1900 || parsedYear > 2100)) {
      alert('Enter a valid vehicle year.');
      return;
    }
    if (!reg) {
      alert('Vehicle registration is required.');
      return;
    }
    setEditCvBusy(true);
    try {
      await api.vehicles.update(job.vehicle_id, {
        registration: reg,
        make: String(vehicleForm.make || '').trim() || null,
        model: String(vehicleForm.model || '').trim() || null,
        year: parsedYear,
        vin: String(vehicleForm.vin || '').trim() || null,
      });
      await api.jobs.update(id, { customer_id: cid });
      const refreshed = await api.jobs.get(id);
      setJob(refreshed);
      if (quote?.id) {
        const q = await api.invoices.get(quote.id);
        setQuote(q);
      }
      if (invoice?.id) {
        const inv = await api.invoices.get(invoice.id);
        setInvoice(inv);
      }
      setEditCvModalOpen(false);
    } catch (err) {
      alert(String(err?.message || 'Could not save customer/vehicle details.'));
    } finally {
      setEditCvBusy(false);
    }
  };

  const jobReport = !invoiceLoading && invoiceWithTotals ? computeJobReport(invoiceWithTotals) : null;

  const quoteLineDragDisabled =
    !quote || !!editingItemId || addQuoteItem || addQuoteHeader;
  const invoiceLineDragDisabled =
    !invoice || !!editingInvoiceItemId || addInvoiceItem || addInvoiceHeader;

  const persistQuoteReorder = useCallback(
    async (reordered) => {
      if (!quote?.id) return;
      setQuote((q) => (q ? { ...q, items: reordered } : q));
      try {
        const updated = await api.invoices.reorderItems(
          quote.id,
          reordered.map((i) => i.id),
        );
        setQuote(updated);
      } catch (err) {
        const refreshed = await api.invoices.get(quote.id);
        setQuote(refreshed);
        alert(err.message);
      }
    },
    [quote?.id],
  );

  const persistInvoiceReorder = useCallback(
    async (reordered) => {
      if (!invoice?.id) return;
      setInvoice((inv) => (inv ? { ...inv, items: reordered } : inv));
      try {
        const updated = await api.invoices.reorderItems(
          invoice.id,
          reordered.map((i) => i.id),
        );
        setInvoice(updated);
      } catch (err) {
        const refreshed = await api.invoices.get(invoice.id);
        setInvoice(refreshed);
        alert(err.message);
      }
    },
    [invoice?.id],
  );

  const quoteLineDrag = useInvoiceLineDragReorder({
    items: quote?.items || [],
    disabled: quoteLineDragDisabled,
    onReorder: persistQuoteReorder,
  });

  const invoiceLineDrag = useInvoiceLineDragReorder({
    items: invoice?.items || [],
    disabled: invoiceLineDragDisabled,
    onReorder: persistInvoiceReorder,
  });

  if (loading) return <div className="page-title">Loading…</div>;
  if (!job) return <div className="page-title">Job not found. <Link to="/jobs">Back to jobs</Link></div>;

  const isRepeatJob = Number(job.is_repeat_job) === 1;
  const relatedJobId = job.related_job_id != null ? Number(job.related_job_id) : null;
  const isStandaloneRepeat = Boolean(job.is_standalone_repeat) || (isRepeatJob && !relatedJobId);
  const showRepeatVisitHandover =
    !isRepeatJob ||
    isStandaloneRepeat ||
    (job.repeat_parent_completed ?? String(job.related_job_status) === 'completed');

  const testDrivesList = showRepeatVisitHandover ? job.test_drives || [] : [];
  const mileageInLocked =
    showRepeatVisitHandover &&
    (job.status === 'vehicle_released' || job.status === 'completed');
  const fuelInLocked = showRepeatVisitHandover && job.fuel_in != null && String(job.fuel_in).trim() !== '';
  const canAddTestDrive = showRepeatVisitHandover && job.odometer_in != null;
  const tdComputed = testDriveComputedRows(testDrivesList, job.odometer_in, job.fuel_in);
  const ho = showRepeatVisitHandover
    ? handoverComputed(
        testDrivesList,
        job.odometer_in,
        job.fuel_in,
        readings.odometer_out,
        readings.fuel_out,
      )
    : null;

  // Historic/imported jobs unlock via API intake_handover_complete; also treat an already-loaded
  // quote/invoice as unlocked so Invoice / Quote / LPO sections stay usable for MechanicDesk data.
  const billingUnlocked = canUseJobBilling(job) || Boolean(invoice) || Boolean(quote);
  const canInvoicePdf = canDownloadJobInvoicePdf(job);
  const billingLockMessage = intakeHandoverBlockedMessage();

  // Before the vehicle is released the invoice PDF still downloads, marked PROVISIONAL.
  const handleDownloadInvoicePdf = () => {
    api.invoices.downloadPDF(invoice.id);
  };

  const handleDownloadQuotePdf = () => {
    api.invoices.downloadPDF(quote.id);
  };

  const rowStyle = {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '0.35rem 0.65rem',
    marginBottom: '0.55rem',
    fontSize: '0.9rem',
    lineHeight: 1.45,
  };
  const inlineInp = { width: '5.25rem', padding: '0.2rem 0.35rem', fontSize: '0.9rem' };
  const inlineSel = { padding: '0.2rem 0.35rem', fontSize: '0.9rem', minWidth: '4.5rem' };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
        {isMechanic ? (
          <h1 className="page-title" style={{ margin: 0 }}>{job.job_number}</h1>
        ) : (
          <h1 className="page-title" style={{ margin: 0 }}>
            <EditableDocumentNumber
              value={job.job_number}
              onSave={saveJobNumber}
              hint="Must be unique — match your physical job card booklet if needed."
            />
          </h1>
        )}
        <Link to="/jobs" className="btn">← Jobs</Link>
        {!isMechanic && job.status === 'completed' ? (
          <button
            type="button"
            className="btn"
            onClick={() =>
              api.jobs.downloadJobSummaryPdf(job.id).catch((e) => alert(String(e?.message || 'Could not open PDF.')))
            }
          >
            Job summary PDF
          </button>
        ) : null}
        <span className={`badge ${job.status}`}>{jobStatusLabel(job.status)}</span>
        {!isMechanic && isRepeatJob && !showRepeatVisitHandover && (
          <span style={{ fontSize: '0.88rem', color: 'var(--text-muted)', maxWidth: '22rem' }}>
            Status matches{' '}
            {relatedJobId ? (
              <Link to={`/jobs/${relatedJobId}`}>{job.related_job_number || `Job #${relatedJobId}`}</Link>
            ) : (
              'the linked job'
            )}
            {' '}until that job is completed.
          </span>
        )}
        {!isMechanic && (!isRepeatJob || showRepeatVisitHandover) && (job.status !== 'completed' || canReopenCompletedJobs) && (
          <select
            key={`${job.id}-${job.status}-${statusMenuKey}`}
            aria-label="Change job status"
            defaultValue=""
            onChange={(e) => {
              const v = e.target.value;
              if (v) updateStatus(v);
              setStatusMenuKey((k) => k + 1);
            }}
            className="btn"
            style={{ width: 'auto' }}
          >
            <option value="">Change status…</option>
            {job.status === 'completed' ? (
              <>
                <option value="in_progress">Reopen — In progress</option>
                <option value="vehicle_released">Reopen — Vehicle released</option>
                <option value="cancelled">Cancelled</option>
              </>
            ) : (
              <>
                <option value="in_progress">In progress</option>
                <option value="vehicle_released">Vehicle released</option>
                <option value="completed">Complete</option>
                <option value="cancelled">Cancelled</option>
              </>
            )}
          </select>
        )}
      </div>

      {!isMechanic && job.status !== 'cancelled' && (() => {
        const hasQuoteLines = !!quote && (quote.items || []).some((it) => !isHeaderLine(it));
        const released = job.status === 'vehicle_released' || job.status === 'completed';
        const suggested = released ? 'ready' : hasQuoteLines && job.status === 'in_progress' ? 'quote' : 'booked';
        const btn = (kind, label, enabled, why) => (
          <button
            type="button"
            className={`btn msg-btn${suggested === kind && enabled ? ' primary' : ''}`}
            disabled={!enabled}
            title={enabled ? `Send the "${MESSAGE_TITLES[kind]}" message on WhatsApp` : why}
            onClick={() => void openMessageModal(kind)}
          >
            {label}
          </button>
        );
        return (
          <div className="msg-bar">
            <span className="msg-bar-label">Message customer on WhatsApp:</span>
            {btn('booked', 'Booked in', true)}
            {!isRepeatJob && btn('quote', 'Quote ready', hasQuoteLines && billingUnlocked, 'Add items to the quote first')}
            {btn('ready', 'Ready for collection', released, 'Set the job to Vehicle released first')}
          </div>
        );
      })()}

      {!isMechanic && !isRepeatJob && job.status !== 'completed' && job.status !== 'cancelled' && (() => {
        const releaseReasons =
          job.status !== 'vehicle_released'
            ? vehicleReleasedBlockedReasons(job, undefined, undefined, tasks)
            : [];
        const completeMsg =
          invoiceWithTotals && !isJobInvoiceFullyPaid(job, invoiceWithTotals) && Number(invoiceWithTotals.total) > 0
            ? completeJobBlockedMessage(invoiceWithTotals, invoiceBalance)
            : null;
        const parts = [...releaseReasons];
        if (completeMsg) parts.push(completeMsg);
        if (!parts.length) return null;
        return (
          <p style={{ margin: '0 0 1rem', fontSize: '0.85rem', color: 'var(--text-muted)', maxWidth: '48rem' }}>
            {parts.join(' ')}
          </p>
        );
      })()}

      {!isMechanic && sendQuoteModal && (
        <div className="modal-overlay" onClick={closeSendQuoteModal}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '520px' }}>
            <header>Message customer · {MESSAGE_TITLES[sendQuoteModal.kind] || 'Quote ready'}</header>
            <div className="body">
              {sendQuoteModal.phase === 'loading' && (
                <p style={{ margin: 0, color: 'var(--text-muted)' }}>Preparing message…</p>
              )}
              {sendQuoteModal.phase === 'error' && (
                <p style={{ margin: 0, color: 'var(--danger)' }}>{sendQuoteModal.error}</p>
              )}
              {sendQuoteModal.phase === 'ready' && (
                <>
                  <p style={{ fontSize: '0.9rem', marginTop: 0 }}>
                    To: <strong>{job.customer_company_name || job.customer_name || 'customer'}</strong>{' '}
                    {whatsappNumber(sendQuoteModal.phone) ? (
                      <span style={{ color: 'var(--text-muted)' }}>· {sendQuoteModal.phone}</span>
                    ) : (
                      <span style={{ color: '#b45309' }}>
                        · no mobile number on file. WhatsApp will ask you to choose the contact.
                      </span>
                    )}
                  </p>
                  <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', margin: '0 0 0.5rem' }}>
                    You can change the message before sending. It includes their portal link.
                  </p>
                  <textarea
                    value={sendQuoteModal.message}
                    onChange={(e) => setSendQuoteModal((m) => ({ ...m, message: e.target.value }))}
                    rows={14}
                    onFocus={(e) => e.target.select()}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      fontFamily: 'inherit',
                      fontSize: '0.88rem',
                      lineHeight: 1.45,
                      padding: '0.65rem',
                      borderRadius: 'var(--radius)',
                      border: '1px solid var(--border)',
                      resize: 'vertical',
                      minHeight: '12rem',
                    }}
                  />
                  {sendQuoteCopied ? (
                    <p style={{ margin: '0.5rem 0 0', fontSize: '0.85rem', color: '#15803d' }}>Copied to clipboard.</p>
                  ) : null}
                </>
              )}
            </div>
            <footer>
              {sendQuoteModal.phase === 'ready' ? (
                <>
                  <a
                    className="btn primary wa-btn"
                    href={whatsappLink(sendQuoteModal.phone, sendQuoteModal.message)}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => window.setTimeout(closeSendQuoteModal, 300)}
                  >
                    Open in WhatsApp
                  </a>
                  <button type="button" className="btn" onClick={() => void copySendQuoteMessage()}>
                    Copy text
                  </button>
                </>
              ) : null}
              <button type="button" className="btn" onClick={closeSendQuoteModal}>
                {sendQuoteModal.phase === 'loading' ? 'Cancel' : 'Close'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {!isMechanic && closeJobModal && (
        <div className="modal-overlay" onClick={() => { setCloseJobModal(false); setStatusMenuKey((k) => k + 1); }}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '400px' }}>
            <header>Close job – final readings</header>
            <div className="body">
              <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '1rem' }}>
                Enter mileage and fuel level when returning the vehicle (after testing).
              </p>
              {!isRepeatJob && invoiceWithTotals && !isJobInvoiceFullyPaid(job, invoiceWithTotals) && (
                <p style={{ color: 'var(--warning)', fontSize: '0.9rem', marginBottom: '1rem' }}>
                  {completeJobBlockedMessage(invoiceWithTotals, invoiceBalance)}
                </p>
              )}
              <div className="form-group">
                <label>Odometer out (km)</label>
                <input
                  type="number"
                  min="0"
                  value={closeReadings.odometer_out}
                  onChange={(e) => setCloseReadings((r) => ({ ...r, odometer_out: e.target.value }))}
                  placeholder="km"
                />
              </div>
              <div className="form-group">
                <label>Fuel out</label>
                <select
                  value={closeReadings.fuel_out}
                  onChange={(e) => setCloseReadings((r) => ({ ...r, fuel_out: e.target.value }))}
                >
                  {fuelOptions.map((opt) => (
                    <option key={opt || 'blank'} value={opt}>{opt || '—'}</option>
                  ))}
                </select>
              </div>
            </div>
            <footer>
              <button type="button" className="btn" onClick={() => { setCloseJobModal(false); setStatusMenuKey((k) => k + 1); }}>Cancel</button>
              <button type="button" className="btn primary" onClick={submitCloseJob}>Close job</button>
            </footer>
          </div>
        </div>
      )}

      {!isMechanic && editDetailsModalOpen && (
        <div className="modal-overlay" onClick={() => !editDetailsBusy && setEditDetailsModalOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '560px' }}>
            <header>Edit details</header>
            <div className="body">
              <div className="form-group">
                <label>Job description</label>
                <textarea
                  value={editDetailsForm.description}
                  onChange={(e) => setEditDetailsForm((s) => ({ ...s, description: e.target.value }))}
                  rows={3}
                  maxLength={JOB_DESCRIPTION_MAX_LEN}
                  placeholder="Brief summary of the work required"
                  style={{ width: '100%', resize: 'vertical' }}
                />
                <p style={{ marginTop: '0.35rem', marginBottom: 0, fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  {(editDetailsForm.description || '').length}/{JOB_DESCRIPTION_MAX_LEN}
                </p>
              </div>
              <div className="form-group">
                <label>Order number</label>
                <input
                  value={editDetailsForm.order_number}
                  onChange={(e) => setEditDetailsForm((s) => ({ ...s, order_number: e.target.value }))}
                  placeholder="Customer PO / order number (shown on invoice)"
                />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label>Internal notes</label>
                <textarea
                  value={editDetailsForm.notes}
                  onChange={(e) => setEditDetailsForm((s) => ({ ...s, notes: e.target.value }))}
                  rows={5}
                  placeholder="Internal workshop notes"
                  style={{ width: '100%', resize: 'vertical' }}
                />
              </div>
            </div>
            <footer>
              <button type="button" className="btn" disabled={editDetailsBusy} onClick={() => setEditDetailsModalOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn primary" disabled={editDetailsBusy} onClick={saveJobDetails}>
                {editDetailsBusy ? 'Saving…' : 'Save'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {!isMechanic && editCvModalOpen && (
        <div className="modal-overlay" onClick={() => !editCvBusy && setEditCvModalOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '560px' }}>
            <header>Edit customer &amp; vehicle</header>
            <div className="body">
              <div className="form-group">
                <label>Bill-to customer *</label>
                <CustomerSearchInput
                  selectedCustomer={pickedJobCustomer}
                  required
                  placeholder="Search name, company, phone, or email…"
                  onSelect={(c) => {
                    setPickedJobCustomer(c);
                    setVehicleForm((s) => ({ ...s, customer_id: c ? String(c.id) : '' }));
                  }}
                />
              </div>
              <div className="grid-2">
                <div className="form-group">
                  <label>Registration *</label>
                  <input
                    value={vehicleForm.registration}
                    onChange={(e) => setVehicleForm((s) => ({ ...s, registration: e.target.value }))}
                  />
                </div>
                <div className="form-group">
                  <label>Year</label>
                  <input
                    type="number"
                    min="1900"
                    max="2100"
                    value={vehicleForm.year}
                    onChange={(e) => setVehicleForm((s) => ({ ...s, year: e.target.value }))}
                  />
                </div>
                <div className="form-group">
                  <label>Make</label>
                  <input
                    value={vehicleForm.make}
                    onChange={(e) => setVehicleForm((s) => ({ ...s, make: e.target.value }))}
                  />
                </div>
                <div className="form-group">
                  <label>Model</label>
                  <input
                    value={vehicleForm.model}
                    onChange={(e) => setVehicleForm((s) => ({ ...s, model: e.target.value }))}
                  />
                </div>
              </div>
              <div className="form-group">
                <label>VIN</label>
                <input
                  value={vehicleForm.vin}
                  onChange={(e) => setVehicleForm((s) => ({ ...s, vin: e.target.value }))}
                />
              </div>
              <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                This updates the selected customer for this job and keeps linked quote/invoice bill-to details in sync.
              </p>
            </div>
            <footer>
              <button type="button" className="btn" disabled={editCvBusy} onClick={() => setEditCvModalOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn primary" disabled={editCvBusy} onClick={saveCustomerVehicle}>
                {editCvBusy ? 'Saving…' : 'Save changes'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {!isMechanic ? (
        <div className="grid-2">
          <div className="card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <h3 style={{ marginTop: 0, marginBottom: 0 }}>Vehicle & customer</h3>
              {job.status !== 'completed' && (
                <button type="button" className="btn" onClick={() => void openEditCustomerVehicle()} disabled={editCvBusy}>
                  {editCvBusy ? 'Loading…' : 'Edit'}
                </button>
              )}
            </div>
            <p>
              <strong>{[job.registration, job.make, job.model].filter(Boolean).join(' ')}</strong>
              {!isMechanic && job.vehicle_id && (
                <Link to={`/vehicles/${job.vehicle_id}/history`} style={{ marginLeft: '0.5rem', fontSize: '0.85rem' }}>
                  Service history →
                </Link>
              )}
            </p>
            {job.vin && (
              <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>VIN: {job.vin}</p>
            )}
            {job.customer_company_name ? (
              <>
                <p><strong>{job.customer_company_name}</strong></p>
                {job.customer_name && (
                  <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>{job.customer_name}</p>
                )}
              </>
            ) : (
              <p>{job.customer_name}</p>
            )}
            {job.customer_registration_number && (
              <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>Reg: {job.customer_registration_number}</p>
            )}
            <p>{job.customer_phone || '—'}</p>
            <p>{job.customer_email || '—'}</p>
            <NextServiceEditor
              job={job}
              onSaved={(row) =>
                setJob((j) => (j ? { ...j, next_service_km: row.next_service_km, next_service_date: row.next_service_date } : j))
              }
            />
          </div>
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Job details</h3>
            <p style={{ margin: '0 0 0.5rem' }}>
              <strong>Description:</strong> {job.description || '—'}
            </p>
            <p><strong>Due:</strong> {job.due_date ? new Date(job.due_date).toLocaleDateString() : '—'}</p>
            {job.order_number && (
              <p><strong>Order no:</strong> {job.order_number}</p>
            )}
            <AssignedMechanicsEditor
              job={job}
              onSaved={(full) =>
                setJob((j) =>
                  j ? { ...j, assigned_mechanics: full.assigned_mechanics, external_mechanics: full.external_mechanics } : j,
                )
              }
            />
            <div
              style={{
                marginTop: '0.75rem',
                padding: '0.75rem',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius)',
                background: 'var(--bg)',
              }}
            >
              <p style={{ margin: '0 0 0.4rem', fontSize: '0.82rem', color: 'var(--text-muted)', fontWeight: 600 }}>
                Internal notes
              </p>
              <p style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{job.notes || '—'}</p>
            </div>
            <div
              style={{
                marginTop: '1rem',
                paddingTop: '1rem',
                borderTop: '1px solid var(--border)',
              }}
            >
              <h4 style={{ margin: '0 0 0.65rem', fontSize: '0.95rem' }}>Financial summary</h4>
              {isRepeatJob ? (
                <p style={{ margin: 0, fontSize: '0.88rem', color: 'var(--text-muted)' }}>
                  This repeat job is not billed on a customer quote or invoice. Internal spend is tracked under{' '}
                  <strong>LPO & IPR</strong> and <strong>Team time logs</strong>.{' '}
                  {relatedJobId ? (
                    <>
                      Linked job:{' '}
                      <Link to={`/jobs/${relatedJobId}`}>
                        <strong>{job.related_job_number || `Job #${relatedJobId}`}</strong>
                      </Link>
                      .
                    </>
                  ) : (
                    <>This is a standalone goodwill job.</>
                  )}
                </p>
              ) : (
                <>
                  <dl style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                      <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Quoted amount</dt>
                      <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>
                        {quoteLoading ? '…' : quoteTotals ? formatKes(quoteTotals.total) : '—'}
                      </dd>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                      <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Invoiced amount</dt>
                      <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>
                        {invoiceLoading ? '…' : invoiceTotals ? formatKes(invoiceTotals.total) : '—'}
                      </dd>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                      <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Amount paid</dt>
                      <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>
                        {invoiceLoading ? '…' : invoice ? formatKes(invoicePaidTotal) : '—'}
                      </dd>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                      <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Balance</dt>
                      <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>
                        {invoiceLoading ? '…' : invoice ? formatKes(invoiceBalance) : '—'}
                      </dd>
                    </div>
                  </dl>
                  {(quote || invoice) && (
                    <div style={{ margin: '0.75rem 0 0', fontSize: '0.85rem', display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                      {quote && (
                        <>
                          <Link to={`/invoices/${quote.id}`}>Open quote</Link>
                          {invoice ? <span style={{ color: 'var(--text-muted)' }}>·</span> : ''}
                        </>
                      )}
                      {invoice && <Link to={`/invoices/${invoice.id}`}>Open invoice</Link>}
                      {job.status !== 'completed' && (
                        <>
                          <span style={{ color: 'var(--text-muted)' }}>·</span>
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: '0.2rem 0.55rem', fontSize: '0.8rem' }}
                            onClick={() => {
                              setEditDetailsForm({
                                description: job.description || '',
                                notes: job.notes || '',
                                order_number: job.order_number || '',
                              });
                              setEditDetailsModalOpen(true);
                            }}
                          >
                            Edit details
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
          <div className="card">
            <h3 style={{ marginTop: 0 }}>{isRepeatJob ? 'Internal cost summary' : 'Job Report'}</h3>
            {!invoice && !invoiceLoading && (
              <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '0.9rem' }}>
                {isRepeatJob
                  ? 'Internal cost document should load automatically for repeat jobs. If this stays empty, refresh the page.'
                  : 'Create a job invoice to see revenue, costs, and margins (ex-VAT subtotal vs internal costs).'}
              </p>
            )}
            {invoiceLoading && <p style={{ margin: 0, color: 'var(--text-muted)' }}>Loading…</p>}
            {invoice && !invoiceLoading && !jobReport && (
              <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '0.9rem' }}>No invoice data for this job.</p>
            )}
            {jobReport && (
              <>
                <p style={{ margin: '0 0 0.75rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  Based on the job invoice (ex-VAT). Costs use LPO/IPR allocations where present; otherwise line purchase
                  estimates (labour from time logs × rate).
                </p>
                <dl style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  {!isStandaloneRepeat && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                      <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Revenue</dt>
                      <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>{formatKes(jobReport.revenue)}</dd>
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                    <dt style={{ margin: 0, color: 'var(--text-muted)' }}>{isStandaloneRepeat ? 'Repeat job cost' : 'Total cost'}</dt>
                    <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>{formatKes(jobReport.totalCost)}</dd>
                  </div>
                  {!isStandaloneRepeat && (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                        <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Profit</dt>
                        <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>{formatKes(jobReport.profit)}</dd>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                        <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Profit margin</dt>
                        <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>{formatMarginPct(jobReport.profitMarginPct)}</dd>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                        <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Labour margin</dt>
                        <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>{formatMarginPct(jobReport.labourMarginPct)}</dd>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                        <dt style={{ margin: 0, color: 'var(--text-muted)' }}>Spares margin</dt>
                        <dd style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>{formatMarginPct(jobReport.sparesMarginPct)}</dd>
                      </div>
                    </>
                  )}
                </dl>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Vehicle & job</h3>
          <p><strong>{[job.registration, job.make, job.model].filter(Boolean).join(' ')}</strong></p>
          {job.vin && <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>VIN: {job.vin}</p>}
          {job.customer_company_name ? (
            <>
              <p><strong>{job.customer_company_name}</strong></p>
              {job.customer_name && <p>{job.customer_name}</p>}
            </>
          ) : (
            <p>{job.customer_name}</p>
          )}
          <p><strong>Due:</strong> {job.due_date ? new Date(job.due_date).toLocaleDateString() : '—'}</p>
          {job.order_number && <p><strong>Order no:</strong> {job.order_number}</p>}
          {job.notes && <p style={{ marginTop: '0.5rem' }}><em>{job.notes}</em></p>}
          <p style={{ marginTop: '0.75rem', fontSize: '0.88rem', color: 'var(--text-muted)' }}>
            {isRepeatJob && !showRepeatVisitHandover ? (
              <>
                This repeat visit is tied to an open mother job — mileage, fuel, valuables, and test drives (including
                final mileage and fuel when the vehicle leaves) are recorded on{' '}
                {relatedJobId ? (
                  <Link to={`/jobs/${relatedJobId}`}>that job</Link>
                ) : (
                  'that job'
                )}
                .
              </>
            ) : (
              <>
                Mileage in / fuel in and valuables are maintained by office staff.
                {canLogTestDrives
                  ? ' You can log test drives once mileage in is set.'
                  : ' Test drives can only be logged if a manager enables that permission for your account and mileage in is set.'}
              </>
            )}
          </p>
        </div>
      )}

      <JobAttachments jobId={job.id} />

      {!isMechanic && (
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
          <h3 style={{ margin: 0 }}>Tasks</h3>
          <button
            type="button"
            className="btn"
            onClick={() => api.jobs.downloadTasksPdf(id).catch((err) => alert(err.message))}
          >
            Print tasks
          </button>
        </div>
        {tasks.length === 0 && !tasksDirty && <p style={{ color: 'var(--text-muted)' }}>No tasks yet.</p>}
        {tasks.map((task, i) => (
          <div key={i} style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={!!task.completed}
              onChange={() => toggleTaskCompleted(i)}
            />
            <span style={{ color: 'var(--text-muted)', minWidth: '1.5rem' }}>{i + 1}.</span>
            <input
              type="text"
              value={task.description}
              onChange={(e) => updateTask(i, e.target.value)}
              placeholder="Task description"
              style={{ flex: 1 }}
            />
            <button type="button" className="btn" onClick={() => removeTask(i)} title="Remove task">×</button>
          </div>
        ))}
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.5rem' }}>
          <button type="button" className="btn" onClick={addTask}>+ Add task</button>
          {tasksDirty && (
            <button type="button" className="btn primary" onClick={saveTasks}>Save tasks</button>
          )}
        </div>
      </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>
          {isRepeatJob && !showRepeatVisitHandover ? 'Vehicle readings' : 'Mileage & fuel'}
        </h3>
        {isRepeatJob && !showRepeatVisitHandover && (
          <p style={{ margin: 0, fontSize: '0.88rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
            While the original job is still open, all vehicle readings (mileage and fuel in and out, valuables, and test
            drives) are kept on that job and are completed when you close it.{' '}
            {relatedJobId ? (
              <>
                Open{' '}
                <Link to={`/jobs/${relatedJobId}`}>
                  <strong>{job.related_job_number || `Job #${relatedJobId}`}</strong>
                </Link>{' '}
                to view or edit them.
              </>
            ) : null}
          </p>
        )}
        {showRepeatVisitHandover ? (
        <div style={{ marginBottom: '0.75rem' }}>
              <div style={rowStyle}>
                <strong>Mileage in</strong>
                {mileageInLocked || isMechanic ? (
                  job.odometer_in != null ? (
                    <span>{Number(job.odometer_in).toLocaleString()} km</span>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>
                      {isMechanic && !mileageInLocked
                        ? 'Not set — office staff must save mileage in before test drives.'
                        : '—'}
                    </span>
                  )
                ) : (
                  <>
                    <input
                      type="number"
                      min="0"
                      value={readings.odometer_in}
                      onChange={(e) => { setReadings((r) => ({ ...r, odometer_in: e.target.value })); setReadingsDirty(true); }}
                      style={inlineInp}
                    />
                    km
                  </>
                )}
                ,
                <strong>Fuel in</strong>
                {fuelInLocked ? (
                  <span>{job.fuel_in}</span>
                ) : isMechanic ? (
                  <span style={{ color: 'var(--text-muted)' }}>Not set</span>
                ) : (
                  <select
                    value={readings.fuel_in}
                    onChange={(e) => { setReadings((r) => ({ ...r, fuel_in: e.target.value })); setReadingsDirty(true); }}
                    style={inlineSel}
                  >
                    {fuelOptions.map((opt) => (
                      <option key={opt || 'blank'} value={opt}>{opt || '—'}</option>
                    ))}
                  </select>
                )}
              </div>
              {tdComputed.map((row) => {
                const tdRow = testDrivesList[row.index];
                const who = tdRow?.logged_by_display_name || tdRow?.logged_by_username || '—';
                const editingNotes = editingTdId === row.id;
                return (
                  <div key={row.id} className="td-row">
                    <div style={{ ...rowStyle, marginBottom: 0 }}>
                      <strong>Test drive {row.index + 1}:</strong>
                      Mileage covered {formatKmDelta(row.covered)}, Fuel used {row.used}
                      <span style={{ color: 'var(--text-muted)' }}>
                        {' '}· back at {tdRow?.odometer != null ? `${Number(tdRow.odometer).toLocaleString()} km` : '—'}
                        {tdRow?.created_at ? ` · ${formatStageDate(tdRow.created_at)}` : ''} · Logged by {who}
                      </span>
                      {canLogTestDrives && !editingNotes && (
                        <button
                          type="button"
                          className="btn"
                          style={{ padding: '0.1rem 0.45rem', fontSize: '0.78rem' }}
                          onClick={() => {
                            setEditingTdId(row.id);
                            setEditTdNotes(tdRow?.notes || '');
                          }}
                        >
                          {tdRow?.notes ? 'Edit notes' : 'Add notes'}
                        </button>
                      )}
                    </div>
                    {!editingNotes && tdRow?.notes && <div className="td-notes">{tdRow.notes}</div>}
                    {editingNotes && (
                      <div className="td-notes-edit">
                        <textarea
                          rows={2}
                          value={editTdNotes}
                          onChange={(e) => setEditTdNotes(e.target.value)}
                          placeholder="What did the driver notice? e.g. slight pull left under braking, no noises over bumps"
                          maxLength={1000}
                        />
                        <div style={{ display: 'flex', gap: '0.35rem' }}>
                          <button type="button" className="btn primary" disabled={testDriveBusy} onClick={() => saveTestDriveNotes(row.id, editTdNotes)}>
                            Save notes
                          </button>
                          <button type="button" className="btn" onClick={() => setEditingTdId(null)}>Cancel</button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              {canAddTestDrive && job.status !== 'completed' && canLogTestDrives && (
                <div style={rowStyle}>
                  <strong>Add test drive:</strong>
                  Mileage in
                  <input
                    type="number"
                    min="0"
                    value={testDriveOdo}
                    onChange={(e) => setTestDriveOdo(e.target.value)}
                    style={inlineInp}
                  />
                  km,
                  Fuel in
                  <select
                    value={testDriveFuel}
                    onChange={(e) => setTestDriveFuel(e.target.value)}
                    style={inlineSel}
                  >
                    <option value="">—</option>
                    {fuelOptions.filter(Boolean).map((opt) => (
                      <option key={opt} value={opt}>{opt}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={testDriveNotes}
                    onChange={(e) => setTestDriveNotes(e.target.value)}
                    placeholder="Notes (optional): what did the driver notice?"
                    maxLength={1000}
                    style={{ ...inlineInp, width: 'min(26rem, 100%)' }}
                  />
                  <button type="button" className="btn primary" onClick={submitTestDrive} disabled={testDriveBusy} style={{ padding: '0.2rem 0.5rem', fontSize: '0.85rem' }}>
                    {testDriveBusy ? '…' : 'Add'}
                  </button>
                </div>
              )}
              {canAddTestDrive && job.status !== 'completed' && !canLogTestDrives && (
                <p style={{ margin: '0.35rem 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                  You do not have permission to log test drives. A team manager can enable &quot;Log test drives on jobs&quot; (office)
                  or &quot;Can log test drives&quot; (mechanic) on your account in Team members.
                </p>
              )}
              <div style={rowStyle}>
                <strong>Mileage out</strong>
                {isMechanic ? (
                  <span>
                    {job.odometer_out != null ? `${Number(job.odometer_out).toLocaleString()} km` : '—'}
                  </span>
                ) : (
                  <input
                    type="number"
                    min="0"
                    value={readings.odometer_out}
                    onChange={(e) => { setReadings((r) => ({ ...r, odometer_out: e.target.value })); setReadingsDirty(true); }}
                    style={inlineInp}
                  />
                )}
                {!isMechanic ? ' km, ' : ', '}
                Mileage covered {formatKmDelta(ho.mileageCovered)},
                <strong>Fuel out</strong>
                {isMechanic ? (
                  <span>{job.fuel_out || '—'}</span>
                ) : (
                  <select
                    value={readings.fuel_out}
                    onChange={(e) => { setReadings((r) => ({ ...r, fuel_out: e.target.value })); setReadingsDirty(true); }}
                    style={inlineSel}
                  >
                    {fuelOptions.map((opt) => (
                      <option key={opt || 'blank'} value={opt}>{opt || '—'}</option>
                    ))}
                  </select>
                )}
                , Fuel used {ho.fuelUsed}
              </div>
        </div>
        ) : null}
        {!isMechanic && showRepeatVisitHandover && (
        <div
          className="form-group"
          style={{
            marginTop: '1.25rem',
            marginBottom: 0,
            padding: '1rem',
            background: 'var(--bg)',
            borderRadius: 'var(--radius)',
            border: '1px solid var(--border)',
          }}
        >
          <label style={{ fontWeight: 600 }}>Valuables left in vehicle</label>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', margin: '0.35rem 0 0.5rem' }}>
            Note anything the customer has left in the car (bags, electronics, cash, etc.).
          </p>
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
                  checked={!!valuablesChecks[item]}
                  onChange={(e) => {
                    setValuablesChecks((prev) => ({ ...prev, [item]: e.target.checked }));
                    setReadingsDirty(true);
                  }}
                />
                {item}
              </label>
            ))}
          </div>
          <label style={{ display: 'block', marginBottom: '0.35rem', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            Notes (custom items)
          </label>
          <textarea
            value={valuablesNotes}
            onChange={(e) => {
              setValuablesNotes(e.target.value);
              setReadingsDirty(true);
            }}
            placeholder="e.g. Laptop in boot, sunglasses in glovebox"
            rows={4}
            style={{ width: '100%', resize: 'vertical', minHeight: '4.5rem' }}
          />
        </div>
        )}
        {readingsDirty && !isMechanic && (
          <div style={{ marginTop: '1rem' }}>
            <button type="button" className="btn primary" onClick={saveReadings}>
              Save readings
            </button>
          </div>
        )}
      </div>

      {!isMechanic && (
      <>
      {isRepeatJob && (
        <div className="card" style={{ borderLeft: '4px solid var(--accent)' }}>
          <h3 style={{ marginTop: 0 }}>Repeat job</h3>
          <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '0.9rem', lineHeight: 1.5 }}>
            Goodwill rework — not sold on a customer quote or invoice. Use <strong>LPO & IPR</strong> and <strong>time logs</strong>{' '}
            to record real costs.{' '}
            {relatedJobId ? (
              <>
                Relates to{' '}
                <Link to={`/jobs/${relatedJobId}`}>
                  <strong>{job.related_job_number || `Job #${relatedJobId}`}</strong>
                </Link>{' '}
                for job reports (margin impact on that job).
                {!showRepeatVisitHandover ? (
                  <>
                    {' '}
                    Vehicle readings (mileage and fuel in and out, valuables, and test drives) stay on that job until it is
                    completed.
                  </>
                ) : null}
              </>
            ) : (
              <>
                Standalone goodwill job — not tied to another workshop job. It appears as its own row on job reports,
                with no profit figures.
              </>
            )}
          </p>
          <RepeatReasonEditor
            key={`${job.repeat_reason || ''}|${job.repeat_reason_notes || ''}`}
            job={job}
            canEdit={!isMechanic}
            onSaved={(full) =>
              setJob((j) =>
                j ? { ...j, repeat_reason: full.repeat_reason, repeat_reason_notes: full.repeat_reason_notes, repeat_reason_label: full.repeat_reason_label } : j,
              )
            }
          />
          <RepeatResponsibleEditor
            job={job}
            canEdit={!isMechanic}
            onSaved={(full) =>
              setJob((j) => (j ? { ...j, repeat_responsibles: full.repeat_responsibles } : j))
            }
          />
        </div>
      )}
      {!isMechanic && !isRepeatJob && <RepeatVisitsCard visits={job.repeat_visits} />}
      {!isRepeatJob && (
      <>
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <h3 style={{ margin: 0 }}>Invoice</h3>
          {!invoiceLoading && !invoice && billingUnlocked && (
            <button type="button" className="btn primary" onClick={createInvoice}>Create invoice</button>
          )}
          {invoice && (
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
              {!isMechanic ? (
                <EditableDocumentNumber
                  value={invoice.invoice_number}
                  onSave={saveInvoiceNumber}
                  compact
                  hint="Must be unique — match your physical invoice booklet if needed."
                />
              ) : (
                <span style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>{invoice.invoice_number}</span>
              )}
              {billingUnlocked && quote && quote.items?.some((l) => isQuoteLineApproved(l) && !l.moved_to_invoice_at && isItemLine(l)) && (
                <button
                  type="button"
                  className="btn"
                  onClick={moveApprovedQuoteLinesToInvoice}
                  title="Move items the customer has approved on the quote onto this invoice"
                >
                  Move approved items
                </button>
              )}
              {invoice.items && invoice.items.length > 0 && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={handleDownloadInvoicePdf}
                  title={
                    !canInvoicePdf
                      ? 'The vehicle is not released yet, so the PDF is marked PROVISIONAL (amounts may still change).'
                      : undefined
                  }
                >
                  {canInvoicePdf ? 'Download PDF' : 'Download PDF (provisional)'}
                </button>
              )}
            </div>
          )}
        </div>
        {!billingUnlocked && !invoiceLoading && (
          <p style={{ margin: '0 0 1rem', color: 'var(--warning)', fontSize: '0.9rem' }}>{billingLockMessage}</p>
        )}
        {invoiceLoading && <p style={{ color: 'var(--text-muted)' }}>Loading…</p>}
        {!invoiceLoading && invoice && billingUnlocked && (
          <>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: '0 0 0.75rem' }}>
              <strong>Purchase</strong> (unit cost) can be an internal estimate. Use the <strong>LPO & IPR</strong> section
              below to allocate real supplier costs; several purchases can map to one invoice line. The{' '}
              <strong>Labour</strong> line is fixed at quantity 1: enter the labour <strong>sale (ex VAT)</strong> as the unit price;
              internal <strong>cost</strong> follows logged hours × the average labour cost rate (Team members).
              Choose VAT per sale line below. Link lines to <strong>store items</strong> via search — stock is deducted when the job is completed or the invoice is fully paid.
              Drag the <strong>⋮⋮</strong> handle to reorder lines and section headers.
            </p>
            {addInvoiceItem && (
              <form onSubmit={submitInvoiceItem} style={{ marginBottom: '1rem', padding: '1rem', background: 'var(--bg)', borderRadius: 'var(--radius)' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 80px 100px 100px 140px auto', gap: '0.5rem', alignItems: 'end', flexWrap: 'wrap' }}>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Store item / description</label>
                    <StockItemSearchInput
                      query={invoiceLineDraft.query}
                      onQueryChange={(q) => setInvoiceLineDraft((d) => ({ ...d, query: q, stockItemId: null }))}
                      selectedStockItemId={invoiceLineDraft.stockItemId}
                      onSelect={(item) =>
                        setInvoiceLineDraft({
                          query: formatStockItemLabel(item),
                          stockItemId: item.id,
                          unitPrice: item.sell_price != null ? String(item.sell_price) : '',
                          purchasePrice: item.cost_price != null ? String(item.cost_price) : '',
                        })
                      }
                      placeholder="Search store or type description…"
                      required
                    />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Qty</label>
                    <input type="number" name="quantity" min="1" step="1" defaultValue="1" />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Purchase (estimate)</label>
                    <input
                      type="number"
                      name="purchase_price"
                      min="0"
                      step="0.01"
                      value={invoiceLineDraft.purchasePrice}
                      onChange={(e) => setInvoiceLineDraft((d) => ({ ...d, purchasePrice: e.target.value }))}
                      placeholder="0"
                    />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Sale (ex VAT)</label>
                    <input
                      type="number"
                      name="unit_price"
                      min="0"
                      step="0.01"
                      required
                      value={invoiceLineDraft.unitPrice}
                      onChange={(e) => setInvoiceLineDraft((d) => ({ ...d, unitPrice: e.target.value }))}
                      placeholder="0"
                    />
                    <InvoiceLineDiscountField />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>VAT</label>
                    <InvoiceLineVatSelect />
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button type="submit" className="btn primary">Add</button>
                    <button type="button" className="btn" onClick={() => { setAddInvoiceItem(false); setInvoiceLineDraft(emptyStockLineDraft()); }}>Cancel</button>
                  </div>
                </div>
                <InvoiceLineSubtextField />
              </form>
            )}
            {addInvoiceHeader && (
              <form onSubmit={submitInvoiceHeader} style={{ marginBottom: '1rem', padding: '1rem', background: 'var(--bg)', borderRadius: 'var(--radius)' }}>
                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'end', flexWrap: 'wrap' }}>
                  <div className="form-group" style={{ margin: 0, flex: '1 1 200px' }}>
                    <label>Section header</label>
                    <input
                      value={invoiceHeaderTitle}
                      onChange={(e) => setInvoiceHeaderTitle(e.target.value)}
                      placeholder="e.g. FOR CFL - JAN"
                      required
                    />
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button type="submit" className="btn primary">Add header</button>
                    <button type="button" className="btn" onClick={() => { setAddInvoiceHeader(false); setInvoiceHeaderTitle(''); }}>Cancel</button>
                  </div>
                </div>
              </form>
            )}
            {!addInvoiceItem && !addInvoiceHeader && (
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '1rem' }}>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setAddInvoiceItem(true)}
                >
                  + Item
                </button>
                <span style={{ color: 'var(--border)' }}>|</span>
                <button type="button" className="btn" onClick={() => setAddInvoiceHeader(true)}>
                  + Header
                </button>
              </div>
            )}
            <div style={{ marginBottom: '0.75rem' }}>
              <JobProgressBar items={invoice.items} tasks={job?.tasks} vehicleTested={!!job?.vehicle_tested_at} />
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style={{ width: '1.75rem' }} aria-label="Reorder" />
                    <th>Progress</th>
                    <th>Item</th>
                    <th>Qty</th>
                    <th>Purchase (unit cost)</th>
                    <th>Sale (ex VAT)</th>
                    <th>VAT</th>
                    <th>Line total (ex VAT)</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {(!invoice.items || invoice.items.length === 0) && (
                    <tr><td colSpan={9} className="empty">No invoice lines yet. Add items above.</td></tr>
                  )}
                  {enrichItemsWithSectionTotals(invoice.items).map((row) => {
                    if (row.kind === 'header') {
                      const it = row.item;
                      return (
                        <InvoiceSectionHeaderRow
                          key={it.id}
                          item={it}
                          sectionNet={row.sectionNet}
                          labelColSpan={6}
                          formatMoney={(n) => `KES ${Number(n).toLocaleString()}`}
                          editable
                          editing={editingInvoiceItemId === it.id}
                          editTitle={editingInvoiceHeaderTitle}
                          onEditTitleChange={setEditingInvoiceHeaderTitle}
                          onStartEdit={() => {
                            setEditingInvoiceItemId(it.id);
                            setEditingInvoiceHeaderTitle(it.description || '');
                          }}
                          onSave={() => {
                            const title = editingInvoiceHeaderTitle.trim();
                            if (!title) return alert('Header title is required');
                            updateInvoiceItem(it.id, { description: title });
                          }}
                          onCancel={() => {
                            setEditingInvoiceItemId(null);
                            setEditingInvoiceHeaderTitle('');
                          }}
                          onRemove={() => removeInvoiceItem(it.id)}
                          sortable={invoiceLineDrag.sortable}
                          dragHandle={
                            <InvoiceLineDragHandle
                              disabled={!invoiceLineDrag.sortable}
                              onDragStart={invoiceLineDrag.handleDragStart(it.id)}
                              onDragEnd={invoiceLineDrag.handleDragEnd}
                            />
                          }
                          rowProps={invoiceLineDrag.rowProps(it.id)}
                        />
                      );
                    }
                    const it = row.item;
                    const purchaseFromAlloc =
                      Number(it.lpo_line_count) > 0 || Number(it.ipr_line_count) > 0;
                    const labour = isLabourLine(it);
                    const tracked = isTrackableLine(it);
                    const progressOpen = tracked && openProgressLines.has(it.id);
                    const progressId = `invoice-line-progress-${it.id}`;
                    return (
                    <Fragment key={it.id}>
                    <tr {...invoiceLineDrag.rowProps(it.id)}>
                      <InvoiceLineDragHandle
                        disabled={!invoiceLineDrag.sortable}
                        onDragStart={invoiceLineDrag.handleDragStart(it.id)}
                        onDragEnd={invoiceLineDrag.handleDragEnd}
                      />
                      <td style={{ textAlign: 'center' }}>
                        {tracked ? (
                          <LineProgressToggle
                            item={it}
                            open={progressOpen}
                            onToggle={() => toggleProgressLine(it.id)}
                            controlsId={progressId}
                          />
                        ) : !labour ? (
                          <span
                            style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}
                            title="Added directly to the invoice, not approved on the quote, so it has no progress tracker"
                          >
                            Not from quote
                          </span>
                        ) : null}
                      </td>
                      {editingInvoiceItemId === it.id ? (
                        <>
                          <td>
                            {labour ? (
                              <span style={{ fontWeight: 600 }}>Labour</span>
                            ) : (
                              <StockItemSearchInput
                                query={invoiceEditStock.query}
                                onQueryChange={(q) => setInvoiceEditStock((s) => ({ ...s, query: q, stockItemId: null }))}
                                selectedStockItemId={invoiceEditStock.stockItemId}
                                onSelect={(item) =>
                                  setInvoiceEditStock({
                                    query: formatStockItemLabel(item),
                                    stockItemId: item.id,
                                  })
                                }
                                placeholder="Search store or type description…"
                              />
                            )}
                            <InvoiceLineSubtextField id={`inv-subtext-${it.id}`} defaultValue={it.subtext} />
                          </td>
                          <td>
                            {labour ? <span>1</span> : (
                              <input type="number" id={`inv-qty-${it.id}`} min="1" step="1" defaultValue={it.quantity} style={{ width: '4rem' }} />
                            )}
                          </td>
                          <td>
                            {labour ? (
                              <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                KES {Number(it.purchase_price ?? 0).toLocaleString()}
                                <span style={{ display: 'block', fontSize: '0.75rem' }}>
                                  Logged hours × labour cost rate (Team members)
                                </span>
                              </span>
                            ) : purchaseFromAlloc ? (
                              <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                KES {Number(it.purchase_price ?? 0).toLocaleString()}
                                <span style={{ display: 'block', fontSize: '0.75rem' }}>Set by LPO / IPR allocations</span>
                              </span>
                            ) : (
                              <input type="number" id={`inv-purchase-${it.id}`} min="0" step="0.01" defaultValue={it.purchase_price ?? 0} style={{ width: '5rem' }} />
                            )}
                          </td>
                          <td>
                            <input type="number" id={`inv-sale-${it.id}`} min="0" step="0.01" defaultValue={it.unit_price} style={{ width: '5rem' }} />
                            <InvoiceLineDiscountField id={`inv-discount-${it.id}`} defaultValue={it.discount_percent} />
                          </td>
                          <td>
                            <InvoiceLineVatSelect idPrefix={`inv-item-${it.id}`} defaultFields={vatModeFromLine(it)} />
                          </td>
                          <td>—</td>
                          <td>
                            <button
                              type="button"
                              className="btn primary"
                              onClick={() => {
                                let vat;
                                try {
                                  vat = vatFromElementIds(`inv-item-${it.id}`);
                                } catch (err) {
                                  alert(err.message);
                                  return;
                                }
                                const sale = Number(document.getElementById(`inv-sale-${it.id}`)?.value) ?? it.unit_price;
                                const subtextVal = String(document.getElementById(`inv-subtext-${it.id}`)?.value || '').trim();
                                const subtextPayload = subtextVal ? subtextVal : null;
                                const lineDiscount = readLineDiscountPercent(`inv-discount-${it.id}`);
                                if (labour) {
                                  updateInvoiceItem(it.id, { unit_price: sale, subtext: subtextPayload, discount_percent: lineDiscount, ...vat });
                                  return;
                                }
                                const desc = invoiceEditStock.query.trim();
                                const qty = Number(document.getElementById(`inv-qty-${it.id}`)?.value) || 1;
                                const purchase =
                                  purchaseFromAlloc
                                    ? Number(it.purchase_price ?? 0)
                                    : Number(document.getElementById(`inv-purchase-${it.id}`)?.value) || 0;
                                if (desc) {
                                  updateInvoiceItem(it.id, {
                                    description: desc,
                                    quantity: qty,
                                    purchase_price: purchase,
                                    unit_price: sale,
                                    stock_item_id: invoiceEditStock.stockItemId,
                                    subtext: subtextPayload,
                                    discount_percent: lineDiscount,
                                    ...vat,
                                  });
                                }
                              }}
                            >
                              Save
                            </button>
                            <button type="button" className="btn" onClick={() => setEditingInvoiceItemId(null)}>Cancel</button>
                          </td>
                        </>
                      ) : (
                        <>
                          <td>
                            {labour ? <span style={{ fontWeight: 600 }}>Labour</span> : it.description}
                            <EstimateTag item={it} onCleared={() => quote && api.invoices.get(quote.id).then(setQuote)} />
                            <InvoiceLineSubtextView subtext={it.subtext} />
                          </td>
                          <td>{labour ? 1 : it.quantity}</td>
                          <td>
                            {labour ? (
                              <>
                                {it.purchase_price != null ? 'KES ' + Number(it.purchase_price).toLocaleString() : '—'}
                                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                                  Hours × rate (Team members)
                                </div>
                              </>
                            ) : (
                              <>
                                {it.purchase_price != null ? 'KES ' + Number(it.purchase_price).toLocaleString() : '—'}
                                {Number(it.lpo_line_count) > 0 && (
                                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                                    LPO net · KES {Number(it.lpo_allocated_cost || 0).toLocaleString()}
                                  </div>
                                )}
                                {Number(it.ipr_line_count) > 0 && (
                                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                                    IPR net · KES {Number(it.ipr_allocated_cost || 0).toLocaleString()}
                                  </div>
                                )}
                              </>
                            )}
                          </td>
                          <td>
                            {it.unit_price != null ? 'KES ' + Number(it.unit_price).toLocaleString() : '—'}
                            <InvoiceLineDiscountView discountPercent={it.discount_percent} />
                          </td>
                          <td>{invoiceVatLabel(it)}</td>
                          <td><strong>KES {invoiceLineNet(it).toLocaleString()}</strong></td>
                          <td>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center' }}>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => {
                                  setEditingInvoiceHeaderTitle('');
                                  setEditingInvoiceItemId(it.id);
                                }}
                              >
                                Edit
                              </button>
                              {!labour && (
                                <button type="button" className="btn danger" onClick={() => removeInvoiceItem(it.id)}>Remove</button>
                              )}
                            </div>
                            {(it.lpo_ref || it.ipr_ref || it.ipr_refs) && (
                              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.35rem' }}>
                                {[
                                  it.lpo_ref &&
                                    `Legacy LPO ${it.lpo_ref}${it.supplier_name ? ` (${it.supplier_name})` : ''}`,
                                  (it.ipr_refs || it.ipr_ref) &&
                                    `IPR ${String(it.ipr_refs || it.ipr_ref).replace(/,/g, ', ')}`,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </div>
                            )}
                          </td>
                        </>
                      )}
                    </tr>
                    {progressOpen && (
                      <tr className="lp-row">
                        <td />
                        <td colSpan={8}>
                          <LineProgressSteps
                            id={progressId}
                            item={it}
                            showWho
                            busy={progressSavingId === it.id}
                            canTick={(stage, info) => stage !== 'approved' && !info.auto}
                            onTick={(stage, done) => setInvoiceLineProgress(it.id, stage, done)}
                          >
                            <p className="lp-note">
                              Approved is set by the customer on the quote. LPO issued, Received and Fitted tick
                              themselves from the LPO / IPR below; tick them here only for parts sourced another way.
                            </p>
                          </LineProgressSteps>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <InvoiceDocumentNotesPanel
              document={invoice}
              title="Invoice notes"
              onSave={saveInvoiceNotes}
            />
            {invoice.items?.length > 0 && (
              <>
                <InvoiceDocumentDiscountPanel
                  document={invoice}
                  title="Invoice discount"
                  onSave={saveInvoiceDocumentDiscount}
                />
                <InvoiceTotalsSummary
                  items={invoice.items}
                  discountPercent={invoice.discount_percent}
                  amountPaid={invoicePaidTotal}
                  showPayments
                />
                {job?.vehicle_tested_at && (
                  <VehicleTestedTick
                    id={`invoice-vehicle-tested-${job.id}`}
                    at={job.vehicle_tested_at}
                    by={job.vehicle_tested_by}
                    busy={vehicleTestedSaving}
                    onChange={setVehicleTested}
                  />
                )}
              </>
            )}

            <div
              style={{
                marginTop: '1.5rem',
                paddingTop: '1.25rem',
                borderTop: '1px solid var(--border)',
              }}
            >
              <h4 style={{ margin: '0 0 0.35rem', fontSize: '1rem' }}>Customer payments</h4>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: '0 0 1rem' }}>
                Record deposits and instalments against this invoice. Totals here, in the job summary above, and on the
                invoice page stay in sync.
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1.5rem', marginBottom: '1rem' }}>
                <div>
                  <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Total due (inc VAT)</div>
                  <div style={{ fontSize: '1.05rem' }}>{formatKes(invoiceTotals?.total ?? 0)}</div>
                </div>
                <div>
                  <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Paid to date</div>
                  <div style={{ fontSize: '1.05rem' }}>{formatKes(invoicePaidTotal)}</div>
                </div>
                <div>
                  <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Balance</div>
                  <div style={{ fontSize: '1.05rem', fontWeight: 600 }}>{formatKes(invoiceBalance)}</div>
                </div>
              </div>

              {(job.tips || []).length > 0 && (
                <div className="portal-claims job-tips">
                  <div className="portal-claims-title">
                    Tips from the customer for the mechanics (not part of the invoice)
                  </div>
                  {job.tips.map((t) => (
                    <div key={t.id} className="portal-claim-row">
                      <strong className="portal-claim-code">{t.mpesa_code}</strong>
                      <span>{formatKes(t.amount)}</span>
                      {t.message ? <span style={{ fontStyle: 'italic' }}>"{t.message}"</span> : null}
                      {t.status === 'pending' ? (
                        canRecordInvoicePayments ? (
                          <span className="portal-claim-actions">
                            <button type="button" className="btn primary" disabled={tipBusy === t.id} onClick={() => confirmTip(t)}>
                              Confirm tip
                            </button>
                            <button type="button" className="btn" disabled={tipBusy === t.id} onClick={() => rejectTip(t)}>
                              Reject
                            </button>
                          </span>
                        ) : (
                          <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Awaiting confirmation</span>
                        )
                      ) : t.status === 'confirmed' ? (
                        <span style={{ color: 'var(--success)', fontSize: '0.85rem' }}>✓ Confirmed · {t.split || ''}</span>
                      ) : (
                        <span style={{ color: 'var(--danger)', fontSize: '0.85rem' }}>Rejected · {t.reject_reason}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {(invoice?.payment_claims || []).some((c) => c.status === 'pending') && (
                <div className="portal-claims">
                  <div className="portal-claims-title">
                    M-Pesa codes sent by the customer in the portal: check each on the M-Pesa statement
                  </div>
                  {invoice.payment_claims
                    .filter((c) => c.status === 'pending')
                    .map((c) => (
                      <div key={c.id} className="portal-claim-row">
                        <strong className="portal-claim-code">{c.mpesa_code}</strong>
                        <span>{formatKes(c.amount)}</span>
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                          sent {new Date(String(c.created_at).replace(' ', 'T') + 'Z').toLocaleString()}
                        </span>
                        {canRecordInvoicePayments ? (
                          <span className="portal-claim-actions">
                            <button type="button" className="btn primary" disabled={claimBusy === c.id} onClick={() => confirmPortalClaim(c)}>
                              Confirm payment
                            </button>
                            <button type="button" className="btn" disabled={claimBusy === c.id} onClick={() => rejectPortalClaim(c)}>
                              Reject
                            </button>
                          </span>
                        ) : (
                          <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Awaiting a manager to confirm</span>
                        )}
                      </div>
                    ))}
                </div>
              )}

              <form
                onSubmit={addCustomerPayment}
                style={{ marginBottom: '1.25rem', padding: '1rem', background: 'var(--bg)', borderRadius: 'var(--radius)' }}
              >
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
                    gap: '0.75rem',
                    alignItems: 'end',
                  }}
                >
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Amount (KES) *</label>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={payAmount}
                      onChange={(e) => setPayAmount(e.target.value)}
                      required
                      placeholder="0"
                    />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Date paid</label>
                    <input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
                  </div>
                  <div className="form-group" style={{ margin: 0, gridColumn: '1 / -1' }}>
                    <label>Note (optional)</label>
                    <input
                      type="text"
                      value={payNotes}
                      onChange={(e) => setPayNotes(e.target.value)}
                      placeholder="e.g. Deposit, M-Pesa ref"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  className="btn primary"
                  style={{ marginTop: '0.75rem' }}
                  disabled={addingPay || !canRecordInvoicePayments}
                >
                  {addingPay ? 'Recording…' : 'Record payment'}
                </button>
              </form>

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Amount</th>
                      <th>Date</th>
                      <th>Note</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {(!invoice.payments || invoice.payments.length === 0) && (
                      <tr>
                        <td colSpan={4} className="empty">No payments recorded yet.</td>
                      </tr>
                    )}
                    {(invoice.payments || []).map((p) => (
                      <tr key={p.id}>
                        <td><strong>{formatKes(p.amount)}</strong></td>
                        <td>{p.paid_at ? new Date(p.paid_at).toLocaleString() : '—'}</td>
                        <td style={{ color: 'var(--text-muted)' }}>{p.notes || '—'}</td>
                        <td>
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: '0.2rem 0.5rem', fontSize: '0.8rem' }}
                            onClick={() => removeCustomerPayment(p.id)}
                            disabled={!canRecordInvoicePayments}
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <h3 style={{ margin: 0 }}>Quote</h3>
          {!quoteLoading && !quote && billingUnlocked && (
            <button type="button" className="btn primary" onClick={createQuote}>Create quote</button>
          )}
          {quote && (
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
              {!isMechanic ? (
                <EditableDocumentNumber
                  value={quote.invoice_number}
                  onSave={saveQuoteNumber}
                  compact
                  hint="Must be unique — match your physical quote booklet if needed."
                />
              ) : (
                <span style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>{quote.invoice_number}</span>
              )}
              {billingUnlocked && (
                <button type="button" className="btn" onClick={() => void openSendQuoteModal()}>
                  Send quote
                </button>
              )}
              {quote.items && quote.items.length > 0 && (
                <button type="button" className="btn primary" onClick={handleDownloadQuotePdf}>
                  Download PDF
                </button>
              )}
            </div>
          )}
        </div>
        {!billingUnlocked && !quoteLoading && (
          <p style={{ margin: '0 0 1rem', color: 'var(--warning)', fontSize: '0.9rem' }}>{billingLockMessage}</p>
        )}
        {quoteLoading && <p style={{ color: 'var(--text-muted)' }}>Loading…</p>}
        {!quoteLoading && quote && billingUnlocked && (
          <>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: '0 0 0.75rem' }}>
              The <strong>Labour</strong> line is always quantity <strong>1</strong>; enter the quoted labour{' '}
              <strong>sale (ex VAT)</strong> as the unit price. Choose VAT per line below. Drag the <strong>⋮⋮</strong> handle to reorder lines and section headers.
            </p>
            {addQuoteItem && (
              <form onSubmit={submitQuoteItem} style={{ marginBottom: '1rem', padding: '1rem', background: 'var(--bg)', borderRadius: 'var(--radius)' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 80px 100px 140px auto', gap: '0.5rem', alignItems: 'end', flexWrap: 'wrap' }} className="form-row-quote">
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Store item / description</label>
                    <StockItemSearchInput
                      query={quoteLineDraft.query}
                      onQueryChange={(q) => setQuoteLineDraft((d) => ({ ...d, query: q, stockItemId: null }))}
                      selectedStockItemId={quoteLineDraft.stockItemId}
                      onSelect={(item) =>
                        setQuoteLineDraft({
                          query: formatStockItemLabel(item),
                          stockItemId: item.id,
                          unitPrice: item.sell_price != null ? String(item.sell_price) : '',
                          purchasePrice: '',
                        })
                      }
                      placeholder="Search store or type description…"
                      required
                    />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Qty</label>
                    <input type="number" name="quantity" min="1" step="1" defaultValue="1" />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>Sale (ex VAT)</label>
                    <input
                      type="number"
                      name="unit_price"
                      min="0"
                      step="0.01"
                      required
                      value={quoteLineDraft.unitPrice}
                      onChange={(e) => setQuoteLineDraft((d) => ({ ...d, unitPrice: e.target.value }))}
                      placeholder="0"
                    />
                    <InvoiceLineDiscountField />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label>VAT</label>
                    <InvoiceLineVatSelect />
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button type="submit" className="btn primary">Add</button>
                    <button type="button" className="btn" onClick={() => { setAddQuoteItem(false); setQuoteLineDraft(emptyStockLineDraft()); }}>Cancel</button>
                  </div>
                </div>
                <InvoiceLineSubtextField />
                <PartPriceSuggestions
                  query={quoteLineDraft.query}
                  invoiceId={quote.id}
                  vehicle={{ make: job.make, model: job.model }}
                  disabled={!!quoteLineDraft.stockItemId}
                  picked={quoteLineDraft.estimated ? quoteLineDraft.estimate : null}
                  onPick={(o) => setQuoteLineDraft((d) => ({ ...d, unitPrice: String(o.price), estimate: o, estimated: true }))}
                  onPickUsed={(o) => setQuoteLineDraft((d) => ({ ...d, usedPrice: String(o.price) }))}
                />
                <label className="pp-est-row">
                  <input
                    type="checkbox"
                    checked={!!quoteLineDraft.estimated}
                    onChange={(e) => setQuoteLineDraft((d) => ({ ...d, estimated: e.target.checked }))}
                  />
                  Estimated price: show it as (est.) with the “rough guide price” note on the quote
                </label>
                <label className="pp-est-row">
                  Second-hand option (optional, ex VAT each):
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    style={{ width: '9rem' }}
                    value={quoteLineDraft.usedPrice || ''}
                    onChange={(e) => setQuoteLineDraft((d) => ({ ...d, usedPrice: e.target.value }))}
                    placeholder="e.g. 6000"
                  />
                  <span style={{ color: 'var(--text-muted)' }}>the customer can choose new or second-hand</span>
                </label>
              </form>
            )}
            {addQuoteHeader && (
              <form onSubmit={submitQuoteHeader} style={{ marginBottom: '1rem', padding: '1rem', background: 'var(--bg)', borderRadius: 'var(--radius)' }}>
                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'end', flexWrap: 'wrap' }}>
                  <div className="form-group" style={{ margin: 0, flex: '1 1 200px' }}>
                    <label>Section header</label>
                    <input
                      value={quoteHeaderTitle}
                      onChange={(e) => setQuoteHeaderTitle(e.target.value)}
                      placeholder="e.g. FOR CFL - JAN"
                      required
                    />
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button type="submit" className="btn primary">Add header</button>
                    <button type="button" className="btn" onClick={() => { setAddQuoteHeader(false); setQuoteHeaderTitle(''); }}>Cancel</button>
                  </div>
                </div>
              </form>
            )}
            {!addQuoteItem && !addQuoteHeader && (
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '1rem' }}>
                <button type="button" className="btn" onClick={() => setAddQuoteItem(true)}>+ Item</button>
                <span style={{ color: 'var(--border)' }}>|</span>
                <button type="button" className="btn" onClick={() => setAddQuoteHeader(true)}>+ Header</button>
              </div>
            )}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style={{ width: '1.75rem' }} aria-label="Reorder" />
                    <th>Approved</th>
                    <th>Item</th>
                    <th>Qty</th>
                    <th>Sale (ex VAT)</th>
                    <th>VAT</th>
                    <th>Line total (ex VAT)</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {(!quote.items || quote.items.length === 0) && (
                    <tr><td colSpan={8} className="empty">No quote lines yet. Add items above.</td></tr>
                  )}
                  {enrichItemsWithSectionTotals(quote.items).map((row) => {
                    if (row.kind === 'header') {
                      const it = row.item;
                      return (
                        <InvoiceSectionHeaderRow
                          key={it.id}
                          item={it}
                          sectionNet={row.sectionNet}
                          labelColSpan={5}
                          formatMoney={(n) => `KES ${Number(n).toLocaleString()}`}
                          editable
                          editing={editingItemId === it.id}
                          editTitle={editingHeaderTitle}
                          onEditTitleChange={setEditingHeaderTitle}
                          onStartEdit={() => {
                            setEditingItemId(it.id);
                            setEditingHeaderTitle(it.description || '');
                          }}
                          onSave={() => {
                            const title = editingHeaderTitle.trim();
                            if (!title) return alert('Header title is required');
                            updateQuoteItem(it.id, { description: title });
                          }}
                          onCancel={() => {
                            setEditingItemId(null);
                            setEditingHeaderTitle('');
                          }}
                          onRemove={() => removeQuoteItem(it.id)}
                          sortable={quoteLineDrag.sortable}
                          dragHandle={
                            <InvoiceLineDragHandle
                              disabled={!quoteLineDrag.sortable}
                              onDragStart={quoteLineDrag.handleDragStart(it.id)}
                              onDragEnd={quoteLineDrag.handleDragEnd}
                            />
                          }
                          rowProps={quoteLineDrag.rowProps(it.id)}
                        />
                      );
                    }
                    const it = row.item;
                    const labour = isLabourLine(it);
                    return (
                    <tr key={it.id} {...quoteLineDrag.rowProps(it.id)}>
                      <InvoiceLineDragHandle
                        disabled={!quoteLineDrag.sortable}
                        onDragStart={quoteLineDrag.handleDragStart(it.id)}
                        onDragEnd={quoteLineDrag.handleDragEnd}
                      />
                      {editingItemId === it.id ? (
                        <>
                          <td>{/* approval is read-only from customer side */}</td>
                          <td>
                            {labour ? (
                              <span style={{ fontWeight: 600 }}>Labour</span>
                            ) : (
                              <StockItemSearchInput
                                query={quoteEditStock.query}
                                onQueryChange={(q) => setQuoteEditStock((s) => ({ ...s, query: q, stockItemId: null }))}
                                selectedStockItemId={quoteEditStock.stockItemId}
                                onSelect={(item) =>
                                  setQuoteEditStock({
                                    query: formatStockItemLabel(item),
                                    stockItemId: item.id,
                                  })
                                }
                                placeholder="Search store or type description…"
                              />
                            )}
                            <InvoiceLineSubtextField id={`qty-subtext-${it.id}`} defaultValue={it.subtext} />
                          </td>
                          <td>{labour ? <span>1</span> : <input type="number" id={`qty-${it.id}`} min="1" step="1" defaultValue={it.quantity} style={{ width: '4rem' }} />}</td>
                          <td>
                            <input type="number" id={`sale-${it.id}`} min="0" step="0.01" defaultValue={it.unit_price} style={{ width: '5rem' }} />
                            <InvoiceLineDiscountField id={`qty-discount-${it.id}`} defaultValue={it.discount_percent} />
                          </td>
                          <td>
                            <InvoiceLineVatSelect idPrefix={`item-${it.id}`} defaultFields={vatModeFromLine(it)} />
                          </td>
                          <td>—</td>
                          <td>
                            <button type="button" className="btn primary" onClick={() => {
                              let vat;
                              try {
                                vat = vatFromElementIds(`item-${it.id}`);
                              } catch (err) {
                                alert(err.message);
                                return;
                              }
                              const sale = Number(document.getElementById(`sale-${it.id}`)?.value) ?? it.unit_price;
                              const subtextVal = String(document.getElementById(`qty-subtext-${it.id}`)?.value || '').trim();
                              const subtextPayload = subtextVal ? subtextVal : null;
                              const lineDiscount = readLineDiscountPercent(`qty-discount-${it.id}`);
                              if (labour) {
                                updateQuoteItem(it.id, { unit_price: sale, subtext: subtextPayload, discount_percent: lineDiscount, ...vat });
                                return;
                              }
                              const desc = quoteEditStock.query.trim();
                              const qty = Number(document.getElementById(`qty-${it.id}`)?.value) || 1;
                              if (desc) {
                                updateQuoteItem(it.id, {
                                  description: desc,
                                  quantity: qty,
                                  unit_price: sale,
                                  stock_item_id: quoteEditStock.stockItemId,
                                  subtext: subtextPayload,
                                  discount_percent: lineDiscount,
                                  ...vat,
                                });
                              }
                            }}>Save</button>
                            <button type="button" className="btn" onClick={() => setEditingItemId(null)}>Cancel</button>
                          </td>
                        </>
                      ) : (
                        <>
                          <td style={{ textAlign: 'center' }}>
                            {isQuoteLineApproved(it) ? (
                              <span style={{ color: 'green', fontWeight: 600 }} title="Approved by the customer">✔</span>
                            ) : it.declined_at ? (
                              <span style={{ color: 'var(--danger)', fontWeight: 600 }} title="Declined by the customer">✕</span>
                            ) : (
                              ''
                            )}
                          </td>
                          <td>
                            {labour ? <span style={{ fontWeight: 600 }}>Labour</span> : it.description}
                            <EstimateTag item={it} onCleared={() => quote && api.invoices.get(quote.id).then(setQuote)} />
                            {!labour && <UsedOptionTag item={it} onChanged={() => api.invoices.get(quote.id).then(setQuote)} />}
                            <InvoiceLineSubtextView subtext={it.subtext} />
                          </td>
                          <td>{labour ? 1 : it.quantity}</td>
                          <td>
                            {it.unit_price != null ? 'KES ' + Number(it.unit_price).toLocaleString() : '—'}
                            <InvoiceLineDiscountView discountPercent={it.discount_percent} />
                          </td>
                          <td>{invoiceVatLabel(it)}</td>
                          <td><strong>KES {invoiceLineNet(it).toLocaleString()}</strong></td>
                          <td>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center' }}>
                              <button
                                type="button"
                                className="btn"
                                onClick={() => {
                                  setEditingHeaderTitle('');
                                  setEditingItemId(it.id);
                                }}
                              >
                                Edit
                              </button>
                              {!labour && !isHeaderLine(it) && (
                                <QuoteLineInvoiceStatus
                                  line={it}
                                  canMove={!!invoice && !invoiceLoading && billingUnlocked}
                                  onMove={moveApprovedQuoteLinesToInvoice}
                                  onAddUnapproved={addQuoteLineToInvoice}
                                />
                              )}
                              {!labour && (
                                <button type="button" className="btn danger" onClick={() => removeQuoteItem(it.id)}>Remove</button>
                              )}
                            </div>
                          </td>
                        </>
                      )}
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <InvoiceDocumentNotesPanel
              document={quote}
              title="Quote notes"
              onSave={saveQuoteNotes}
            />
            {quote.items?.length > 0 && (
              <>
                <InvoiceDocumentDiscountPanel
                  document={quote}
                  title="Quote discount"
                  onSave={saveQuoteDocumentDiscount}
                />
                <InvoiceTotalsSummary items={quote.items} discountPercent={quote.discount_percent} />
              </>
            )}
            <VehicleTestedTick
              id={`vehicle-tested-${job.id}`}
              at={job.vehicle_tested_at}
              by={job.vehicle_tested_by}
              busy={vehicleTestedSaving}
              onChange={setVehicleTested}
            />
          </>
        )}
      </div>

      </>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>LPO & IPR</h3>
        {!billingUnlocked && !invoiceLoading && (
          <p style={{ margin: '0 0 1rem', color: 'var(--warning)', fontSize: '0.9rem' }}>{billingLockMessage}</p>
        )}
        {!invoiceLoading && invoice && billingUnlocked && (
          <JobInvoiceLpoIprPanel
            invoice={invoice}
            onInvoiceUpdated={(inv) => {
              setInvoice(inv);
              void refreshJobCardRules();
            }}
            repeatCostInvoice={isRepeatJob}
          />
        )}
        {!invoiceLoading && !invoice && (
          <p style={{ color: 'var(--text-muted)', margin: 0 }}>
            {isRepeatJob
              ? 'Internal cost document is missing for this repeat job. Refresh the page or contact support.'
              : 'Create an invoice on this job to record LPOs and IPRs.'}
          </p>
        )}
        {invoiceLoading && <p style={{ color: 'var(--text-muted)' }}>Loading…</p>}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Team time logs</h3>
        <p style={{ color: 'var(--text-muted)', marginTop: 0 }}>
          Time is logged from <Link to="/time-logs">Time logs</Link>. This job view shows the hours summary by employee.
        </p>
        {(() => {
          const byUser = new Map();
          for (const row of job?.time_logs || []) {
            const key = row.admin_username || row.admin_display_name || `user-${row.admin_user_id}`;
            const existing = byUser.get(key) || {
              label: row.admin_display_name || row.admin_username || '—',
              hours: 0,
              entries: 0,
            };
            existing.hours += Number(row.hours || 0);
            existing.entries += 1;
            byUser.set(key, existing);
          }
          const summary = Array.from(byUser.values()).sort((a, b) => b.hours - a.hours);
          const rate = Number(job?.average_labour_cost_per_hour ?? 0);
          const totalH =
            job?.total_labour_hours != null && Number.isFinite(Number(job.total_labour_hours))
              ? Number(job.total_labour_hours)
              : (job?.time_logs || []).reduce((s, tl) => s + (Number(tl.hours) || 0), 0);
          const totalCost =
            job?.total_labour_cost != null && Number.isFinite(Number(job.total_labour_cost))
              ? Number(job.total_labour_cost)
              : Math.round(totalH * rate * 100) / 100;
          return (
            <>
            <div className="table-wrap" style={{ marginBottom: '1rem' }}>
              <table>
                <thead>
                  <tr>
                    <th>Team member</th>
                    <th>Total hours</th>
                    <th>Entries</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.length === 0 && (
                    <tr><td colSpan={3} className="empty">No time logged yet.</td></tr>
                  )}
                  {summary.map((s) => (
                    <tr key={s.label}>
                      <td>{s.label}</td>
                      <td><strong>{s.hours.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong></td>
                      <td>{s.entries}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p style={{ margin: '0 0 1rem', fontSize: '0.95rem' }}>
              <strong>Job labour (cost):</strong>{' '}
              {job?.labour_cost_locked ? (
                <>
                  {totalH.toLocaleString(undefined, { maximumFractionDigits: 2 })} h × KES{' '}
                  {rate.toLocaleString(undefined, { maximumFractionDigits: 2 })}/h ={' '}
                  <strong>KES {totalCost.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>
                  <span style={{ color: 'var(--text-muted)', fontWeight: 400, fontSize: '0.88rem' }}>
                    {' '}
                    (fixed when the job was completed — changing the workshop rate does not change this figure.)
                  </span>
                </>
              ) : rate > 0 ? (
                <>
                  {totalH.toLocaleString(undefined, { maximumFractionDigits: 2 })} h total × KES{' '}
                  {rate.toLocaleString(undefined, { maximumFractionDigits: 2 })}/h ={' '}
                  <strong>KES {totalCost.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>
                </>
              ) : (
                <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                  {totalH > 0 ? (
                    <>
                      {totalH.toLocaleString(undefined, { maximumFractionDigits: 2 })} h logged — set average labour cost
                      under <Link to="/admin/team-members">Team members</Link> to show a cost total.
                    </>
                  ) : (
                    <>
                      — set average labour cost under <Link to="/admin/team-members">Team members</Link> to show a cost
                      total.
                    </>
                  )}
                </span>
              )}
            </p>
            </>
          );
        })()}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Team member</th>
                <th>Hours</th>
                <th>Date</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {(!job?.time_logs || job.time_logs.length === 0) && (
                <tr><td colSpan={4} className="empty">No time logs yet.</td></tr>
              )}
              {(job?.time_logs || []).map((tl) => (
                <tr key={tl.id}>
                  <td>{tl.admin_display_name || tl.admin_username || '—'}</td>
                  <td>{Number(tl.hours || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</td>
                  <td>{tl.worked_at ? new Date(tl.worked_at).toLocaleString() : '—'}</td>
                  <td style={{ color: 'var(--text-muted)' }}>{tl.notes || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      </>
      )}
    </>
  );
}
