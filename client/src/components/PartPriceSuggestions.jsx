import { useEffect, useState } from 'react';
import { api } from '../api';
import { previewPricesAllowed, searchPartPricesPreview } from '../utils/partPricesPreview';
import { priceAgeTier } from '../utils/partPriceText';

/** Warns when the price is old: prices go up, so check with the supplier before quoting it. */
const AGE_TAG = { 1: 'Over a year old', 2: 'Over 3 years old: check the price' };

function kes(n) {
  const v = Number(n);
  return Number.isFinite(v) ? `KES ${Math.round(v).toLocaleString()}` : '—';
}

function monthYear(iso) {
  if (!iso) return '';
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
}

const MATCH = { 2: 'Same model', 1: 'Same make', 0: 'Other car' };

/** "land rover" → "Land Rover", "bmw" → "BMW". */
function makeName(m) {
  if (!m) return '';
  if (['bmw', 'mg'].includes(m)) return m.toUpperCase();
  return m.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** Short note stored on the quote line: where the estimate came from. */
export function estimateNote(o) {
  return [o.supplier, monthYear(o.date), o.vehicle].filter(Boolean).join(' · ');
}

/**
 * "Past prices" panel under a quote line's description: what we charged last time for this part,
 * genuine (dealer) and aftermarket side by side, best match for this car first. Prices are before any
 * discount, ex VAT. Picking one fills the sale price and marks the line as an estimate.
 */
export default function PartPriceSuggestions({ query, invoiceId, jobId, vehicle = null, disabled = false, picked = null, onPick, onPickUsed }) {
  const [state, setState] = useState({ loading: false, data: null });
  const [showOther, setShowOther] = useState(false);
  const [showOtherModels, setShowOtherModels] = useState(false);
  const q = String(query || '').trim();
  // A new search or another car starts again with only this car's own prices.
  useEffect(() => {
    setShowOther(false);
    setShowOtherModels(false);
  }, [q, invoiceId, jobId, vehicle?.make, vehicle?.model]);

  useEffect(() => {
    if (disabled || q.length < 3) {
      setState({ loading: false, data: null });
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setState((s) => ({ ...s, loading: true }));
      api.partPrices
        .search({
          q,
          invoice_id: invoiceId,
          job_id: jobId,
          // A quote not saved yet (New quote page): search by the car picked on the form.
          make: !invoiceId && !jobId ? vehicle?.make || undefined : undefined,
          model: !invoiceId && !jobId ? vehicle?.model || undefined : undefined,
          include_other: showOther ? 1 : undefined,
          include_other_models: showOtherModels ? 1 : undefined,
        })
        .catch((err) => {
          // Test site before the server is updated: work the prices out in the browser instead.
          if (!previewPricesAllowed()) throw err;
          return searchPartPricesPreview({ q, make: vehicle?.make || '', model: vehicle?.model || '', includeOther: showOther, includeOtherModels: showOtherModels });
        })
        .then((data) => !cancelled && setState({ loading: false, data }))
        .catch(() => !cancelled && setState({ loading: false, data: null }));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, invoiceId, jobId, vehicle?.make, vehicle?.model, disabled, showOther, showOtherModels]);

  if (disabled || q.length < 3) return null;
  const options = state.data?.options || [];
  const genuine = options.filter((o) => o.kind === 'genuine');
  const other = options.filter((o) => o.kind !== 'genuine');

  const card = (o) => {
    const isPicked = picked && picked.supplier === o.supplier && Number(picked.price) === Number(o.price);
    const choose = () => (o.used && onPickUsed ? onPickUsed(o) : onPick?.(o));
    return (
      <div
        key={`${o.supplier}-${o.price}-${o.date}`}
        className={`pp-card${isPicked ? ' picked' : ''}`}
        role="button"
        tabIndex={0}
        title="Click to use this price"
        onClick={choose}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            choose();
          }
        }}
      >
        <div className="pp-top">
          <span className="pp-sup">{o.supplier}</span>
          <span className="pp-price">{kes(o.price)}</span>
        </div>
        <div className="pp-meta">
          {o.description} · {o.vehicle || 'car not recorded'}
        </div>
        <div className="pp-meta">
          <span className={`pp-match l${o.level}`}>{MATCH[o.level]}</span>{' '}
          {o.source === 'workshop' ? <span className="pp-src ours">Our system</span> : <span className="pp-src">Mechanic Desk</span>}{' '}
          {o.used && <span className="pp-src used">Second-hand</span>}{' '}
          {AGE_TAG[priceAgeTier(o.date)] && <span className={`pp-src old a${priceAgeTier(o.date)}`}>{AGE_TAG[priceAgeTier(o.date)]}</span>} {monthYear(o.date)}
          {o.matches > 1 ? ` · ${o.matches} times` : ''}
          {o.range && o.range[0] !== o.range[1] ? ` · ${kes(o.range[0])}–${kes(o.range[1]).replace('KES ', '')}` : ''}
        </div>
        {o.used && onPickUsed ? (
          <button type="button" className="btn pp-use" onClick={(e) => { e.stopPropagation(); choose(); }}>
            Use {kes(o.price)} as the second-hand option
          </button>
        ) : (
          <button type="button" className="btn pp-use" onClick={(e) => { e.stopPropagation(); choose(); }}>
            {isPicked ? '✓ Using this price' : `Use ${kes(o.price)}`}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="pp-panel">
      <div className="pp-head">
        <strong>Past prices</strong>
        <span className="pp-sub">
          what we charged last time (before discount, ex VAT){state.data?.vehicle ? ` · for ${state.data.vehicle}` : ''}
        </span>
        {state.loading && <span className="pp-sub"> · searching…</span>}
      </div>
      {state.data?.preview && (
        <p className="pp-empty">
          Test site: prices worked out in your browser from the Mechanic Desk history only. Our own system's invoices are
          added once the server is updated.
        </p>
      )}
      {state.data?.spellings?.length > 0 && (
        <p className="pp-empty">
          Also matched old spellings: {state.data.spellings.map((x) => `“${x.word}” (${x.count})`).join(', ')}
        </p>
      )}
      {state.data?.needs_vehicle && (
        <p className="pp-empty">
          Pick the vehicle first: past prices are only shown for the same make of car.{' '}
          <button type="button" className="used-add" style={{ marginLeft: 0 }} onClick={() => setShowOther(true)}>
            Search all makes anyway
          </button>
        </p>
      )}
      {!state.loading && options.length === 0 && !state.data?.needs_vehicle && (
        <p className="pp-empty">
          No past prices found for “{q}”{state.data?.make && !showOther ? ` on a ${makeName(state.data.make)}` : ''}. Try fewer or
          different words.
        </p>
      )}
      {!showOtherModels && state.data?.other_models > 0 && (
        <p className="pp-empty">
          Only showing {makeName(state.data.family) || 'this model'} prices.{' '}
          <button type="button" className="used-add" style={{ marginLeft: 0 }} onClick={() => setShowOtherModels(true)}>
            Show other {makeName(state.data.make) || ''} models too ({state.data.other_models})
          </button>
        </p>
      )}
      {showOtherModels && (
        <p className="pp-empty">
          Including other {makeName(state.data?.make) || ''} models (marked “Same make”).{' '}
          <button type="button" className="used-add" style={{ marginLeft: 0 }} onClick={() => setShowOtherModels(false)}>
            Only this model
          </button>
        </p>
      )}
      {!showOther && state.data?.other_makes > 0 && (
        <p className="pp-empty">
          Only showing {makeName(state.data.make) || 'this make'} prices.{' '}
          <button type="button" className="used-add" style={{ marginLeft: 0 }} onClick={() => setShowOther(true)}>
            Show other makes too ({state.data.other_makes})
          </button>
        </p>
      )}
      {showOther && (
        <p className="pp-empty">
          Including other makes (marked “Other car”).{' '}
          <button type="button" className="used-add" style={{ marginLeft: 0 }} onClick={() => setShowOther(false)}>
            Only this make
          </button>
        </p>
      )}
      {options.length > 0 && (
        <div className="pp-cols">
          <div>
            <div className="pp-col-h">Genuine (dealer)</div>
            {genuine.length ? genuine.map(card) : <p className="pp-empty">No genuine price on record for this car.</p>}
          </div>
          <div>
            <div className="pp-col-h">Aftermarket / local</div>
            {other.length ? other.map(card) : <p className="pp-empty">No aftermarket price on record.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Small "enter the real price" box on a quote line (staff): used once a part has been located.
 * Enter or the button saves; an empty box keeps `fallback` (when given).
 */
function PriceEntry({ label, placeholder, buttonText, fallback, onSave, hint }) {
  const [v, setV] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const raw = String(v).replace(/[, ]/g, '').trim();
    const n = raw === '' ? Number(fallback) : Number(raw);
    if (!(n > 0)) return alert('Enter the price (ex VAT, each).');
    setBusy(true);
    try {
      await onSave(n);
      setV('');
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="price-entry" title={hint}>
      <span className="price-entry-label">{label}</span>
      <span className="price-entry-row">
      <span className="price-entry-box">
        <span className="price-entry-kes">KES</span>
        <input
          inputMode="decimal"
          value={v}
          placeholder={placeholder}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              save();
            }
          }}
          aria-label={label}
        />
      </span>
      <button type="button" className="price-entry-btn" disabled={busy} onClick={save}>
        {buttonText}
      </button>
      </span>
    </span>
  );
}

/**
 * "Est." on a quote line priced from past prices. Staff get a box to enter the real price once the part is
 * located (empty keeps the estimate): the line then shows that price and is no longer marked (est.).
 */
export function EstimateTag({ item, onCleared, readOnly = false }) {
  if (Number(item?.price_estimated) !== 1) return null;
  const title = `Estimated price${item.price_estimate_note ? ` (${item.price_estimate_note})` : ''}`;
  if (readOnly || !onCleared) {
    return (
      <span className="est-tag" title={title}>
        Est.
      </span>
    );
  }
  const estimate = item.part_condition === 'used' ? Number(item.new_price) : Number(item.unit_price);
  return (
    <span className="est-wrap">
      <span className="est-tag" title={title}>
        Est.
      </span>
      <PriceEntry
        label="Real price once located:"
        placeholder={estimate > 0 ? Number(estimate).toLocaleString() : ''}
        buttonText="Confirm"
        fallback={estimate}
        hint={`${title}. Enter the price from the supplier (leave empty to keep the estimate) and confirm: the line is then no longer (est.).`}
        onSave={async (n) => {
          await api.invoices.updateItem(item.invoice_id, item.id, { confirmed_price: n });
          onCleared();
        }}
      />
    </span>
  );
}

/**
 * Second-hand option on a quote line (staff): shows the option / the customer's choice, and lets staff add,
 * change or remove the second-hand price.
 */
export function UsedOptionTag({ item, onChanged, readOnly = false }) {
  if (!item || String(item.type || '').toLowerCase() === 'labour' || String(item.type || '').toLowerCase() === 'header') return null;
  const has = Number(item.used_price) > 0;
  const edit = async () => {
    const current = has ? String(item.used_price) : '';
    const v = window.prompt(
      `Second-hand price (ex VAT, each) for "${item.description}".\nThe customer can choose new or second-hand in the portal.\nLeave empty to remove the option.`,
      current,
    );
    if (v === null) return;
    const n = Number(String(v).replace(/[, ]/g, ''));
    if (String(v).trim() !== '' && !(n > 0)) return alert('Enter a price, or leave it empty to remove the option.');
    try {
      await api.invoices.updateItem(item.invoice_id, item.id, { used_price: String(v).trim() === '' ? null : n });
      onChanged?.();
    } catch (e) {
      alert(e.message);
    }
  };
  const setUnavailable = async (v) => {
    try {
      await api.invoices.updateItem(item.invoice_id, item.id, { used_unavailable: v });
      onChanged?.();
    } catch (e) {
      alert(e.message);
    }
  };
  if (!has && item.used_requested_at && !item.used_unavailable_at) {
    return readOnly ? (
      <span className="used-tag used-asked">Customer asked for 2nd-hand</span>
    ) : (
      <span className="used-asked-wrap">
        <span className="used-tag used-asked">♻ Customer asked for 2nd-hand</span>
        <PriceEntry
          label="2nd-hand price once located:"
          placeholder="e.g. 15,000"
          buttonText="Add"
          hint="Enter the second-hand price you found; the customer then chooses new or second-hand in the portal"
          onSave={async (n) => {
            await api.invoices.updateItem(item.invoice_id, item.id, { used_price: n });
            onChanged?.();
          }}
        />
        <button
          type="button"
          className="used-add"
          onClick={() => window.confirm('Tell the customer no second-hand part is available for this line?') && setUnavailable(true)}
        >
          None available
        </button>
      </span>
    );
  }
  if (!has && item.used_unavailable_at) {
    return readOnly ? (
      <span className="used-tag">No 2nd-hand available</span>
    ) : (
      <button type="button" className="used-tag used-btn" onClick={() => setUnavailable(false)} title="Undo: the customer can ask again">
        No 2nd-hand available ✕
      </button>
    );
  }
  if (!has) {
    return readOnly ? null : (
      <button type="button" className="used-add" onClick={edit} title="Offer the customer a second-hand part as a cheaper option">
        + 2nd-hand option
      </button>
    );
  }
  const label =
    item.part_condition === 'used'
      ? `Customer chose 2nd-hand · new ${kes(item.new_price)}`
      : `2nd-hand option ${kes(item.used_price)}`;
  return readOnly ? (
    <span className="used-tag">{label}</span>
  ) : (
    <button type="button" className="used-tag used-btn" onClick={edit} title="Change or remove the second-hand option">
      {label} ✎
    </button>
  );
}
