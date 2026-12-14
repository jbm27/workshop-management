import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';

export default function Invoices() {
  const [list, setList] = useState([]);
  const [type, setType] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);

  const load = () =>
    api.invoices
      .list({ type: type || undefined, q: search.trim() || undefined, limit: 200 })
      .then(setList)
      .catch(console.error)
      .finally(() => setLoading(false));

  useEffect(() => {
    setLoading(true);
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [type, search]);

  return (
    <>
      <h1 className="page-title">Invoices & quotes</h1>
      <div className="search-bar">
        <input
          type="search"
          placeholder="Search by number, customer, vehicle, description…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ flex: '1 1 200px', minWidth: '12rem', maxWidth: '28rem' }}
        />
        <select value={type} onChange={(e) => setType(e.target.value)} className="btn" style={{ width: 'auto' }}>
          <option value="">All types</option>
          <option value="invoice">Invoice</option>
          <option value="quote">Quote</option>
        </select>
        <Link to="/invoices/new?type=quote" className="btn">New quote</Link>
        <Link to="/invoices/new?type=invoice" className="btn primary">New invoice</Link>
      </div>
      <div className="card">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Customer</th>
                <th>Vehicle</th>
                <th>Description</th>
                <th>Created</th>
                <th>Total</th>
                <th>Balance</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={8}>Loading…</td></tr>}
              {!loading && list.length === 0 && <tr><td colSpan={8} className="empty">No invoices or quotes</td></tr>}
              {!loading && list.length >= 200 && (
                <tr>
                  <td colSpan={8} style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                    Showing the 200 most recent. Refine with search or type filter to find older documents.
                  </td>
                </tr>
              )}
              {!loading && list.map((i) => {
                const isInv = i.type === 'invoice';
                const bal = isInv ? Number(i.balance) : null;
                const vehicleLabel = [i.registration, i.vehicle_make, i.vehicle_model].filter(Boolean).join(' ');
                const description = String(i.job_description || i.notes || '').split('\n')[0].trim();
                return (
                  <tr key={i.id}>
                    <td>
                      <Link to={`/invoices/${i.id}`}>
                        <strong>{i.invoice_number}</strong>
                      </Link>
                    </td>
                    <td>{i.customer_name}</td>
                    <td style={{ color: vehicleLabel ? undefined : 'var(--text-muted)' }}>{vehicleLabel || '—'}</td>
                    <td className="inv-list-desc" title={description || undefined}>
                      {description ? (
                        <span className="inv-list-desc-text">{description}</span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {i.created_at ? new Date(i.created_at).toLocaleDateString() : '—'}
                    </td>
                    <td>KES {Number(i.total || 0).toLocaleString()}</td>
                    <td>
                      {isInv ? (
                        bal < 0 ? (
                          <span style={{ color: '#b45309', fontWeight: 600 }} title="Paid more than the total">
                            Overpaid KES {Math.abs(bal).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                          </span>
                        ) : (
                          <span style={{ fontWeight: bal > 0 ? 600 : undefined }}>KES {bal.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
                        )
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                    <td>
                      <Link to={`/invoices/${i.id}`} className="btn" style={{ padding: '0.25rem 0.6rem', fontSize: '0.875rem' }}>View</Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
