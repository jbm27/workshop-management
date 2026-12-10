import { useEffect, useState } from 'react';
import { api } from '../api';

function kes(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return `KES ${Number(n).toLocaleString()}`;
}

/**
 * Shows historical sale-price suggestions while staff type a quote/invoice line description.
 * Hidden when a store item is already linked (stock sell_price wins) or the query is too short.
 */
export default function HistoricalPriceHint({
  query,
  stockItemId = null,
  disabled = false,
  onApplyPrice,
}) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (disabled || stockItemId || String(query || '').trim().length < 2) {
      setResult(null);
      setError('');
      setLoading(false);
      return undefined;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      setError('');
      api.invoices
        .suggestPrice(query)
        .then((data) => {
          if (!cancelled) setResult(data);
        })
        .catch((err) => {
          if (!cancelled) {
            setResult(null);
            setError(err.message || 'Could not load history');
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 280);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, stockItemId, disabled]);

  if (disabled || stockItemId) return null;

  const best = result?.best;
  if (!loading && !error && !best) {
    if (String(query || '').trim().length < 2) return null;
    return (
      <p style={{ margin: '0.35rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
        No matching price history yet — type a known part name or pick a store item.
      </p>
    );
  }

  return (
    <div
      style={{
        marginTop: '0.4rem',
        padding: '0.45rem 0.6rem',
        background: 'var(--surface, #fff)',
        border: '1px solid var(--border, #ddd)',
        borderRadius: 'var(--radius, 4px)',
        fontSize: '0.82rem',
      }}
    >
      {loading && <span style={{ color: 'var(--text-muted)' }}>Looking up past prices…</span>}
      {error && <span style={{ color: 'var(--danger, #b91c1c)' }}>{error}</span>}
      {!loading && best && (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
            <span>
              History match: <strong>{best.sample_description}</strong>
              <span style={{ color: 'var(--text-muted)' }}>
                {' '}
                · {best.count} past line{best.count === 1 ? '' : 's'}
                {best.score != null && best.score < 1 ? ` · score ${best.score}` : ''}
              </span>
            </span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', marginTop: '0.35rem', alignItems: 'center' }}>
            <span style={{ color: 'var(--text-muted)' }}>
              Median {kes(best.median)}
              {best.last != null ? ` · last ${kes(best.last)}` : ''}
              {best.most_common != null ? ` · usual ${kes(best.most_common)}` : ''}
              {best.min != null && best.max != null && best.min !== best.max
                ? ` · range ${kes(best.min)}–${kes(best.max)}`
                : ''}
            </span>
            {typeof onApplyPrice === 'function' && best.suggested_unit_price != null && (
              <button
                type="button"
                className="btn"
                style={{ padding: '0.15rem 0.5rem', fontSize: '0.78rem' }}
                onClick={() => onApplyPrice(best.suggested_unit_price, best)}
              >
                Use median
              </button>
            )}
            {typeof onApplyPrice === 'function' &&
              best.last != null &&
              best.last !== best.suggested_unit_price && (
                <button
                  type="button"
                  className="btn"
                  style={{ padding: '0.15rem 0.5rem', fontSize: '0.78rem' }}
                  onClick={() => onApplyPrice(best.last, best)}
                >
                  Use last
                </button>
              )}
          </div>
        </>
      )}
    </div>
  );
}
