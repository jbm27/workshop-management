import { useEffect, useState } from 'react';
import { api } from '../api';
import { formatVehicleLabel } from '../utils/customerLabel';

export const ADD_NEW_VEHICLE = '__add_new__';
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
const noteStyle = { padding: '0.5rem 0.75rem', color: 'var(--text-muted)', fontSize: '0.8rem', borderBottom: '1px solid var(--border)' };

/**
 * Typeahead that queries GET /vehicles?q= (or ?customer_id= when the bill-to is known
 * and the box is empty) so plates past the preload cap still appear.
 */
export default function VehicleSearchInput({
  selectedVehicle = null,
  addNewSelected = false,
  customerId = '',
  onSelect,
  onAddNew,
  allowAddNew = false,
  allowNone = false,
  required = false,
  disabled = false,
  placeholder = 'Search registration, make, or model…',
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState([]);
  const [loading, setLoading] = useState(false);

  const q = query.trim();
  const hasSelection = addNewSelected || Boolean(selectedVehicle);
  const ownerId = customerId && !String(customerId).startsWith('__') ? String(customerId) : '';

  useEffect(() => {
    if (!open || hasSelection || (!q && !ownerId)) {
      setOptions([]);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      const params = { limit: SEARCH_LIMIT };
      if (q) params.q = q;
      else if (ownerId) params.customer_id = ownerId;
      api.vehicles
        .list(params)
        .then((rows) => {
          if (!cancelled) setOptions(Array.isArray(rows) ? rows : []);
        })
        .catch(() => {
          if (!cancelled) setOptions([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, q ? DEBOUNCE_MS : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, open, hasSelection, ownerId]);

  const display = addNewSelected
    ? '➕ New vehicle'
    : selectedVehicle
      ? formatVehicleLabel(selectedVehicle)
      : query;

  const pick = (vehicle) => {
    onSelect?.(vehicle);
    setQuery('');
    setOpen(false);
  };

  const emptyHint = q
    ? 'No matching vehicles'
    : ownerId
      ? options.length
        ? "This customer's vehicles — type to search all registered vehicles"
        : 'No vehicles on file for this customer — type to search all registered vehicles'
      : 'Type a registration, make, or model';

  return (
    <div style={{ position: 'relative' }}>
      <input
        type="text"
        placeholder={placeholder}
        value={display}
        disabled={disabled}
        required={required && !addNewSelected && !selectedVehicle}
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
          {!loading && (!q || options.length === 0) && <li style={noteStyle}>{emptyHint}</li>}
          {!loading &&
            options.map((v) => (
              <li
                key={v.id}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(v)}
                style={itemStyle}
              >
                {formatVehicleLabel(v)}
                {v.customer_name && String(v.customer_id) !== ownerId && (
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginLeft: '0.5rem' }}>
                    {v.customer_name}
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
              None
            </li>
          )}
          {allowAddNew && (
            <li
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onAddNew?.(q);
                setQuery('');
                setOpen(false);
              }}
              style={{ ...itemStyle, fontWeight: 500, borderBottom: 'none' }}
            >
              ➕ Add new vehicle
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
