import { useEffect, useState } from 'react';
import { api } from '../api';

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

/** Short note stored on the quote line: where the estimate came from. */
export function estimateNote(o) {
  return [o.supplier, monthYear(o.date), o.vehicle].filter(Boolean).join(' · ');
}

/**
 * "Past prices" panel under a quote line's description: what we charged last time for this part,
 * genuine (dealer) and aftermarket side by side, best match for this car first. Prices are before any
 * discount, ex VAT. Picking one fills the sale price and marks the line as an estimate.
 */
export default function PartPriceSuggestions({ query, invoiceId, jobId, disabled = false, picked = null, onPick }) {
  const [state, setState] = useState({ loading: false, data: null });
  const q = String(query || '').trim();

  useEffect(() => {
    if (disabled || q.length < 3) {
      setState({ loading: false, data: null });
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setState((s) => ({ ...s, loading: true }));
      api.partPrices
        .search({ q, invoice_id: invoiceId, job_id: jobId })
        .then((data) => !cancelled && setState({ loading: false, data }))
        .catch(() => !cancelled && setState({ loading: false, data: null }));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, invoiceId, jobId, disabled]);

  if (disabled || q.length < 3) return null;
  const options = state.data?.options || [];
  const genuine = options.filter((o) => o.kind === 'genuine');
  const other = options.filter((o) => o.kind !== 'genuine');

  const card = (o) => {
    const isPicked = picked && picked.supplier === o.supplier && Number(picked.price) === Number(o.price);
    return (
      <div key={`${o.supplier}-${o.price}-${o.date}`} className={`pp-card${isPicked ? ' picked' : ''}`}>
        <div className="pp-top">
          <span className="pp-sup">{o.supplier}</span>
          <span className="pp-price">{kes(o.price)}</span>
        </div>
        <div className="pp-meta">
          {o.description} · {o.vehicle || 'car not recorded'}
        </div>
        <div className="pp-meta">
          <span className={`pp-match l${o.level}`}>{MATCH[o.level]}</span> {monthYear(o.date)}
          {o.matches > 1 ? ` · ${o.matches} times` : ''}
          {o.range && o.range[0] !== o.range[1] ? ` · ${kes(o.range[0])}–${kes(o.range[1]).replace('KES ', '')}` : ''}
        </div>
        <button type="button" className="btn pp-use" onClick={() => onPick?.(o)}>
          {isPicked ? '✓ Using this price' : `Use ${kes(o.price)}`}
        </button>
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
      {!state.loading && options.length === 0 && <p className="pp-empty">No past prices found for “{q}”. Try fewer or different words.</p>}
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
 * "Est." tag on a quote line priced from past prices. Clicking it (staff) marks the price as confirmed,
 * e.g. once the supplier has come back with the real price.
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
  return (
    <button
      type="button"
      className="est-tag est-btn"
      title={`${title}. Click once the supplier has confirmed the price.`}
      onClick={async () => {
        if (!window.confirm(`Mark the price of "${item.description}" as confirmed? It will no longer show (est.) / "prices may vary" on the quote.`)) return;
        try {
          await api.invoices.updateItem(item.invoice_id, item.id, { price_estimated: 0 });
          onCleared();
        } catch (e) {
          alert(e.message);
        }
      }}
    >
      Est. ✕
    </button>
  );
}
