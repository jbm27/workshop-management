import { useEffect, useState } from 'react';
import { api } from '../api';

export default function Customers() {
  const [list, setList] = useState([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState({ name: '', company_name: '', registration_number: '', email: '', phone: '', address: '', notes: '' });
  const [portalUrl, setPortalUrl] = useState('');

  const load = () => {
    setLoadError('');
    return api.customers
      .list(q)
      .then((rows) => {
        setList(rows);
        setLoadError('');
      })
      .catch((err) => {
        console.error(err);
        setList([]);
        setLoadError(
          err.message ||
            'Could not load customers. Start the API on port 3001 (see server folder).',
        );
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    setLoading(true);
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [q]);

  const openCreate = () => {
    setForm({ name: '', company_name: '', registration_number: '', email: '', phone: '', address: '', notes: '' });
    setModal('create');
  };
  const openEdit = (c) => {
    setForm({
      name: c.name,
      company_name: c.company_name || '',
      registration_number: c.registration_number || '',
      email: c.email || '',
      phone: c.phone || '',
      address: c.address || '',
      notes: c.notes || '',
    });
    setModal({ type: 'edit', id: c.id });
  };
  const submit = async (e) => {
    e.preventDefault();
    try {
      if (modal === 'create') await api.customers.create(form);
      else await api.customers.update(modal.id, form);
      setModal(null);
      load();
    } catch (err) {
      alert(err.message);
    }
  };
  const remove = async (id) => {
    if (!confirm('Delete this customer and their vehicles?')) return;
    try {
      await api.customers.delete(id);
      setModal(null);
      load();
    } catch (err) {
      alert(err.message);
    }
  };

  const [portalModal, setPortalModal] = useState(null); // { customer, portal_url, pin_set, pin_set_at, last_login_at }
  const getPortalLink = async (customer) => {
    try {
      const out = await api.customers.portalLink(customer.id);
      setPortalUrl(out.portal_url);
      setPortalModal({ customer, ...out, copied: false });
    } catch (err) {
      alert(err.message);
    }
  };
  const copyPortalLink = async () => {
    try {
      await navigator.clipboard.writeText(portalModal.portal_url);
      setPortalModal((m) => ({ ...m, copied: true }));
    } catch {
      window.prompt('Copy this link:', portalModal.portal_url);
    }
  };
  const whatsappPortalLink = () => {
    const c = portalModal.customer;
    const phone = String(c.phone || '').replace(/\D/g, '').replace(/^0/, '254');
    const text = `Hello${c.name ? ` ${c.name}` : ''}, here is your Chequered Flag customer portal link to follow your vehicle, quotes and invoices: ${portalModal.portal_url}${portalModal.pin_set ? '' : ' (the first time you open it you will choose a PIN to keep it private)'}`;
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
  };
  const resetPortalPin = async () => {
    if (!confirm('Reset this customer\'s portal PIN? They will choose a new one the next time they open their link.')) return;
    try {
      await api.customers.resetPortalPin(portalModal.customer.id);
      setPortalModal((m) => ({ ...m, pin_set: false, pin_set_at: null }));
    } catch (err) {
      alert(err.message);
    }
  };
  const fmtWhen = (s) => (s ? new Date(String(s).replace(' ', 'T') + 'Z').toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : null);

  return (
    <>
      <h1 className="page-title">Customers</h1>
      <div className="search-bar">
        <input
          type="search"
          placeholder="Search by name, email, phone…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button type="button" className="btn primary" onClick={openCreate}>Add customer</button>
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
                <th>Name</th>
                <th>Phone</th>
                <th>Email</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={4}>Loading…</td></tr>}
              {!loading && !loadError && list.length === 0 && <tr><td colSpan={4} className="empty">No customers</td></tr>}
              {!loading && list.map((c) => (
                <tr key={c.id}>
                  <td>
                    {c.company_name ? (
                      <>
                        <strong>{c.company_name}</strong>
                        {c.name && (
                          <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>{c.name}</div>
                        )}
                      </>
                    ) : (
                      c.name
                    )}
                  </td>
                  <td>{c.phone || '—'}</td>
                  <td>{c.email || '—'}</td>
                  <td style={{ width: '1%', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'nowrap', gap: '0.5rem', alignItems: 'center' }}>
                      <button type="button" className="btn" onClick={() => openEdit(c)}>Edit</button>
                      <button type="button" className="btn" onClick={() => getPortalLink(c)}>Portal link</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {portalModal && (
            <div className="modal-overlay" onClick={() => setPortalModal(null)}>
              <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '560px' }}>
                <header>Customer portal · {portalModal.customer.company_name || portalModal.customer.name}</header>
                <div className="body">
                  <p style={{ margin: '0 0 0.6rem' }}>
                    {portalModal.pin_set ? (
                      <span className="portal-pin-pill ok">✓ PIN set</span>
                    ) : (
                      <span className="portal-pin-pill none">No PIN yet</span>
                    )}{' '}
                    <span style={{ color: 'var(--text-muted)', fontSize: '0.88rem' }}>
                      {portalModal.pin_set
                        ? [
                            portalModal.pin_set_at && `set ${fmtWhen(portalModal.pin_set_at)}`,
                            portalModal.last_login_at && `last login ${fmtWhen(portalModal.last_login_at)}`,
                          ]
                            .filter(Boolean)
                            .map((t) => ` · ${t}`)
                            .join('')
                        : ' · they\'ll choose one the first time they open the link'}
                    </span>
                  </p>
                  {portalModal.pin_set && portalModal.signup_name && (
                    <p style={{ margin: '0 0 0.6rem', fontSize: '0.9rem' }}>
                      Set up by <strong>{portalModal.signup_name}</strong>
                      {[portalModal.signup_phone, portalModal.signup_email].filter(Boolean).map((t) => ` · ${t}`).join('')}
                    </p>
                  )}
                  <input type="text" readOnly value={portalModal.portal_url} onFocus={(e) => e.target.select()} style={{ width: '100%' }} />
                  <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: '0.6rem 0 0' }}>
                    The link only works with the customer's PIN. If they forget it, reset it and they'll choose a new one next
                    time they open the link.
                  </p>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.9rem' }}>
                    <button type="button" className="btn primary" onClick={copyPortalLink}>
                      {portalModal.copied ? '✓ Copied' : 'Copy portal link'}
                    </button>
                    <button type="button" className="btn" onClick={whatsappPortalLink} disabled={!portalModal.customer.phone}>
                      Send on WhatsApp
                    </button>
                    {portalModal.pin_set && (
                      <button type="button" className="btn danger" onClick={resetPortalPin}>
                        Reset portal PIN
                      </button>
                    )}
                    <button type="button" className="btn" onClick={() => setPortalModal(null)} style={{ marginLeft: 'auto' }}>
                      Close
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      {modal && (
        <div className="modal-overlay" onClick={() => setModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <header>{modal === 'create' ? 'New customer' : 'Edit customer'}</header>
            <form className="body" onSubmit={submit}>
              <div className="form-group">
                <label>Name *</label>
                <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
                <p style={{ margin: '0.35rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  Contact name for businesses, or the customer name for private individuals.
                </p>
              </div>
              <div className="form-group">
                <label>Company name</label>
                <input
                  value={form.company_name}
                  onChange={(e) => setForm({ ...form, company_name: e.target.value })}
                  placeholder="For business customers"
                />
              </div>
              <div className="form-group">
                <label>Registration number</label>
                <input
                  value={form.registration_number}
                  onChange={(e) => setForm({ ...form, registration_number: e.target.value })}
                  placeholder="Business registration / PIN"
                />
              </div>
              <div className="form-group">
                <label>Phone</label>
                <input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
              </div>
              <div className="form-group">
                <label>Email</label>
                <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
              </div>
              <div className="form-group">
                <label>Address</label>
                <textarea value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} rows={2} />
              </div>
              <div className="form-group">
                <label>Notes</label>
                <textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} />
              </div>
            </form>
            <footer>
              {modal !== 'create' && (
                <button type="button" className="btn danger" onClick={() => remove(modal.id)}>Delete</button>
              )}
              <button type="button" className="btn" onClick={() => setModal(null)}>Cancel</button>
              <button type="submit" className="btn primary" onClick={submit}>Save</button>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}
