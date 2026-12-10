import { useEffect, useState } from 'react';
import { api } from '../api';
import { formatCustomerLabel } from '../utils/customerLabel';

export const ADD_NEW_CUSTOMER = '__add_new__';
const SEARCH_LIMIT = 50;
const DEBOUNCE_MS = 280;

const listStyle = {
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
};
const itemStyle = { padding: '0.5rem 0.75rem', cursor: 'pointer', borderBottom: '1px solid var(--border)' };
const noteStyle = { padding: '0.5rem 0.75rem', color: 'var(--text-muted)' };

/**
 * Typeahead that queries GET /customers?q= so matches past the A–Z page cap still appear.
 * Do not preload a truncated customer list and filter it in the browser.
 */
export default function CustomerSearchInput({
  selectedCustomer = null,
  addNewSelected = false,
  onSelect,
  onAddNew,
  allowAddNew = false,
  allowNone = false,
  noneLabel = 'None',
  required = false,
  disabled = false,
  placeholder = 'Search name, company, phone, or email…',
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState([]);
  const [loading, setLoading] = useState(false);

  const q = query.trim();
  const hasSelection = addNewSelected || Boolean(selectedCustomer);

  useEffect(() => {
    if (!open || hasSelection || !q) {
      setOptions([]);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      api.customers
        .list({ q, limit: SEARCH_LIMIT })
        .then((rows) => {
          if (!cancelled) setOptions(Array.isArray(rows) ? rows : []);
        })
        .catch(() => {
          if (!cancelled) setOptions([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, open, hasSelection]);

  const display = addNewSelected
    ? '➕ New customer'
    : selectedCustomer
      ? formatCustomerLabel(selectedCustomer)
      : query;

  const pick = (customer) => {
    onSelect?.(customer);
    setQuery('');
    setOpen(false);
  };

  return (
    <div style={{ position: 'relative' }}>
      <input
        type="text"
        placeholder={placeholder}
        value={display}
        disabled={disabled}
        required={required && !addNewSelected && !selectedCustomer}
        autoComplete="off"
        onChange={(e) => {
          setQuery(e.target.value);
          if (hasSelection) onSelect?.(null);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 200)}
      />
      {open && (
        <ul style={listStyle}>
          {loading && <li style={noteStyle}>Searching…</li>}
          {!loading && !q && (
            <li style={noteStyle}>Type a name, company, phone, or email</li>
          )}
          {!loading && q && options.length === 0 && (
            <li style={noteStyle}>No matching customers</li>
          )}
          {!loading &&
            options.map((c) => (
              <li
                key={c.id}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c)}
                style={itemStyle}
              >
                {formatCustomerLabel(c)}
                {(c.phone || c.email) && (
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginLeft: '0.5rem' }}>
                    {[c.phone, c.email].filter(Boolean).join(' · ')}
                  </span>
                )}
              </li>
            ))}
          {allowNone && (
            <li
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(null)}
              style={{ ...itemStyle, color: 'var(--text-muted)' }}
            >
              {noneLabel}
            </li>
          )}
          {allowAddNew && (
            <li
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onAddNew?.();
                setQuery('');
                setOpen(false);
              }}
              style={{ ...itemStyle, fontWeight: 500, borderBottom: 'none' }}
            >
              ➕ Add new customer
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
