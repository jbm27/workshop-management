import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import CustomerSearchInput from '../components/CustomerSearchInput';
import VehicleSearchInput from '../components/VehicleSearchInput';
import InvoiceLineVatSelect from '../components/InvoiceLineVatSelect';
import StockItemSearchInput from '../components/StockItemSearchInput';
import PartPriceSuggestions, { estimateNote } from '../components/PartPriceSuggestions';
import {
  defaultInvoiceLineVatFields,
  invoiceLineNet,
  invoiceVatLabel,
  parseVatPayload,
  vatFromFormData,
  vatFromElementIds,
  vatModeFromLine,
} from '../utils/invoiceLineVat';
import { enrichItemsWithSectionTotals, isHeaderLine } from '../utils/invoiceLineSections';
import InvoiceSectionHeaderRow from '../components/InvoiceSectionHeaderRow';
import InvoiceLineDragHandle from '../components/InvoiceLineDragHandle';
import { InvoiceLineSubtextView, InvoiceLineSubtextField } from '../components/InvoiceLineSubtext';
import { InvoiceLineDiscountField, InvoiceLineDiscountView, readLineDiscountPercent } from '../components/InvoiceLineDiscount';
import InvoiceTotalsSummary, { formatKes } from '../components/InvoiceTotalsSummary';
import { formatStockItemLabel } from '../utils/stockItemLabel';
import { useInvoiceLineDragReorder } from '../hooks/useInvoiceLineDragReorder';

const EMPTY_CUSTOMER = { name: '', company_name: '', registration_number: '', email: '', phone: '', address: '', notes: '' };
const EMPTY_VEHICLE = { registration: '', make: '', model: '', year: '', vin: '', notes: '' };
const ADD_NEW = '__add_new__';

function emptyStockLineDraft() {
  return { query: '', stockItemId: null, unitPrice: '', purchasePrice: '' };
}

function isLabourLine(it) {
  return String(it?.type || '').toLowerCase() === 'labour';
}

function lineForTotals(it) {
  if (isHeaderLine(it)) return { type: 'header', quantity: 0, unit_price: 0 };
  let vatRate = 16;
  let vatExempt = 0;
  try {
    const vat = parseVatPayload(it);
    vatRate = vat.vat_rate;
    vatExempt = vat.vat_exempt ? 1 : 0;
  } catch {
    vatRate = 16;
    vatExempt = 0;
  }
  return {
    type: it.type,
    quantity: it.quantity,
    unit_price: it.unit_price,
    discount_percent: it.discount_percent,
    vat_rate: vatRate,
    vat_exempt: vatExempt,
  };
}

export default function InvoiceDocumentNew() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialType = searchParams.get('type') === 'quote' ? 'quote' : 'invoice';

  const nextLineId = useRef(1);
  const makeLine = (partial) => ({
    id: nextLineId.current++,
    description: '',
    itemQuery: '',
    stock_item_id: null,
    quantity: 1,
    unit_price: 0,
    purchase_price: 0,
    type: 'other',
    discount_percent: 0,
    subtext: '',
    ...defaultInvoiceLineVatFields(),
    ...partial,
  });

  const [pickedCustomer, setPickedCustomer] = useState(null);
  const [pickedVehicle, setPickedVehicle] = useState(null);
  const [customerId, setCustomerId] = useState('');
  const [vehicleId, setVehicleId] = useState('');
  const [newCustomer, setNewCustomer] = useState({ ...EMPTY_CUSTOMER });
  const [newVehicle, setNewVehicle] = useState({ ...EMPTY_VEHICLE });
  const [type, setType] = useState(initialType);
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [discountPercent, setDiscountPercent] = useState('');
  const [items, setItems] = useState(() => [
    makeLine({ description: 'Labour', itemQuery: 'Labour', type: 'labour', quantity: 1 }),
  ]);
  const [addItem, setAddItem] = useState(false);
  const [addHeader, setAddHeader] = useState(false);
  const [headerTitle, setHeaderTitle] = useState('');
  const addItemFormRef = useRef(null);
  const [lineDraft, setLineDraft] = useState(emptyStockLineDraft);
  const [editingItemId, setEditingItemId] = useState(null);
  const [editingHeaderTitle, setEditingHeaderTitle] = useState('');
  const [editStock, setEditStock] = useState({ query: '', stockItemId: null });
  const [busy, setBusy] = useState(false);

  const isQuote = type === 'quote';
  const isNewCustomer = customerId === ADD_NEW;
  const isNewVehicle = vehicleId === ADD_NEW;
  // Car for the "Past prices" finder: the picked vehicle, or the one being added.
  const finderVehicle = isNewVehicle
    ? { make: newVehicle.make, model: newVehicle.model }
    : pickedVehicle
      ? { make: pickedVehicle.make, model: pickedVehicle.model }
      : null;
  const hasExistingCustomer = Boolean(customerId) && !isNewCustomer;

  const lineDragDisabled = !!editingItemId || addItem || addHeader;
  const lineDrag = useInvoiceLineDragReorder({
    items,
    disabled: lineDragDisabled,
    onReorder: (reordered) => setItems(reordered),
  });

  const totalsItems = useMemo(() => items.map(lineForTotals), [items]);

  const startEdit = (it) => {
    setEditingHeaderTitle('');
    setEditingItemId(it.id);
    if (!isLabourLine(it) && !isHeaderLine(it)) {
      setEditStock({ query: it.description || it.itemQuery || '', stockItemId: it.stock_item_id || null });
    }
  };

  const lineFromAddForm = (fd) => {
    const description = lineDraft.query.trim();
    if (!description) return null;
    const vat = vatFromFormData(fd);
    const quantity = Number(fd.get('quantity')) || 1;
    const unit_price = Number(lineDraft.unitPrice || fd.get('unit_price')) || 0;
    const purchase_price = isQuote ? 0 : Number(lineDraft.purchasePrice || fd.get('purchase_price')) || 0;
    return makeLine({
      description,
      itemQuery: description,
      stock_item_id: lineDraft.stockItemId || null,
      quantity,
      unit_price,
      purchase_price,
      type: lineDraft.stockItemId ? 'part' : 'other',
      subtext: String(fd.get('subtext') || '').trim(),
      discount_percent: Number(fd.get('discount_percent')) || 0,
      ...vatModeFromLine({ vat_rate: vat.vat_rate, vat_exempt: vat.vat_exempt ? 1 : 0 }),
      price_estimated: isQuote && lineDraft.estimated ? 1 : 0,
      price_estimate_note: isQuote && lineDraft.estimated && lineDraft.estimate ? estimateNote(lineDraft.estimate) : null,
      used_price: isQuote && Number(lineDraft.usedPrice) > 0 ? Number(lineDraft.usedPrice) : null,
    });
  };

  const headerFromTitle = (title) => makeLine({ description: title, type: 'header', quantity: 0, unit_price: 0 });

  /** Include an open + Header / + Item form so Create does not drop what the staff just typed. */
  const commitOpenDrafts = () => {
    const extras = [];
    if (addHeader) {
      const title = headerTitle.trim();
      if (title) extras.push(headerFromTitle(title));
    }
    if (addItem && addItemFormRef.current && lineDraft.query.trim()) {
      extras.push(lineFromAddForm(new FormData(addItemFormRef.current)));
    }
    return extras.filter(Boolean);
  };

  const submitAddItem = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    let line;
    try {
      line = lineFromAddForm(fd);
    } catch (err) {
      return alert(err.message);
    }
    if (!line) return alert('Item description is required');
    setItems((rows) => [...rows, line]);
    setAddItem(false);
    setLineDraft(emptyStockLineDraft());
    e.target.reset();
  };

  const submitAddHeader = (e) => {
    e.preventDefault();
    const title = headerTitle.trim();
    if (!title) return alert('Header title is required');
    setItems((rows) => [...rows, headerFromTitle(title)]);
    setAddHeader(false);
    setHeaderTitle('');
  };

  const saveEditedLine = (it) => {
    if (isHeaderLine(it)) {
      const title = editingHeaderTitle.trim();
      if (!title) return alert('Header title is required');
      setItems((rows) => rows.map((row) => (row.id === it.id ? { ...row, description: title } : row)));
      setEditingItemId(null);
      setEditingHeaderTitle('');
      return;
    }
    let vat;
    try {
      vat = vatFromElementIds(`new-item-${it.id}`);
    } catch (err) {
      return alert(err.message);
    }
    const sale = Number(document.getElementById(`new-sale-${it.id}`)?.value) ?? it.unit_price;
    const subtextVal = String(document.getElementById(`new-subtext-${it.id}`)?.value || '').trim();
    const lineDiscount = readLineDiscountPercent(`new-discount-${it.id}`);
    const vatFields = vatModeFromLine({ vat_rate: vat.vat_rate, vat_exempt: vat.vat_exempt ? 1 : 0 });
    if (isLabourLine(it)) {
      setItems((rows) =>
        rows.map((row) =>
          row.id === it.id ? { ...row, unit_price: sale, subtext: subtextVal, discount_percent: lineDiscount, ...vatFields } : row,
        ),
      );
      setEditingItemId(null);
      return;
    }
    const desc = editStock.query.trim();
    if (!desc) return alert('Item description is required');
    const qty = Number(document.getElementById(`new-qty-${it.id}`)?.value) || 1;
    const purchase = isQuote ? 0 : Number(document.getElementById(`new-purchase-${it.id}`)?.value) || 0;
    setItems((rows) =>
      rows.map((row) =>
        row.id === it.id
          ? {
              ...row,
              description: desc,
              itemQuery: desc,
              quantity: qty,
              unit_price: sale,
              purchase_price: purchase,
              stock_item_id: editStock.stockItemId,
              type: editStock.stockItemId ? 'part' : 'other',
              subtext: subtextVal,
              discount_percent: lineDiscount,
              ...vatFields,
            }
          : row,
      ),
    );
    setEditingItemId(null);
  };

  const removeLine = (it) => {
    if (isLabourLine(it)) return;
    if (!confirm(`Remove this line from the ${isQuote ? 'quote' : 'invoice'}?`)) return;
    setItems((rows) => rows.filter((row) => row.id !== it.id));
    if (editingItemId === it.id) setEditingItemId(null);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!customerId) return alert('Select or add a customer');
    if (isNewCustomer && !newCustomer.name?.trim()) return alert('Customer name is required');
    if (isNewVehicle && !newVehicle.registration?.trim()) return alert('Vehicle registration is required');
    let drafts;
    try {
      drafts = commitOpenDrafts();
    } catch (err) {
      return alert(err.message);
    }
    const payloadItems = [...items, ...drafts]
      .map((it) => {
        if (isHeaderLine(it)) {
          const title = String(it.description || it.itemQuery || '').trim();
          if (!title) return null;
          return { description: title, type: 'header' };
        }
        if (!it.description && !(it.unit_price || 0)) return null;
        let vat;
        try {
          vat = parseVatPayload(it);
        } catch (err) {
          throw err;
        }
        return {
          description: it.description,
          quantity: Number(it.quantity) || 1,
          unit_price: Number(it.unit_price) || 0,
          purchase_price: isQuote ? 0 : Number(it.purchase_price) || 0,
          type: it.stock_item_id ? 'part' : it.type || 'other',
          stock_item_id: it.stock_item_id || undefined,
          subtext: String(it.subtext || '').trim() || undefined,
          discount_percent: Number(it.discount_percent) || 0,
          vat_rate: vat.vat_rate,
          vat_exempt: vat.vat_exempt,
          price_estimated: isQuote && it.price_estimated ? 1 : undefined,
          price_estimate_note: isQuote && it.price_estimated ? it.price_estimate_note || undefined : undefined,
          used_price: isQuote && Number(it.used_price) > 0 ? Number(it.used_price) : undefined,
        };
      })
      .filter(Boolean);
    if (payloadItems.length === 0) return alert('Add at least one line item');
    setBusy(true);
    try {
      let resolvedCustomerId = isNewCustomer ? null : Number(customerId);
      if (isNewCustomer) {
        const created = await api.customers.create(newCustomer);
        resolvedCustomerId = created.id;
        setCustomerId(String(created.id));
        setPickedCustomer(created);
      }
      let resolvedVehicleId = isNewVehicle ? null : vehicleId ? Number(vehicleId) : null;
      if (isNewVehicle) {
        const created = await api.vehicles.create({
          ...newVehicle,
          year: newVehicle.year ? Number(newVehicle.year) : null,
          customer_id: resolvedCustomerId,
        });
        resolvedVehicleId = created.id;
        setVehicleId(String(created.id));
        setPickedVehicle(created);
      }
      const created = await api.invoices.create({
        customer_id: resolvedCustomerId,
        vehicle_id: resolvedVehicleId,
        type,
        due_date: dueDate || null,
        notes: notes.trim() || null,
        discount_percent: discountPercent.trim() === '' ? 0 : Number(discountPercent),
        items: payloadItems,
      });
      navigate(`/invoices/${created.id}`);
    } catch (err) {
      alert(err.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const headerColSpan = isQuote ? 4 : 5;
  const emptyColSpan = isQuote ? 7 : 8;

  return (
    <>
      <div style={{ marginBottom: '1rem' }}>
        <Link to="/invoices">← Invoices & quotes</Link>
      </div>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '1rem',
          marginBottom: '1.5rem',
        }}
      >
        <h1 className="page-title" style={{ margin: 0 }}>
          New {isQuote ? 'quote' : 'invoice'}
        </h1>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
          <Link to="/invoices" className="btn">
            Cancel
          </Link>
          <button type="button" className="btn primary" onClick={submit} disabled={busy}>
            {busy ? 'Creating…' : `Create ${isQuote ? 'quote' : 'invoice'}`}
          </button>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Customer</h3>
          <div className="form-group" style={{ position: 'relative', marginBottom: 0 }}>
            <label>Customer *</label>
            <CustomerSearchInput
              selectedCustomer={pickedCustomer}
              addNewSelected={isNewCustomer}
              placeholder="Search or select customer…"
              allowAddNew
              onSelect={(c) => {
                setPickedCustomer(c);
                setCustomerId(c ? String(c.id) : '');
              }}
              onAddNew={() => {
                setPickedCustomer(null);
                setCustomerId(ADD_NEW);
              }}
            />
            {isNewCustomer && (
              <div style={{ borderLeft: '3px solid var(--accent)', paddingLeft: '1rem', marginTop: '0.75rem' }}>
                <div className="form-group">
                  <label>Name *</label>
                  <input
                    value={newCustomer.name}
                    onChange={(e) => setNewCustomer({ ...newCustomer, name: e.target.value })}
                    placeholder="Contact or customer name"
                  />
                </div>
                <div className="form-group">
                  <label>Company name</label>
                  <input
                    value={newCustomer.company_name}
                    onChange={(e) => setNewCustomer({ ...newCustomer, company_name: e.target.value })}
                    placeholder="For business customers"
                  />
                </div>
                <div className="form-group">
                  <label>Registration number</label>
                  <input
                    value={newCustomer.registration_number}
                    onChange={(e) => setNewCustomer({ ...newCustomer, registration_number: e.target.value })}
                    placeholder="Business registration / PIN"
                  />
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <div className="form-group">
                    <label>Phone</label>
                    <input
                      value={newCustomer.phone}
                      onChange={(e) => setNewCustomer({ ...newCustomer, phone: e.target.value })}
                      placeholder="Phone"
                    />
                  </div>
                  <div className="form-group">
                    <label>Email</label>
                    <input
                      type="email"
                      value={newCustomer.email}
                      onChange={(e) => setNewCustomer({ ...newCustomer, email: e.target.value })}
                      placeholder="Email"
                    />
                  </div>
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label>Address</label>
                  <input
                    value={newCustomer.address}
                    onChange={(e) => setNewCustomer({ ...newCustomer, address: e.target.value })}
                    placeholder="Address"
                  />
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Vehicle</h3>
          <div className="form-group" style={{ position: 'relative', marginBottom: 0 }}>
            <label>Vehicle (optional)</label>
            <VehicleSearchInput
              selectedVehicle={pickedVehicle}
              addNewSelected={isNewVehicle}
              customerId={customerId}
              allowAddNew
              allowNone
              placeholder={
                hasExistingCustomer
                  ? "Customer's vehicles — type to search all vehicles (plate, make, model, owner)…"
                  : 'Search all vehicles (plate, make, model, owner)…'
              }
              onSelect={(v) => {
                setPickedVehicle(v);
                setVehicleId(v ? String(v.id) : '');
              }}
              onAddNew={(typed) => {
                setPickedVehicle(null);
                setVehicleId(ADD_NEW);
                setNewVehicle((prev) =>
                  prev.registration
                    ? prev
                    : { ...prev, registration: String(typed || '').trim().toUpperCase() },
                );
              }}
            />
            {isNewVehicle && (
              <div style={{ borderLeft: '3px solid var(--accent)', paddingLeft: '1rem', marginTop: '0.75rem' }}>
                <div className="form-group">
                  <label>Registration (number plate) *</label>
                  <input
                    value={newVehicle.registration}
                    onChange={(e) => setNewVehicle({ ...newVehicle, registration: e.target.value })}
                    placeholder="e.g. KCA 123A"
                  />
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <div className="form-group">
                    <label>Make</label>
                    <input
                      value={newVehicle.make}
                      onChange={(e) => setNewVehicle({ ...newVehicle, make: e.target.value })}
                      placeholder="Make"
                    />
                  </div>
                  <div className="form-group">
                    <label>Model</label>
                    <input
                      value={newVehicle.model}
                      onChange={(e) => setNewVehicle({ ...newVehicle, model: e.target.value })}
                      placeholder="Model"
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <div className="form-group">
                    <label>Year</label>
                    <input
                      type="number"
                      min="1900"
                      max="2100"
                      value={newVehicle.year || ''}
                      onChange={(e) => setNewVehicle({ ...newVehicle, year: e.target.value })}
                      placeholder="Year"
                    />
                  </div>
                  <div className="form-group">
                    <label>VIN</label>
                    <input
                      value={newVehicle.vin}
                      onChange={(e) => setNewVehicle({ ...newVehicle, vin: e.target.value })}
                      placeholder="VIN (optional)"
                    />
                  </div>
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: 0 }}>
                  The new vehicle will be registered under this {isQuote ? 'quote' : 'invoice'}&apos;s customer.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Document</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '0.75rem' }}>
          <div className="form-group" style={{ margin: 0 }}>
            <label>Type</label>
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="quote">Quote</option>
              <option value="invoice">Invoice</option>
            </select>
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label>Due date</label>
            <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </div>
        </div>
      </div>

      <div className="card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: '1rem',
            flexWrap: 'wrap',
            gap: '0.5rem',
          }}
        >
          <h3 style={{ margin: 0 }}>{isQuote ? 'Quote' : 'Invoice'}</h3>
        </div>
        <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: '0 0 0.75rem' }}>
          {isQuote ? (
            <>
              The <strong>Labour</strong> line is always quantity <strong>1</strong>; enter the quoted labour{' '}
              <strong>sale (ex VAT)</strong> as the unit price. Choose VAT per line below. Drag the <strong>⋮⋮</strong>{' '}
              handle to reorder lines and section headers.
            </>
          ) : (
            <>
              The <strong>Labour</strong> line is fixed at quantity 1: enter the labour <strong>sale (ex VAT)</strong> as
              the unit price. Choose VAT per sale line below. Link lines to <strong>store items</strong> via search. Drag
              the <strong>⋮⋮</strong> handle to reorder lines and section headers.
            </>
          )}
        </p>
        {addItem && (
          <form
            ref={addItemFormRef}
            onSubmit={submitAddItem}
            style={{ marginBottom: '1rem', padding: '1rem', background: 'var(--bg)', borderRadius: 'var(--radius)' }}
          >
            <div
              className="form-row-quote"
              style={{
                display: 'grid',
                gridTemplateColumns: isQuote ? '1fr 80px 100px 140px auto' : '1fr 80px 100px 100px 140px auto',
                gap: '0.5rem',
                alignItems: 'end',
              }}
            >
              <div className="form-group" style={{ margin: 0 }}>
                <label>Store item / description</label>
                <StockItemSearchInput
                  query={lineDraft.query}
                  onQueryChange={(q) => setLineDraft((d) => ({ ...d, query: q, stockItemId: null }))}
                  selectedStockItemId={lineDraft.stockItemId}
                  onSelect={(item) =>
                    setLineDraft({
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
              {!isQuote && (
                <div className="form-group" style={{ margin: 0 }}>
                  <label>Purchase (estimate)</label>
                  <input
                    type="number"
                    name="purchase_price"
                    min="0"
                    step="0.01"
                    value={lineDraft.purchasePrice}
                    onChange={(e) => setLineDraft((d) => ({ ...d, purchasePrice: e.target.value }))}
                    placeholder="0"
                  />
                </div>
              )}
              <div className="form-group" style={{ margin: 0 }}>
                <label>Sale (ex VAT)</label>
                <input
                  type="number"
                  name="unit_price"
                  min="0"
                  step="0.01"
                  required
                  value={lineDraft.unitPrice}
                  onChange={(e) => setLineDraft((d) => ({ ...d, unitPrice: e.target.value }))}
                  placeholder="0"
                />
                <InvoiceLineDiscountField />
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label>VAT</label>
                <InvoiceLineVatSelect />
              </div>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button type="submit" className="btn primary">
                  Add
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setAddItem(false);
                    setLineDraft(emptyStockLineDraft());
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
            <InvoiceLineSubtextField />
            {isQuote && (
              <>
                <PartPriceSuggestions
                  query={lineDraft.query}
                  vehicle={finderVehicle}
                  disabled={!!lineDraft.stockItemId}
                  picked={lineDraft.estimated ? lineDraft.estimate : null}
                  onPick={(o) => setLineDraft((d) => ({ ...d, unitPrice: String(o.price), estimate: o, estimated: true }))}
                  onPickUsed={(o) => setLineDraft((d) => ({ ...d, usedPrice: String(o.price) }))}
                />
                <label className="pp-est-row">
                  <input
                    type="checkbox"
                    checked={!!lineDraft.estimated}
                    onChange={(e) => setLineDraft((d) => ({ ...d, estimated: e.target.checked }))}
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
                    value={lineDraft.usedPrice || ''}
                    onChange={(e) => setLineDraft((d) => ({ ...d, usedPrice: e.target.value }))}
                    placeholder="e.g. 6000"
                  />
                  <span style={{ color: 'var(--text-muted)' }}>the customer can choose new or second-hand</span>
                </label>
              </>
            )}
          </form>
        )}
        {addHeader && (
          <form
            onSubmit={submitAddHeader}
            style={{ marginBottom: '1rem', padding: '1rem', background: 'var(--bg)', borderRadius: 'var(--radius)' }}
          >
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'end', flexWrap: 'wrap' }}>
              <div className="form-group" style={{ margin: 0, flex: '1 1 200px' }}>
                <label>Section header</label>
                <input
                  value={headerTitle}
                  onChange={(e) => setHeaderTitle(e.target.value)}
                  placeholder="e.g. FOR CFL - JAN"
                  required
                />
              </div>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button type="submit" className="btn primary">
                  Add header
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setAddHeader(false);
                    setHeaderTitle('');
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          </form>
        )}
        {!addItem && !addHeader && (
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '1rem' }}>
            <button type="button" className="btn" onClick={() => setAddItem(true)}>
              + Item
            </button>
            <span style={{ color: 'var(--border)' }}>|</span>
            <button type="button" className="btn" onClick={() => setAddHeader(true)}>
              + Header
            </button>
          </div>
        )}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th style={{ width: '1.75rem' }} aria-label="Reorder" />
                <th>Item</th>
                <th>Qty</th>
                {!isQuote && <th>Purchase (unit cost)</th>}
                <th>Sale (ex VAT)</th>
                <th>VAT</th>
                <th>Line total (ex VAT)</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && (
                <tr>
                  <td colSpan={emptyColSpan} className="empty">
                    No {isQuote ? 'quote' : 'invoice'} lines yet. Add items above.
                  </td>
                </tr>
              )}
              {enrichItemsWithSectionTotals(items).map((row) => {
                if (row.kind === 'header') {
                  const it = row.item;
                  return (
                    <InvoiceSectionHeaderRow
                      key={it.id}
                      item={it}
                      sectionNet={row.sectionNet}
                      labelColSpan={headerColSpan}
                      formatMoney={formatKes}
                      editable
                      editing={editingItemId === it.id}
                      editTitle={editingHeaderTitle}
                      onEditTitleChange={setEditingHeaderTitle}
                      onStartEdit={() => {
                        setEditingItemId(it.id);
                        setEditingHeaderTitle(it.description || '');
                      }}
                      onSave={() => saveEditedLine(it)}
                      onCancel={() => {
                        setEditingItemId(null);
                        setEditingHeaderTitle('');
                      }}
                      onRemove={() => removeLine(it)}
                      sortable={lineDrag.sortable}
                      dragHandle={
                        <InvoiceLineDragHandle
                          disabled={!lineDrag.sortable}
                          onDragStart={lineDrag.handleDragStart(it.id)}
                          onDragEnd={lineDrag.handleDragEnd}
                        />
                      }
                      rowProps={lineDrag.rowProps(it.id)}
                    />
                  );
                }
                const it = row.item;
                const labour = isLabourLine(it);
                const tot = lineForTotals(it);
                if (editingItemId === it.id) {
                  return (
                    <tr key={it.id} {...lineDrag.rowProps(it.id)}>
                      <InvoiceLineDragHandle
                        disabled={!lineDrag.sortable}
                        onDragStart={lineDrag.handleDragStart(it.id)}
                        onDragEnd={lineDrag.handleDragEnd}
                      />
                      <td>
                        {labour ? (
                          <span style={{ fontWeight: 600 }}>Labour</span>
                        ) : (
                          <StockItemSearchInput
                            query={editStock.query}
                            onQueryChange={(q) => setEditStock((s) => ({ ...s, query: q, stockItemId: null }))}
                            selectedStockItemId={editStock.stockItemId}
                            onSelect={(item) =>
                              setEditStock({
                                query: formatStockItemLabel(item),
                                stockItemId: item.id,
                              })
                            }
                            placeholder="Search store or type description…"
                          />
                        )}
                        <InvoiceLineSubtextField id={`new-subtext-${it.id}`} defaultValue={it.subtext} />
                      </td>
                      <td>
                        {labour ? (
                          <span>1</span>
                        ) : (
                          <input
                            type="number"
                            id={`new-qty-${it.id}`}
                            min="1"
                            step="1"
                            defaultValue={it.quantity}
                            style={{ width: '4rem' }}
                          />
                        )}
                      </td>
                      {!isQuote && (
                        <td>
                          {labour ? (
                            <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>—</span>
                          ) : (
                            <input
                              type="number"
                              id={`new-purchase-${it.id}`}
                              min="0"
                              step="0.01"
                              defaultValue={it.purchase_price ?? 0}
                              style={{ width: '5rem' }}
                            />
                          )}
                        </td>
                      )}
                      <td>
                        <input
                          type="number"
                          id={`new-sale-${it.id}`}
                          min="0"
                          step="0.01"
                          defaultValue={it.unit_price}
                          style={{ width: '5rem' }}
                        />
                        <InvoiceLineDiscountField id={`new-discount-${it.id}`} defaultValue={it.discount_percent} />
                      </td>
                      <td>
                        <InvoiceLineVatSelect
                          idPrefix={`new-item-${it.id}`}
                          defaultFields={
                            it.vat_mode
                              ? { vat_mode: it.vat_mode, vat_rate_custom: it.vat_rate_custom }
                              : vatModeFromLine(it)
                          }
                        />
                      </td>
                      <td>—</td>
                      <td>
                        <button type="button" className="btn primary" onClick={() => saveEditedLine(it)}>
                          Save
                        </button>
                        <button type="button" className="btn" onClick={() => setEditingItemId(null)}>
                          Cancel
                        </button>
                      </td>
                    </tr>
                  );
                }
                return (
                  <tr key={it.id} {...lineDrag.rowProps(it.id)}>
                    <InvoiceLineDragHandle
                      disabled={!lineDrag.sortable}
                      onDragStart={lineDrag.handleDragStart(it.id)}
                      onDragEnd={lineDrag.handleDragEnd}
                    />
                    <td>
                      {labour ? <span style={{ fontWeight: 600 }}>Labour</span> : it.description}
                      {isQuote && !labour && it.price_estimated ? (
                        <span className="est-tag" title={it.price_estimate_note || 'Estimated from past prices'}>
                          Est.
                        </span>
                      ) : null}
                      {isQuote && !labour && Number(it.used_price) > 0 ? (
                        <span className="used-tag">2nd-hand option KES {Math.round(Number(it.used_price)).toLocaleString()}</span>
                      ) : null}
                      <InvoiceLineSubtextView subtext={it.subtext} />
                    </td>
                    <td>{labour ? 1 : it.quantity}</td>
                    {!isQuote && (
                      <td>{labour ? '—' : formatKes(it.purchase_price)}</td>
                    )}
                    <td>
                      {formatKes(it.unit_price)}
                      <InvoiceLineDiscountView discountPercent={it.discount_percent} />
                    </td>
                    <td>{invoiceVatLabel(tot)}</td>
                    <td>
                      <strong>{formatKes(invoiceLineNet(tot))}</strong>
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center' }}>
                        <button type="button" className="btn" onClick={() => startEdit(it)}>
                          Edit
                        </button>
                        {!labour && (
                          <button type="button" className="btn danger" onClick={() => removeLine(it)}>
                            Remove
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {items.length > 0 && (
          <div
            style={{
              marginTop: '1rem',
              padding: '1rem',
              background: 'var(--bg)',
              borderRadius: 'var(--radius)',
              border: '1px solid var(--border)',
            }}
          >
            <h4 style={{ margin: '0 0 0.75rem', fontSize: '0.95rem' }}>
              {isQuote ? 'Quote discount' : 'Invoice discount'}
            </h4>
            <p style={{ margin: '0 0 0.75rem', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              Apply a percentage off the whole {isQuote ? 'quote' : 'invoice'}. Line discounts are applied first.
            </p>
            <div className="form-group" style={{ margin: 0 }}>
              <label>Discount %</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={discountPercent}
                  onChange={(e) => setDiscountPercent(e.target.value)}
                  placeholder="0"
                  style={{ width: '5rem' }}
                />
                <span>%</span>
              </div>
            </div>
          </div>
        )}
        <InvoiceTotalsSummary items={totalsItems} discountPercent={discountPercent} />
        <div
          style={{
            marginTop: '1rem',
            padding: '1rem',
            background: 'var(--bg)',
            borderRadius: 'var(--radius)',
            border: '1px solid var(--border)',
          }}
        >
          <h4 style={{ margin: '0 0 0.5rem', fontSize: '0.95rem' }}>{isQuote ? 'Quote notes' : 'Invoice notes'}</h4>
          <p style={{ margin: '0 0 0.75rem', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
            Additional information for the customer — warranties, terms, or bullet lists. Line breaks are preserved on
            the PDF.
          </p>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={8}
            placeholder={'e.g.\n• Parts warranty: 12 months\n• Labour warranty: 6 months\n• Payment due within 14 days'}
            style={{ width: '100%', resize: 'vertical', minHeight: '8rem', fontFamily: 'inherit', lineHeight: 1.45 }}
          />
        </div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '2rem' }}>
        <Link to="/invoices" className="btn">
          Cancel
        </Link>
        <button type="button" className="btn primary" onClick={submit} disabled={busy}>
          {busy ? 'Creating…' : `Create ${isQuote ? 'quote' : 'invoice'}`}
        </button>
      </div>
    </>
  );
}
