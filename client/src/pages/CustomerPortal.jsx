import { Fragment, useEffect, useRef, useState } from 'react';
import { Routes, Route, useParams, Link } from 'react-router-dom';
import { api } from '../api';
import { testDriveComputedRows, handoverComputed, formatKmDelta } from '../utils/jobMileageFuel';
import { enrichItemsWithSectionTotals, isHeaderLine } from '../utils/invoiceLineSections';
import { partCanBeFitted, partFlagOn, visiblePartRows } from '../utils/portalJobProgress';
import { invoiceLineNet, computeInvoiceTotalsFromLines } from '../utils/invoiceLineVat';
import InvoiceTotalsSummary from '../components/InvoiceTotalsSummary';
import { InvoiceLineSubtextView } from '../components/InvoiceLineSubtext';
import { InvoiceLineDiscountView } from '../components/InvoiceLineDiscount';
import { LineProgressToggle, LineProgressSteps, JobProgressBar, VehicleTestedTick } from '../components/LineProgress';
import { isTrackableLine, formatStageDate, jobProgressSummary } from '../utils/lineProgress';
import {
  whatsappWithText,
  PHONE_TEL,
  PHONE_DISPLAY,
  MAPS,
  VEHICLE_HIRE,
  GOOGLE_REVIEW_URL,
} from '../components/PortalShell';

/**
 * Keeps an open portal page up to date with what the workshop changes (new quote items, ticks,
 * payments): refreshes every 30 seconds while the page is visible, and straight away when the
 * customer comes back to the tab / app. Refresh errors are ignored (the next one will retry).
 */
const PORTAL_REFRESH_MS = 30000;
function usePortalAutoRefresh(refresh, deps) {
  useEffect(() => {
    const run = () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const p = refresh();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        /* ignore */
      }
    };
    const timer = setInterval(run, PORTAL_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') run();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', run);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', run);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Small "Copy" button for till / account numbers. */
function CopyButton({ value, label = 'Copy' }) {
  const [copied, setCopied] = useState(false);
  if (!value) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(String(value));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      window.prompt('Copy this:', String(value));
    }
  };
  return (
    <button type="button" className="cf-copy" onClick={copy} aria-label={`${label} ${value}`}>
      {copied ? 'Copied ✓' : label}
    </button>
  );
}

/** How to pay an outstanding balance: M-Pesa till and bank details, with copy buttons. */
function PaymentDetails({ details, balance, reference }) {
  if (!details || !(Number(balance) > 0)) return null;
  const { mpesa_till: till, bank, terms } = details;
  return (
    <div className="cf-pay">
      <div className="cf-pay-head">
        <span className="cf-eyebrow-sm">How to pay</span>
        <span>
          Balance <strong>{kes(balance)}</strong>
          {reference ? <> · use <strong>{reference}</strong> as the reference</> : null}
        </span>
      </div>
      <div className="cf-pay-grid">
        {till && (
          <div className="cf-pay-box">
            <div className="cf-pay-title">M-Pesa · Buy Goods</div>
            <div className="cf-pay-row">
              Till number <strong className="cf-pay-num">{till}</strong> <CopyButton value={till} />
            </div>
          </div>
        )}
        {bank && (
          <div className="cf-pay-box">
            <div className="cf-pay-title">Bank transfer · {bank.name}</div>
            <div className="cf-pay-row">
              Account <strong className="cf-pay-num">{bank.account_number}</strong> <CopyButton value={bank.account_number} />
            </div>
            <div className="cf-pay-sub">
              {[bank.account_name, bank.branch ? `${bank.branch} branch` : null, bank.swift_code ? `SWIFT ${bank.swift_code}` : null]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
        )}
      </div>
      {terms && <div className="cf-pay-sub">Terms: {terms}. Cheque payments must clear before collection.</div>}
    </div>
  );
}

/**
 * Payments section for an invoice: "Paid in full" once settled; otherwise how to pay (M-Pesa till /
 * bank), a form for the M-Pesa confirmation code, the codes waiting for us to confirm, and the history.
 */
function PortalPaySection({ token, invoice, details, onSubmitted, compact = false }) {
  const [showBank, setShowBank] = useState(false);
  const balance = Number(invoice?.balance) || 0;
  const claims = invoice?.payment_claims || [];
  const pending = claims.filter((c) => c.status === 'pending');
  const rejected = balance > 0 ? claims.filter((c) => c.status === 'rejected') : [];
  const pendingTotal = pending.reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const toConfirm = Math.max(0, Math.round((balance - pendingTotal) * 100) / 100);
  const [code, setCode] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [sent, setSent] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    setSent('');
    const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length !== 10) {
      setErr('The M-Pesa confirmation code is 10 letters and numbers, e.g. SKL7ABC123.');
      return;
    }
    const amt = amount === '' ? toConfirm : Number(amount);
    if (!(amt > 0)) {
      setErr('Enter the amount you paid.');
      return;
    }
    try {
      setBusy(true);
      await api.customerPortal.submitPaymentClaim(token, invoice.id, { mpesa_code: clean, amount: amt });
      setCode('');
      setAmount('');
      setSent(clean);
      await onSubmitted?.();
    } catch (ex) {
      setErr(ex.message || 'Could not send the code');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {balance <= 0 ? (
        <div className="cf-paid-full">
          <span className="cf-paid-full-tick" aria-hidden="true">✓</span>
          <div>
            <strong>Paid in full</strong>
            <div className="cf-pay-sub">Thank you. {kes(invoice.amount_paid)} received for {invoice.invoice_number}.</div>
          </div>
        </div>
      ) : (
        <>
          {!compact && (<div className="cf-pay-summary">
            <div>
              <span className="cf-muted">Total</span>
              <strong>{kes(invoice.total)}</strong>
            </div>
            <div>
              <span className="cf-muted">Paid</span>
              <strong>{kes(invoice.amount_paid)}</strong>
            </div>
            <div className="cf-pay-summary-due">
              <span className="cf-muted">Balance due</span>
              <strong>{kes(balance)}</strong>
            </div>
          </div>)}
          {details?.mpesa_till && (
            <div className="cf-pay cf-mpesa">
              <div className="cf-pay-title">Pay with M-Pesa · Buy Goods and Services</div>
              <div className="cf-pay-row" style={{ marginBottom: '0.45rem' }}>
                Till number <strong className="cf-pay-num cf-pay-till">{details.mpesa_till}</strong>{' '}
                <CopyButton value={details.mpesa_till} />
              </div>
              <ol className="cf-mpesa-steps">
                <li>Open M-Pesa and choose <strong>Lipa na M-Pesa</strong> → <strong>Buy Goods and Services</strong>.</li>
                <li>Enter till number <strong>{details.mpesa_till}</strong> and the amount ({kes(toConfirm || balance)}).</li>
                <li>Enter your PIN and send. You will get an SMS with a confirmation code.</li>
                <li>Enter that code below so we can match your payment.</li>
              </ol>
              <form className="cf-claim-form" onSubmit={submit}>
                <label>
                  <span>M-Pesa confirmation code</span>
                  <input
                    value={code}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                    placeholder="e.g. SKL7ABC123"
                    maxLength={14}
                    autoCapitalize="characters"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="M-Pesa confirmation code"
                  />
                </label>
                <label>
                  <span>Amount paid (KES)</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="1"
                    step="0.01"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder={String(toConfirm || balance)}
                    aria-label="Amount paid"
                  />
                </label>
                <button type="submit" className="btn primary" disabled={busy}>
                  {busy ? 'Sending…' : 'Submit payment'}
                </button>
              </form>
              {err && <div className="cf-claim-err">{err}</div>}
              {sent && (
                <div className="cf-claim-ok">
                  Thanks, we've received code <strong>{sent}</strong>. We'll confirm it shortly and this page will update.
                </div>
              )}
            </div>
          )}
          {compact ? (
            <>
              <button type="button" className="wc-deposit" onClick={() => setShowBank((v) => !v)} aria-expanded={showBank}>
                {showBank ? 'Hide bank details' : 'Pay by bank transfer instead'}
              </button>
              {showBank && (
                <PaymentDetails details={details ? { ...details, mpesa_till: null } : null} balance={balance} reference={invoice.invoice_number} />
              )}
            </>
          ) : (
            <PaymentDetails details={details ? { ...details, mpesa_till: null } : null} balance={balance} reference={invoice.invoice_number} />
          )}
        </>
      )}

      {(pending.length > 0 || rejected.length > 0) && (
        <ul className="cf-claims">
          {pending.map((c) => (
            <li key={c.id} className="cf-claim cf-claim-pending">
              <span className="cf-claim-status">⏳ Awaiting confirmation</span>
              <span>
                M-Pesa <strong>{c.mpesa_code}</strong> · {kes(c.amount)}
              </span>
              <span className="cf-muted">sent {new Date(c.created_at.replace(' ', 'T') + 'Z').toLocaleString()}</span>
            </li>
          ))}
          {rejected.map((c) => (
            <li key={c.id} className="cf-claim cf-claim-rejected">
              <span className="cf-claim-status">✕ Not matched</span>
              <span>
                M-Pesa <strong>{c.mpesa_code}</strong> · {kes(c.amount)}
              </span>
              <span className="cf-muted">
                {String(c.reject_reason || 'We could not find this payment').replace(/[.\s]*$/, '.')} Please check the code or call us on {PHONE_DISPLAY}.
              </span>
            </li>
          ))}
        </ul>
      )}

      <h4 className="cf-pay-history-title">Payment history</h4>
      <PaymentHistoryTable payments={invoice.payments} />
    </>
  );
}

/** "Say thank you": the customer can tip the mechanics who worked on their car (M-Pesa, confirmed by the office). */
function PortalTipSection({ token, job, till, onSent }) {
  const tipping = job.tipping;
  const [amount, setAmount] = useState('');
  const [other, setOther] = useState(false);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [sent, setSent] = useState(false);
  if (!tipping || (!tipping.open && !(tipping.tips || []).length)) return null;
  const names = tipping.mechanics || [];
  const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}` : names[0] || 'our mechanics';
  const confirmed = (tipping.tips || []).filter((t) => t.status === 'confirmed');
  const pending = (tipping.tips || []).filter((t) => t.status === 'pending');
  const rejected = (tipping.tips || []).filter((t) => t.status === 'rejected');

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    const amt = Number(amount);
    if (!(amt >= 10)) return setErr('Choose or enter the amount you sent.');
    const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length !== 10) return setErr('The M-Pesa confirmation code is 10 letters and numbers, e.g. SKL7ABC123.');
    setBusy(true);
    try {
      await api.customerPortal.sendTip(token, job.id, { amount: amt, mpesa_code: clean, message: message.trim() || undefined });
      setSent(true);
      setCode('');
      setMessage('');
      setAmount('');
      setOther(false);
      await onSent?.();
    } catch (ex) {
      setErr(ex.message || 'Could not send');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card cf-tip" id="portal-tip">
      <div className="cf-tip-head">
        <span className="cf-tip-icon" aria-hidden="true">🙏</span>
        <div>
          <h3 className="cf-tip-title">Say thank you to {who}</h3>
          <p className="cf-tip-lead">
            Happy with the work? You can leave a tip for the {names.length > 1 ? 'mechanics' : 'mechanic'} who looked after your car.
            Every shilling goes to {names.length > 1 ? 'them' : names[0] || 'them'}. Even a small tip means a lot.
          </p>
        </div>
      </div>
      {confirmed.length > 0 && (
        <div className="cf-tip-thanks">
          ✓ Thank you! {who} received your tip of{' '}
          {kes(confirmed.reduce((t, x) => t + Number(x.amount || 0), 0))}.
        </div>
      )}
      {tipping.open && (
        <form className="cf-tip-form" onSubmit={submit}>
          <div className="cf-tip-amounts" role="group" aria-label="Tip amount">
            {[200, 500, 1000].map((a) => (
              <button
                key={a}
                type="button"
                className={`cf-tip-chip${!other && Number(amount) === a ? ' on' : ''}`}
                onClick={() => {
                  setOther(false);
                  setAmount(String(a));
                }}
              >
                KES {a.toLocaleString()}
              </button>
            ))}
            <button
              type="button"
              className={`cf-tip-chip${other ? ' on' : ''}`}
              onClick={() => {
                setOther(true);
                setAmount('');
              }}
            >
              Other
            </button>
            {other && (
              <input
                type="number"
                inputMode="numeric"
                min="10"
                className="cf-tip-other"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="Amount (KES)"
                aria-label="Tip amount in KES"
                autoFocus
              />
            )}
          </div>
          <ol className="cf-mpesa-steps">
            <li>
              In M-Pesa choose <strong>Lipa na M-Pesa → Buy Goods</strong>, till <strong>{till || '211143'}</strong>
              {amount ? <>, amount <strong>KES {Number(amount).toLocaleString()}</strong></> : null}.
            </li>
            <li>Enter the confirmation code from your SMS below.</li>
          </ol>
          <div className="cf-claim-form">
            <label>
              <span>M-Pesa confirmation code</span>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                placeholder="e.g. SKL7ABC123"
                maxLength={14}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                aria-label="M-Pesa confirmation code for the tip"
              />
            </label>
            <label>
              <span>Message (optional)</span>
              <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="e.g. Thanks for the quick fix!" maxLength={300} />
            </label>
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? 'Sending…' : 'Send tip'}
            </button>
          </div>
          {err && <div className="cf-claim-err">{err}</div>}
          {sent && <div className="cf-claim-ok">Thank you! We'll pass it on to {who} as soon as we've confirmed it.</div>}
        </form>
      )}
      {(pending.length > 0 || rejected.length > 0) && (
        <ul className="cf-claims">
          {pending.map((t) => (
            <li key={t.id} className="cf-claim cf-claim-pending">
              <span className="cf-claim-status">⏳ Tip awaiting confirmation</span>
              <span>
                M-Pesa <strong>{t.mpesa_code}</strong> · {kes(t.amount)}
              </span>
            </li>
          ))}
          {rejected.map((t) => (
            <li key={t.id} className="cf-claim cf-claim-rejected">
              <span className="cf-claim-status">✕ Tip not matched</span>
              <span>
                M-Pesa <strong>{t.mpesa_code}</strong> · {kes(t.amount)}
              </span>
              <span className="cf-muted">{t.reject_reason}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Small "Invoice" line on the job page: number, total and the PDF download (or when it'll be available). */
/**
 * Small invoice card: the parts on the invoice that the customer approved from the quote, the total,
 * and the PDF (locked until staff set the job to Completed).
 */
function InvoiceDownloadCard({ job, token }) {
  const inv = job.invoice;
  if (!inv || job.is_goodwill) return null;
  const approvedQuote = (job.quote?.items || []).filter((q) => !isHeaderLine(q) && isQuoteLineApproved(q));
  const approvedIds = new Set(approvedQuote.map((q) => Number(q.id)));
  const approvedDescs = new Set(approvedQuote.map((q) => normDesc(q.description)));
  const parts = (inv.items || []).filter(
    (i) =>
      !isHeaderLine(i) &&
      !isLabourLine(i) &&
      ((i.quote_item_id != null && approvedIds.has(Number(i.quote_item_id))) || approvedDescs.has(normDesc(i.description))),
  );
  return (
    <section className="card inv-mini">
      <div className="inv-mini-top">
        <div>
          <div className="inv-mini-title">Invoice {inv.invoice_number}</div>
          <div className="cf-muted">
            {kes(inv.total)} inc VAT
            {Number(inv.balance) > 0 ? ` · balance ${kes(inv.balance)}` : Number(inv.total) > 0 ? ' · paid ✓' : ''}
          </div>
        </div>
        <PdfLink token={token} doc={inv} label="Download PDF" />
      </div>
      {parts.length > 0 && (
        <div className="inv-mini-parts">
          <div className="inv-mini-sub">Parts you approved from the quote ({parts.length}) · ex VAT</div>
          {parts.map((it) => (
            <div key={it.id} className="inv-mini-row">
              <span>
                {it.description}
                {Number(it.quantity) !== 1 ? <span className="cf-muted"> × {Number(it.quantity)}</span> : null}
              </span>
              <span>{kes(invoiceLineNet(it))}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* ---------- Job page: "How it's going" + "Work & costs" ---------- */

const normDesc = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
const isReleasedStatus = (st) => st === 'vehicle_released' || st === 'completed';

/** Progress bar with the job's tasks inside it (replaces the separate Tasks section). */
function HowItsGoing({ job }) {
  const tasks = job.tasks || [];
  const summary = jobProgressSummary(job.invoice?.items, tasks, !!job.vehicle_tested_at);
  if (!summary && !tasks.length) return null;
  const done = isReleasedStatus(job.status);
  const percent = summary?.percent ?? 0;
  const tasksDone = tasks.filter(isTaskCompleted).length;
  const bits = [];
  if (summary?.lines) bits.push(`${summary.complete} of ${summary.lines} item${summary.lines === 1 ? '' : 's'} done`);
  bits.push(job.vehicle_tested_at ? `tested ${formatPortalDate(job.vehicle_tested_at)} ✓` : 'not yet tested');
  return (
    <section className="card wc-card">
      <div className="wc-h">
        <h2>{done ? 'How it went' : "How it's going"}</h2>
        {tasks.length > 0 && (
          <span className="cf-muted">
            {tasksDone} of {tasks.length} task{tasks.length === 1 ? '' : 's'} done
          </span>
        )}
      </div>
      <div className="wc-bar">
        <span style={{ width: `${percent}%`, background: percent >= 100 ? '#16a34a' : undefined }} />
      </div>
      <div className="cf-muted wc-bar-sub">
        {percent}% · {bits.join(' · ')}
      </div>
      {tasks.length > 0 && (
        <ul className="wc-tasks">
          {tasks.map((t) => {
            const d = isTaskCompleted(t);
            return (
              <li key={t.id} className={d ? 'done' : undefined}>
                <span className="wc-tick" aria-hidden="true">{d ? '✓' : ''}</span>
                {t.description}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Where an approved / workshop line is up to, in one short label. */
function lineStatusPill(item) {
  const st = item?.progress?.stages;
  if (!st) return null;
  if (st.fitted?.done) return <span className="wc-pill f">✓ Fitted</span>;
  if (st.received?.done) return <span className="wc-pill r">Parts arrived · fitting</span>;
  if (st.lpo_issued?.done) return <span className="wc-pill w">Waiting for parts</span>;
  return <span className="wc-pill x">To do</span>;
}

/**
 * One list of the work and one total, instead of separate Quote / Invoice / Payments sections.
 * While the car is in: needs approval / approved, being done / added by the workshop / declined, with
 * "Total so far". Once it's released: the final invoice with PDF and M-Pesa payment.
 */
function WorkAndCosts({ job, token, allowApprove, onToggleApprove, onApproveAll, paymentDetails, onPaid }) {
  const [showDeposit, setShowDeposit] = useState(false);
  const quote = job.quote;
  const invoice = job.invoice;
  if (!quote && !invoice) return null;
  const released = isReleasedStatus(job.status);
  const qLines = (quote?.items || []).filter((i) => !isHeaderLine(i));
  const invLines = (invoice?.items || []).filter((i) => !isHeaderLine(i));
  // A quote line the workshop already put on the invoice shows once, under "being done", not here too.
  const pending = quoteLinesAwaiting(quote, invoice);
  const declined = qLines.filter(
    (q) => !isLabourLine(q) && isQuoteLineDeclined(q) && !isQuoteLineApproved(q) && !quoteLineOnInvoice(q, invoice),
  );
  // Only quote lines the customer approved count as "approved"; an item the workshop put on the
  // invoice before approval is shown under "Added by the workshop".
  const quoteDescs = new Set(qLines.filter((q) => isQuoteLineApproved(q)).map((q) => normDesc(q.description)));
  const linkedQuoteIds = new Set(invLines.map((i) => i.quote_item_id).filter((v) => v != null).map(Number));
  const fromQuote = (i) => i.quote_item_id != null || quoteDescs.has(normDesc(i.description));
  const onInvoiceDescs = new Set(invLines.map((i) => normDesc(i.description)));
  const approvedNotYetOnInvoice = qLines.filter(
    (q) =>
      isQuoteLineApproved(q) &&
      (invoice ? !linkedQuoteIds.has(Number(q.id)) && !onInvoiceDescs.has(normDesc(q.description)) && !(isLabourLine(q)) : true),
  );
  const approvedRows = [...invLines.filter((i) => isLabourLine(i) || fromQuote(i)), ...approvedNotYetOnInvoice];
  const notYetIds = new Set(approvedNotYetOnInvoice.map((q) => q.id));
  const workshopRows = invLines.filter((i) => !isLabourLine(i) && !fromQuote(i));
  const totals = invoice
    ? { total: Number(invoice.total) || 0, tax: Number(invoice.tax_amount) || 0 }
    : (() => {
        const t = computeInvoiceTotalsFromLines(approvedRows);
        return { total: Number(t.total) || 0, tax: Number(t.tax_amount ?? t.tax) || 0 };
      })();
  const pendingTotal = Number(computeInvoiceTotalsFromLines(pending).total) || 0;
  const balance = Number(invoice?.balance) || 0;

  const row = (it, extra) => (
    <div key={`${it.invoice_id || 'q'}-${it.id}`} className={`wc-row${extra?.declined ? ' dec' : ''}`}>
      <div>
        <div className="wc-n">{isLabourLine(it) ? 'Labour' : it.description}</div>
        {it.subtext && !isLabourLine(it) ? <div className="wc-s">{it.subtext}</div> : null}
        {extra?.sub ? <div className="wc-s">{extra.sub}</div> : null}
        {extra?.pill}
      </div>
      <div className="wc-p">{kes(invoiceLineNet(it))}</div>
      {extra?.buttons ? <div className="wc-btns">{extra.buttons}</div> : null}
    </div>
  );
  const approveBtn = (it, label = 'Approve') => (
    <button
      type="button"
      className="btn primary cf-btn-sm"
      onClick={() => {
        if (!window.confirm(`Approve "${it.description}"? Once approved it can't be changed here.`)) return;
        onToggleApprove(quote.id, it.id, true);
      }}
    >
      {label}
    </button>
  );

  /* ----- Once the car is ready: the final invoice ----- */
  if (released) {
    const notIncluded = [...pending, ...declined].map((q) => q.description);
    return (
      <section className="card wc-card" id="portal-quote">
        <div className="wc-h">
          <h2>Your invoice</h2>
        </div>
        {invoice ? (
          <>
            <div className="cf-muted">{invoice.invoice_number} · prices ex VAT</div>
            {invLines.map((it) => row(it, { sub: !isLabourLine(it) && !fromQuote(it) ? 'Added by the workshop' : null }))}
            <div className="wc-tot">
              <span>
                Total <span className="cf-muted">(includes VAT {kes(totals.tax)})</span>
              </span>
              <b>{kes(totals.total)}</b>
            </div>
            {balance > 0 && (
              <p className="wc-balance">
                {Number(invoice.amount_paid) > 0 ? <>Paid {kes(invoice.amount_paid)} · </> : null}
                <b>Balance to pay {kes(balance)}</b>
              </p>
            )}
            {notIncluded.length > 0 && (
              <p className="wc-note">Not included: {notIncluded.join(', ')} (you didn't approve {notIncluded.length === 1 ? 'it' : 'them'}).</p>
            )}
            <div className="wc-pay">
              <PortalPaySection token={token} invoice={invoice} details={paymentDetails} onSubmitted={onPaid} compact />
            </div>
          </>
        ) : (
          <p className="cf-muted">Your invoice is being prepared.</p>
        )}
      </section>
    );
  }

  /* ----- While the car is in ----- */
  return (
    <section className="card wc-card" id="portal-quote">
      <div className="wc-h">
        <h2>Work &amp; costs</h2>
        <span className="cf-muted">prices ex VAT</span>
      </div>

      {allowApprove && pending.length > 0 && (
        <div className="wc-grp need">
          <div className="wc-grp-h">⚠ Needs your approval ({pending.length})</div>
          {pending.map((it) =>
            row(it, {
              buttons: (
                <>
                  {approveBtn(it)}
                  <button
                    type="button"
                    className="btn cf-btn-sm cf-decline-btn"
                    onClick={() => {
                      if (!window.confirm(`Decline "${it.description}"? We won't go ahead with it. You can change your mind later.`)) return;
                      onToggleApprove(quote.id, it.id, false);
                    }}
                  >
                    Decline
                  </button>
                </>
              ),
            }),
          )}
          {pending.length >= 2 && (
            <button
              type="button"
              className="btn primary"
              style={{ marginTop: '0.5rem' }}
              onClick={() => {
                if (!window.confirm(`Approve all ${pending.length} items? Once approved they can't be changed here.`)) return;
                onApproveAll(quote.id);
              }}
            >
              Approve all {pending.length}
            </button>
          )}
        </div>
      )}

      {approvedRows.length > 0 && (
        <div className="wc-grp">
          <div className="wc-grp-h">Approved · being done ({approvedRows.length})</div>
          {approvedRows.map((it) =>
            row(it, {
              pill: isLabourLine(it) ? null : notYetIds.has(it.id) ? <span className="wc-pill x">Approved</span> : lineStatusPill(it),
            }),
          )}
        </div>
      )}

      {workshopRows.length > 0 && (
        <div className="wc-grp">
          <div className="wc-grp-h">Added by the workshop ({workshopRows.length})</div>
          {workshopRows.map((it) => row(it, { sub: 'Small item added while working on your car', pill: lineStatusPill(it) }))}
        </div>
      )}

      {declined.length > 0 && (
        <div className="wc-grp">
          <div className="wc-grp-h">You declined ({declined.length})</div>
          {declined.map((it) =>
            row(it, {
              declined: true,
              sub: allowApprove ? 'You can still approve it' : null,
              buttons: allowApprove ? approveBtn(it, 'Approve after all') : null,
            }),
          )}
        </div>
      )}

      {approvedRows.length === 0 && workshopRows.length === 0 && pending.length === 0 && (
        <p className="cf-muted">We're preparing the list of work. It will appear here.</p>
      )}

      <div className="wc-tot">
        <span>
          Total so far <span className="cf-muted">inc VAT</span>
        </span>
        <b>{kes(totals.total)}</b>
      </div>
      {allowApprove && pending.length > 0 && (
        <p className="wc-note">
          If you approve the {pending.length === 1 ? 'item' : `${pending.length} items`} above, the total becomes{' '}
          <b>{kes(totals.total + pendingTotal)}</b>. Your final invoice appears here when the car is ready.
        </p>
      )}
      {invoice && Number(invoice.amount_paid) > 0 && (
        <p className="wc-note">
          Paid so far {kes(invoice.amount_paid)}
          {balance > 0 ? ` · balance ${kes(balance)}` : ''}
        </p>
      )}
      {invoice && balance > 0 && (
        <>
          <button type="button" className="wc-deposit" onClick={() => setShowDeposit((v) => !v)} aria-expanded={showDeposit}>
            {showDeposit ? 'Hide payment details' : 'Pay a deposit by M-Pesa'}
          </button>
          {showDeposit && (
            <div className="wc-pay">
              <PortalPaySection token={token} invoice={invoice} details={paymentDetails} onSubmitted={onPaid} compact />
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Short meta line for the Payments drop-down header. */
function paymentsMeta(invoice) {
  if (!invoice) return '';
  if (!(Number(invoice.balance) > 0)) return `Paid in full ✓ · ${kes(invoice.amount_paid)}`;
  const pending = (invoice.payment_claims || []).filter((c) => c.status === 'pending').length;
  return [`${kes(invoice.balance)} due`, pending ? 'awaiting confirmation' : 'pay by M-Pesa'].join(' · ');
}

/**
 * "Download PDF" link for a quote / invoice. A job's invoice can only be downloaded once the job is
 * completed (so customers never keep a half-finished invoice); until then a note says so.
 */
function PdfLink({ token, doc, label = 'Download PDF' }) {
  if (!doc) return null;
  if (doc.pdf_available === false) {
    return (
      <span className="cf-pdf-locked" title="Items and amounts may still change until the job is completed">
        🔒 PDF available once the job is completed
      </span>
    );
  }
  return (
    <a className="btn cf-btn-sm" href={api.customerPortal.documentPdfUrl(token, doc.id)} target="_blank" rel="noopener noreferrer">
      ⤓ {label}
    </a>
  );
}

function formatDueDate(iso) {
  if (!iso) return null;
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** "166,400 km or 18 May 2027" */
function serviceDueLabel(next) {
  if (!next) return null;
  return [next.km != null ? `${Number(next.km).toLocaleString()} km` : null, formatDueDate(next.date)].filter(Boolean).join(' or ') || null;
}

function bookServiceLink(vehicle, next) {
  const car = [vehicle.registration, [vehicle.make, vehicle.model].filter(Boolean).join(' ')].filter(Boolean).join(' – ');
  const due = serviceDueLabel(next);
  return whatsappWithText(
    `Hello Chequered Flag, I would like to book a service for ${car || 'my vehicle'}.${due ? ` Next service due: ${due}.` : ''} When would suit?`,
  );
}

function isLabourLine(item) {
  return String(item?.type || '').toLowerCase() === 'labour';
}

/** Vehicle released: big, clear "ready for collection" message with hours, directions and how to arrange. */
function CollectionBanner({ job }) {
  const car = [job.vehicle?.registration, [job.vehicle?.make, job.vehicle?.model].filter(Boolean).join(' ')]
    .filter(Boolean)
    .join(' – ');
  const due = job.invoice && Number(job.invoice.balance) > 0 ? job.invoice.balance : 0;
  return (
    <section className="cf-ready" aria-live="polite">
      <div className="cf-ready-main">
        <div className="cf-ready-title">✓ Your vehicle is ready for collection</div>
        <div className="cf-ready-text">
          Collect from our workshop on Ngong Road, Karen · Mon–Fri 8:00am – 5:00pm, Sat 8:00am – 1:00pm
          (closed Sundays & public holidays).
        </div>
        {due > 0 && (
          <div className="cf-ready-text">
            Balance to pay at collection: <strong>{kes(due)}</strong> (see <em>How to pay</em> under the invoice).
          </div>
        )}
      </div>
      <div className="cf-ready-actions">
        <a
          className="btn primary cf-btn-sm"
          href={whatsappWithText(`Hello Chequered Flag, I would like to arrange collection of ${car || 'my vehicle'} (job ${job.job_number}).`)}
          target="_blank"
          rel="noopener noreferrer"
        >
          Arrange collection
        </a>
        <a className="btn cf-btn-sm" href={PHONE_TEL}>Call {PHONE_DISPLAY}</a>
        <a className="btn cf-btn-sm" href={MAPS} target="_blank" rel="noopener noreferrer">Directions</a>
      </div>
    </section>
  );
}

/** While the work is in progress: expected ready date (if set) and a hire-car suggestion. */
function InProgressStrip({ job }) {
  const ready = job.due_date ? formatDueDate(job.due_date) : null;
  return (
    <section className="cf-strip">
      <div>
        {ready ? (
          <>
            Expected ready <strong>{ready}</strong>
            <span className="cf-muted"> · we will message you if that changes</span>
          </>
        ) : (
          <span className="cf-muted">We are working on your vehicle. We will message you when it is ready.</span>
        )}
      </div>
      <a className="cf-strip-hire" href={VEHICLE_HIRE} target="_blank" rel="noopener noreferrer">
        Need a car while yours is in? <strong>See hire vehicles →</strong>
      </a>
    </section>
  );
}

/** Job statuses where the customer can still approve quote items (same rule as the server). */
// Approval only while the car is being worked on; once it's released the quote is closed.
const QUOTE_APPROVAL_STATUSES = ['pending', 'in_progress'];

/** Quote items still waiting for the customer (headers and the labour line don't count). */
function isQuoteLineDeclined(line) {
  return !isQuoteLineApproved(line) && !!line?.declined_at;
}

/** Quote items the customer hasn't decided on yet (headers, the labour line and declined items don't count). */
/**
 * True when the workshop has already put this quote line on the job invoice (staff can add an item
 * before it's approved). It's then being done, so the customer isn't asked to approve it again.
 * Matched the same way the server links them: by quote_item_id, or else by the same description.
 */
function quoteLineOnInvoice(line, invoice) {
  const inv = (invoice?.items || []).filter((i) => !isHeaderLine(i));
  if (inv.some((i) => i.quote_item_id != null && Number(i.quote_item_id) === Number(line.id))) return true;
  const d = normDesc(line.description);
  return !!d && inv.some((i) => normDesc(i.description) === d);
}

/** Quote lines still waiting for the customer's approval (not approved, declined or already on the invoice). */
function quoteLinesAwaiting(quote, invoice = null) {
  return (quote?.items || []).filter(
    (i) =>
      !isHeaderLine(i) &&
      !isLabourLine(i) &&
      !isQuoteLineApproved(i) &&
      !isQuoteLineDeclined(i) &&
      !quoteLineOnInvoice(i, invoice),
  );
}

function quoteItemsAwaiting(quote, invoice = null) {
  return quoteLinesAwaiting(quote, invoice).length;
}

function jobApprovalsNeeded(job) {
  return QUOTE_APPROVAL_STATUSES.includes(job?.status) ? quoteItemsAwaiting(job?.quote, job?.invoice) : 0;
}

/** Opens the quote drop-down and scrolls to it. */
function openQuote() {
  openSection('portal-quote');
}

function openSection(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.open = true;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** "Action needed" notice at the top of a job while quote items wait for approval. */
function ApprovalNotice({ count }) {
  if (!count) return null;
  return (
    <section className="cf-attn" role="status">
      <div>
        <div className="cf-attn-title">Action needed: approval</div>
        <div className="cf-attn-text">
          {count === 1 ? '1 item on your quote is' : `${count} items on your quote are`} waiting for your approval. We
          only go ahead with the items you approve.
        </div>
      </div>
      <button type="button" className="btn primary cf-btn-sm" onClick={openQuote}>
        Review & approve
      </button>
    </section>
  );
}

/** A card that opens and closes; the summary line stays visible when it is closed. */
function Collapsible({ title, meta, badge, id, defaultOpen = false, children }) {
  // Opens itself when something needs attention (e.g. new items to approve after a refresh), but never
  // closes itself: the customer decides when to close it.
  const ref = useRef(null);
  const [initiallyOpen] = useState(defaultOpen);
  useEffect(() => {
    if (defaultOpen && ref.current) ref.current.open = true;
  }, [defaultOpen]);
  return (
    <details ref={ref} className="card cf-collapse" id={id} open={initiallyOpen || undefined}>
      <summary>
        <span className="cf-collapse-title">{title}</span>
        {badge ? <span className="cf-attn-badge">{badge}</span> : null}
        {meta ? <span className="cf-collapse-meta">{meta}</span> : null}
        <span className="cf-collapse-chevron" aria-hidden="true">▾</span>
      </summary>
      <div className="cf-collapse-body">{children}</div>
    </details>
  );
}

const JOB_STATUS_LABEL = {
  pending: 'In progress',
  in_progress: 'In progress',
  vehicle_released: 'Ready for collection',
  completed: 'Complete',
  cancelled: 'Cancelled',
};

function jobStatusLabel(status) {
  if (!status) return '—';
  return JOB_STATUS_LABEL[status] || status.replace(/_/g, ' ');
}

function formatPortalDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function isQuoteLineApproved(line) {
  return Number(line?.approved) === 1;
}

function kes(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 'KES 0';
  return `KES ${v.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function isTaskCompleted(t) {
  return Number(t?.completed) === 1;
}

export default function CustomerPortal() {
  return (
    <Routes>
      <Route index element={<PortalJobsList />} />
      <Route path="document/:invoiceId" element={<PortalStandaloneDocument />} />
      <Route path="job/:jobId" element={<PortalJobDetail />} />
      <Route path="vehicle/:vehicleId" element={<PortalVehicle />} />
    </Routes>
  );
}

/** Opening-hours hint for collecting today: Mon–Fri 8–5, Sat 8–1, Sun closed. */
function collectionHoursToday() {
  const now = new Date();
  const d = now.getDay();
  const h = now.getHours() + now.getMinutes() / 60;
  if (d === 0) return "We're closed today (Sunday). Open tomorrow from 8am";
  const close = d === 6 ? 13 : 17;
  if (h < 8) return `We open today at 8am, until ${d === 6 ? '1pm' : '5pm'}`;
  if (h < close) return `We're open today until ${d === 6 ? '1pm' : '5pm'}`;
  return d === 6 ? "We've closed for today. Open Monday from 8am" : "We've closed for today. Open tomorrow from 8am";
}

const ACTIVE_STATUSES = ['pending', 'in_progress', 'vehicle_released'];

function monthYear(iso) {
  if (!iso) return '';
  const d = new Date(String(iso).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
}

/** "In the workshop now": one card per car that's in, with progress and the one thing needed next. */
function LiveCarCard({ job, till }) {
  const released = job.status === 'vehicle_released';
  const summary = jobProgressSummary(job.invoice?.items, job.tasks || [], !!job.vehicle_tested_at);
  const percent = summary?.percent ?? (released ? 100 : 0);
  const approvals = jobApprovalsNeeded(job);
  const awaitingNames = quoteLinesAwaiting(job.quote, job.invoice)
    .map((i) => i.description)
    .filter(Boolean);
  const balance = Number(job.invoice?.balance) || 0;
  const car = [job.vehicle?.make, job.vehicle?.model].filter(Boolean).join(' ');
  const bits = [];
  if (summary?.lines) bits.push(`${summary.complete} of ${summary.lines} item${summary.lines === 1 ? '' : 's'} done`);
  if (summary?.tasks) bits.push(`${summary.tasksDone} of ${summary.tasks} task${summary.tasks === 1 ? '' : 's'} done`);

  let next;
  if (approvals > 0) {
    next = (
      <div className="hm-next warn">
        <div>
          <b>
            {approvals} item{approvals === 1 ? ' needs' : 's need'} your approval
          </b>
          {awaitingNames.slice(0, 3).join(', ')}
          {awaitingNames.length > 3 ? ` and ${awaitingNames.length - 3} more` : ''}
        </div>
        <Link className="hm-btn" to={`job/${job.id}`}>
          Review quote →
        </Link>
      </div>
    );
  } else if (released && balance > 0 && !job.is_goodwill) {
    next = (
      <div className="hm-next go">
        <div>
          <b>Balance {kes(balance)}</b>
          Pay by M-Pesa (till {till || '211143'}) before you collect
        </div>
        <Link className="hm-btn" to={`job/${job.id}`}>
          Pay now →
        </Link>
      </div>
    );
  } else if (released) {
    next = (
      <div className="hm-next go">
        <div>
          <b>{job.is_goodwill ? 'Ready to collect, no charge' : 'Paid, ready to collect'}</b>
          Thank you. See you soon.
        </div>
      </div>
    );
  } else {
    next = (
      <div className="hm-next calm">
        <div>
          <b>Nothing needed from you right now</b>
          We'll message you when it's ready.
        </div>
      </div>
    );
  }

  return (
    <div className="hm-car">
      <div className="hm-car-top">
        <div>
          <span className="hm-plate">{job.vehicle?.registration || job.job_number}</span>
          {car && <div className="hm-model">{car}</div>}
        </div>
        <span className={`hm-pill ${released ? 'ready' : 'prog'}`}>{released ? 'Ready for collection' : 'In progress'}</span>
      </div>
      <div className="hm-meta">
        In since {formatPortalDate(job.created_at)}
        {!released && job.due_date ? (
          <>
            {' '}
            · expected ready <b>{formatDueDate(job.due_date)}</b>
          </>
        ) : null}
        {job.vehicle_tested_at ? ' · tested ✓' : ''}
        {job.is_goodwill ? ' · goodwill visit, no charge' : ''}
      </div>
      <div>
        <div className="hm-bar">
          <span style={{ width: `${percent}%`, background: percent >= 100 ? '#16a34a' : undefined }} />
        </div>
        <div className="hm-meta" style={{ marginTop: '0.3rem' }}>
          {percent}%{bits.length ? ` · ${bits.join(' · ')}` : percent >= 100 ? ' · all work done' : ''}
        </div>
      </div>
      {next}
      {released && <div className="hm-meta">{collectionHoursToday()} · Ngong Road, Karen</div>}
      {job.tipping?.open && !(job.tipping.tips || []).some((t) => t.status !== 'rejected') && (
        <Link className="hm-tip-link" to={`job/${job.id}#portal-tip`}>
          🙏 Say thank you to {job.tipping.mechanics.length > 1
            ? `${job.tipping.mechanics.slice(0, -1).join(', ')} & ${job.tipping.mechanics[job.tipping.mechanics.length - 1]}`
            : job.tipping.mechanics[0]} with a tip →
        </Link>
      )}
      <Link className="hm-link" to={`job/${job.id}`}>
        Open job {job.job_number}
      </Link>
    </div>
  );
}

/** "Your vehicles": one line per number plate; opens to next service and past visits (cancelled ones tucked away). */
function VehicleHistoryRow({ vehicle, jobs, token, defaultOpen }) {
  const [open, setOpen] = useState(defaultOpen);
  const [showCancelled, setShowCancelled] = useState(false);
  const past = jobs
    .filter((j) => !ACTIVE_STATUSES.includes(j.status) && j.status !== 'cancelled')
    .sort((a, b) => String(b.completed_at || b.created_at).localeCompare(String(a.completed_at || a.created_at)));
  const cancelled = jobs.filter((j) => j.status === 'cancelled');
  const due = serviceDueLabel(vehicle.next_service);
  const lastIn = past[0]?.completed_at || past[0]?.created_at;
  const car = [vehicle.make, vehicle.model, vehicle.year].filter(Boolean).join(' ');
  const visitRow = (j) => {
    const work = (j.work && j.work.length ? j.work.slice(0, 3).join(', ') : j.description) || jobStatusLabel(j.status);
    return (
      <div key={j.id} className={`hm-visit${j.status === 'cancelled' ? ' cancelled' : ''}`}>
        <div>
          <div className="dj">
            {formatPortalDate(j.completed_at || j.created_at)} ·{' '}
            <Link className="j" to={`job/${j.id}`}>
              {j.job_number}
            </Link>
            {j.status === 'cancelled' ? <span className="j"> · cancelled</span> : null}
            {j.is_goodwill ? <span className="j"> · goodwill</span> : null}
          </div>
          <div className="w">{work}</div>
        </div>
        <b>{j.invoice && !j.is_goodwill ? kes(j.invoice.total) : ''}</b>
        {j.invoice && j.invoice.pdf_available !== false && !j.is_goodwill ? (
          <a className="hm-pdf" href={api.customerPortal.documentPdfUrl(token, j.invoice.id)} target="_blank" rel="noopener noreferrer">
            ⤓ PDF
          </a>
        ) : (
          <span />
        )}
      </div>
    );
  };
  return (
    <div className="hm-veh">
      <button type="button" className="hm-veh-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="hm-plate">{vehicle.registration || '—'}</span>
        <span className="hm-model">{car}</span>
        <span className="hm-veh-facts">
          {past.length > 0
            ? `${past.length} visit${past.length === 1 ? '' : 's'}${lastIn ? ` · last in ${monthYear(lastIn)}` : ''}`
            : jobs.some((j) => ACTIVE_STATUSES.includes(j.status))
              ? 'In the workshop now'
              : 'No past visits yet'}
        </span>
        <span className="hm-chev" aria-hidden="true">
          {open ? '▴' : '▾'}
        </span>
      </button>
      {open && (
        <div className="hm-visits">
          <div className="hm-next-svc">
            <span>
              {due ? (
                <>
                  Next service due: <b>{due}</b>
                  {vehicle.next_service?.estimated && <span className="cf-est"> (estimate)</span>}
                </>
              ) : (
                'Next service: ask us'
              )}
            </span>
            <a className="hm-link" href={bookServiceLink(vehicle, vehicle.next_service)} target="_blank" rel="noopener noreferrer">
              Book service
            </a>
          </div>
          {past.length === 0 && <p className="cf-muted" style={{ margin: '0.5rem 0' }}>No past visits yet.</p>}
          {past.map(visitRow)}
          {cancelled.length > 0 && !showCancelled && (
            <button type="button" className="hm-cancel" onClick={() => setShowCancelled(true)}>
              Show {cancelled.length} cancelled job{cancelled.length === 1 ? '' : 's'}
            </button>
          )}
          {showCancelled && cancelled.map(visitRow)}
        </div>
      )}
    </div>
  );
}

function PortalJobsList() {
  const { token } = useParams();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [plateSearch, setPlateSearch] = useState('');

  useEffect(() => {
    if (!token) return;
    setLoading(true);
    setError('');
    api.customerPortal
      .get(token)
      .then(setData)
      .catch((err) => setError(err.message || 'Failed to load'))
      .finally(() => setLoading(false));
  }, [token]);

  usePortalAutoRefresh(() => (token ? api.customerPortal.get(token).then(setData) : null), [token]);

  if (loading) return <div className="page-title">Loading…</div>;
  if (error || !data) return <div className="page-title">Link not found or expired.</div>;

  const { customer, jobs = [], standalone_documents: standaloneDocs = [], vehicles = [] } = data;
  // Company accounts: greet by company name; people: by first name.
  const greetName = String(customer.company_name || '').trim() || String(customer.name || '').trim().split(/\s+/)[0] || 'there';
  const active = jobs
    .filter((j) => ACTIVE_STATUSES.includes(j.status))
    .sort((a, b) => (jobApprovalsNeeded(b) > 0) - (jobApprovalsNeeded(a) > 0) || String(a.created_at).localeCompare(String(b.created_at)));
  // Group jobs by vehicle (by id, falling back to registration)
  const jobsFor = (v) =>
    jobs.filter((j) => (j.vehicle_id != null ? Number(j.vehicle_id) === Number(v.id) : j.vehicle?.registration === v.registration));
  const knownVehicleIds = new Set(vehicles.map((v) => Number(v.id)));
  const orphanJobs = jobs.filter((j) => j.vehicle_id != null && !knownVehicleIds.has(Number(j.vehicle_id)));
  const allVehicles = [
    ...vehicles,
    ...[...new Map(orphanJobs.map((j) => [j.vehicle_id, { id: j.vehicle_id, registration: j.vehicle?.registration, make: j.vehicle?.make, model: j.vehicle?.model }])).values()],
  ];
  const q = plateSearch.trim().toLowerCase().replace(/\s+/g, '');
  const shownVehicles = !q
    ? allVehicles
    : allVehicles.filter((v) => [v.registration, v.make, v.model].filter(Boolean).join(' ').toLowerCase().replace(/\s+/g, '').includes(q));

  return (
    <div className="customer-portal cf-compact hm-home">
      <h1 className={`hm-hello${greetName.length > 22 ? ' long' : ''}`}>Hello {greetName}</h1>
      <p className="hm-sub">Follow your vehicles with us, approve work and see your invoices.</p>

      {active.length > 0 && (
        <>
          <div className="hm-h">
            In the workshop now{' '}
            <span>
              {active.length} vehicle{active.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="hm-live">
            {active.map((j) => (
              <LiveCarCard key={j.id} job={j} till={data.payment_details?.mpesa_till} />
            ))}
          </div>
        </>
      )}

      {standaloneDocs.length > 0 && (
        <>
          <div className="hm-h">
            Quotes &amp; invoices <span>Not linked to a job yet</span>
          </div>
          <div className="hm-veh">
            <div className="hm-visits" style={{ borderTop: 0 }}>
              {standaloneDocs.map((d) => {
                const isQuoteRow = String(d.type || '').toLowerCase() === 'quote';
                return (
                  <div key={d.id} className="hm-visit">
                    <div>
                      <div className="dj">
                        {formatPortalDate(d.created_at)} · <span className="j">{d.invoice_number || `#${d.id}`}</span>
                      </div>
                      <div className="w">
                        {isQuoteRow ? 'Quote' : 'Invoice'}
                        {d.registration ? ` · ${[d.registration, d.make, d.model].filter(Boolean).join(' ')}` : ''}
                      </div>
                    </div>
                    <b>{d.total != null ? kes(d.total) : ''}</b>
                    <Link className="hm-pdf" to={`/portal/${encodeURIComponent(token)}/document/${d.id}`}>
                      {isQuoteRow ? 'View quote' : 'View'}
                    </Link>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {allVehicles.length > 0 && (
        <>
          <div className="hm-h">
            Your vehicles <span>Service history and next service</span>
          </div>
          {allVehicles.length > 5 && (
            <input
              type="search"
              className="hm-search"
              value={plateSearch}
              onChange={(e) => setPlateSearch(e.target.value)}
              placeholder="Find a vehicle by number plate or model…"
              aria-label="Find a vehicle"
            />
          )}
          {shownVehicles.map((v) => (
            <VehicleHistoryRow key={v.id} vehicle={v} jobs={jobsFor(v)} token={token} defaultOpen={allVehicles.length === 1} />
          ))}
          {shownVehicles.length === 0 && <p className="cf-muted">No vehicles match.</p>}
        </>
      )}

      {jobs.length === 0 && standaloneDocs.length === 0 && allVehicles.length === 0 && (
        <p className="cf-muted">Nothing here yet. When your vehicle is with us you'll be able to follow it here.</p>
      )}
    </div>
  );
}

/** One vehicle: when the next service is due (with a Book button) and every visit to the workshop. */
function PortalVehicle() {
  const { token, vehicleId } = useParams();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token || !vehicleId) return;
    setLoading(true);
    setError('');
    api.customerPortal
      .getVehicle(token, vehicleId)
      .then(setData)
      .catch((err) => setError(err.message || 'Failed to load'))
      .finally(() => setLoading(false));
  }, [token, vehicleId]);

  if (loading) return <div className="page-title">Loading…</div>;
  if (error || !data) return <div className="page-title">Vehicle not found.</div>;

  const { vehicle, next_service: next, history } = data;
  const due = serviceDueLabel(next);
  return (
    <div className="customer-portal cf-compact">
      <Link to={`/portal/${encodeURIComponent(token)}`} className="cf-back">
        ← Home
      </Link>
      <div className="cf-eyebrow">Your vehicle · Service history</div>
      <h1 className="page-title">{vehicle.registration || 'Vehicle'}</h1>
      <p className="cf-meta-line">
        {[vehicle.make, vehicle.model, vehicle.year].filter(Boolean).join(' ') || '—'}
        {vehicle.last_odometer ? ` · last recorded ${Number(vehicle.last_odometer).toLocaleString()} km` : ''}
      </p>

      <section className="card cf-next-service">
        <div>
          <div className="cf-eyebrow-sm">Next service due</div>
          <div className="cf-next-service-value">{due || 'Ask us when your next service is due'}</div>
          {next?.estimated && (
            <div className="cf-muted cf-small">
              Estimate based on a typical 10,000 km / 6-month interval from your last visit. We will confirm when you book.
            </div>
          )}
        </div>
        <a className="btn primary" href={bookServiceLink(vehicle, next)} target="_blank" rel="noopener noreferrer">
          Book service on WhatsApp
        </a>
      </section>

      <section className="card">
        <div className="cf-card-head">
          <h3>Visits</h3>
          <span className="cf-card-head-meta">
            {history.length} {history.length === 1 ? 'visit' : 'visits'}
          </span>
        </div>
        {history.length === 0 && <p className="empty cf-empty-sm">No visits yet.</p>}
        <ol className="cf-history">
          {history.map((h) => {
            const km = h.odometer_out ?? h.odometer_in;
            return (
              <li key={h.id}>
                <div className="cf-history-date">{formatPortalDate(h.completed_at || h.created_at)}</div>
                <div className="cf-history-body">
                  <div className="cf-history-title">
                    <strong>{h.job_number}</strong>
                    <span className="cf-muted"> · {jobStatusLabel(h.status)}</span>
                    {km != null && <span className="cf-muted"> · {Number(km).toLocaleString()} km</span>}
                  </div>
                  {h.description && <div>{h.description}</div>}
                  {h.work?.length > 0 && <div className="cf-history-work">{h.work.join(' · ')}</div>}
                </div>
                <div className="cf-history-side">
                  {h.is_goodwill ? (
                    <div className="cf-goodwill-badge">Goodwill · no charge</div>
                  ) : (
                    h.invoice_total != null && <div>{kes(h.invoice_total)}</div>
                  )}
                  <div className="cf-history-actions">
                    <Link className="btn cf-btn-sm" to={`/portal/${encodeURIComponent(token)}/job/${h.id}`}>
                      View
                    </Link>
                    {h.invoice_id && h.invoice_pdf_available && (
                      <a
                        className="btn cf-btn-sm"
                        href={api.customerPortal.documentPdfUrl(token, h.invoice_id)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Download the invoice for this visit"
                      >
                        ⤓ PDF
                      </a>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}

function PortalStandaloneDocument() {
  const { token, invoiceId } = useParams();
  const [payload, setPayload] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const reload = () => {
    if (!token || !invoiceId) return Promise.resolve();
    return api.customerPortal.getDocument(token, invoiceId).then(setPayload);
  };

  useEffect(() => {
    if (!token || !invoiceId) return;
    setLoading(true);
    setError('');
    reload()
      .catch((err) => setError(err.message || 'Failed to load'))
      .finally(() => setLoading(false));
  }, [token, invoiceId]);

  usePortalAutoRefresh(() => (saving ? null : reload()), [token, invoiceId, saving]);

  const toggleApprove = async (quoteId, itemId, approved) => {
    if (!token) return;
    try {
      setSaving(true);
      await api.customerPortal.approveItem(token, quoteId, itemId, approved);
      await reload();
    } catch (err) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const approveAllQuote = async (quoteId) => {
    if (!token) return;
    try {
      setSaving(true);
      await api.customerPortal.approveAllQuote(token, quoteId);
      await reload();
    } catch (err) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="page-title">Loading…</div>;
  if (error || !payload) return <div className="page-title">Document not found.</div>;

  const { customer, quote, invoice, quote_approval_allowed: allowQuoteApproval, vehicle, document_type: docType } =
    payload;

  return (
    <div className="customer-portal cf-compact">
      <Link to={`/portal/${encodeURIComponent(token)}`} className="cf-back">
        ← Home
      </Link>
      <div className="cf-eyebrow">Your document</div>
      <h1 className="page-title" style={{ marginBottom: '0.25rem' }}>
        {String(docType || '').toLowerCase() === 'quote' ? (
          <>
            Quote <span style={{ color: 'var(--text)' }}>{quote?.invoice_number || '—'}</span>
          </>
        ) : (
          <>
            Invoice <span style={{ color: 'var(--text)' }}>{invoice?.invoice_number || '—'}</span>
          </>
        )}
      </h1>
      <p style={{ marginTop: 0, color: 'var(--text-muted)' }}>
        {customer.name}
        {' · '}
        {[vehicle?.registration, vehicle?.make, vehicle?.model].filter(Boolean).join(' ') || 'No vehicle on document'}
      </p>

      {saving && <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Saving…</p>}

      {quote && (
        <QuoteSection
          quote={quote}
          allowApprove={allowQuoteApproval}
          onToggleApprove={toggleApprove}
          onApproveAllQuote={approveAllQuote}
          token={token}
        />
      )}

      {invoice && (
        <section className="card" style={{ marginTop: '1rem' }}>
          <h3 style={{ marginTop: 0 }}>Invoice</h3>
          <p style={{ margin: '0 0 0.75rem' }}>
            <strong>{invoice.invoice_number}</strong>
            {invoice.status && (
              <span style={{ marginLeft: '0.5rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
                ({invoice.status})
              </span>
            )}
          </p>
          <PortalLineItemsTable items={invoice.items} />
          <PortalDocumentTotals doc={invoice} />
          <div className="cf-doc-actions">
            <PdfLink token={token} doc={invoice} label="Download invoice PDF" />
          </div>
          <div style={{ marginTop: '1.25rem' }}>
            <h4 style={{ margin: '0 0 0.5rem', fontSize: '1rem' }}>Payments</h4>
            <PortalPaySection token={token} invoice={invoice} details={payload.payment_details} onSubmitted={reload} />
          </div>
        </section>
      )}
    </div>
  );
}

function PortalJobDetail() {
  const { token, jobId } = useParams();
  const [payload, setPayload] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const reload = () => {
    if (!token || !jobId) return Promise.resolve();
    return api.customerPortal.getJob(token, jobId).then(setPayload);
  };

  useEffect(() => {
    if (!token || !jobId) return;
    setLoading(true);
    setError('');
    reload()
      .catch((err) => setError(err.message || 'Failed to load'))
      .finally(() => setLoading(false));
  }, [token, jobId]);

  usePortalAutoRefresh(() => (saving ? null : reload()), [token, jobId, saving]);

  // "Say thank you" link from the home page: scroll to the tip section once the job has loaded.
  const scrolledToHash = useRef(false);
  useEffect(() => {
    if (!payload || scrolledToHash.current || window.location.hash !== '#portal-tip') return;
    scrolledToHash.current = true;
    setTimeout(() => document.getElementById('portal-tip')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
  }, [payload]);

  const toggleApprove = async (quoteId, itemId, approved) => {
    if (!token) return;
    try {
      setSaving(true);
      await api.customerPortal.approveItem(token, quoteId, itemId, approved);
      await reload();
    } catch (err) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const approveAllQuote = async (quoteId) => {
    if (!token) return;
    try {
      setSaving(true);
      await api.customerPortal.approveAllQuote(token, quoteId);
      await reload();
    } catch (err) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const submitRating = async (id, rating, feedback) => {
    if (!token) return;
    try {
      setSaving(true);
      await api.customerPortal.submitRating(token, id, rating, feedback);
      await reload();
    } catch (err) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="page-title">Loading…</div>;
  if (error || !payload) return <div className="page-title">Job not found.</div>;

  const { customer, job, quote_approval_allowed: allowQuoteApproval } = payload;
  const isPast = job.status === 'completed' || job.status === 'cancelled';
  const tasks = job.tasks || [];
  const tasksDone = tasks.filter(isTaskCompleted).length;
  const carName = [job.vehicle?.make, job.vehicle?.model].filter(Boolean).join(' ');

  return (
    <div className="customer-portal cf-compact">
      <Link to={`/portal/${encodeURIComponent(token)}`} className="cf-back">
        ← All my vehicles
      </Link>
      <div className="cf-eyebrow">
        {job.is_goodwill ? 'Goodwill visit' : 'Workshop job'} · {jobStatusLabel(job.status)}
      </div>
      <h1 className="page-title cf-job-title">
        <span>{customer.name}</span>
        {job.vehicle?.registration && <span className="cf-job-reg">{job.vehicle.registration}</span>}
      </h1>
      <p className="cf-meta-line">
        Job <strong>{job.job_number}</strong>
        {carName ? ` · ${carName}` : ''} · In {formatPortalDate(job.created_at)}
        {job.completed_at ? ` · Out ${formatPortalDate(job.completed_at)}` : ''}
      </p>

      {saving && <p className="cf-saving">Saving…</p>}

      {job.is_goodwill && (
        <div className="cf-goodwill-banner">
          <span className="cf-goodwill-icon" aria-hidden="true">✓</span>
          <div>
            <strong>Goodwill visit – no charge</strong>
            <div>
              We're putting this right for you free of charge
              {job.related_job?.job_number ? (
                <>
                  {' '}as a follow-up to{' '}
                  {job.related_job.id ? (
                    <Link to={`/portal/${encodeURIComponent(token)}/job/${job.related_job.id}`}>job {job.related_job.job_number}</Link>
                  ) : (
                    <>job {job.related_job.job_number}</>
                  )}
                </>
              ) : null}
              . There is nothing to pay for this visit.
            </div>
          </div>
        </div>
      )}

      {job.status === 'vehicle_released' && <CollectionBanner job={job} />}
      {(job.status === 'in_progress' || job.status === 'pending') && <InProgressStrip job={job} />}


      <HowItsGoing job={job} />

      {!job.is_goodwill && (
        <WorkAndCosts
          job={job}
          token={token}
          allowApprove={allowQuoteApproval}
          onToggleApprove={toggleApprove}
          onApproveAll={approveAllQuote}
          paymentDetails={payload.payment_details}
          onPaid={reload}
        />
      )}

      <InvoiceDownloadCard job={job} token={token} />

      <PortalTipSection token={token} job={job} till={payload.payment_details?.mpesa_till} onSent={reload} />

      <PortalMileageReadOnly job={job} />

      {isPast && (
        <FeedbackSection job={job} onSubmitRating={submitRating} />
      )}
    </div>
  );
}

function PaymentHistoryTable({ payments }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Amount</th>
            <th>Date</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {(!payments || payments.length === 0) && (
            <tr>
              <td colSpan={3} className="empty cf-empty-sm">No payments recorded yet.</td>
            </tr>
          )}
          {payments?.map((p) => (
            <tr key={p.id}>
              <td><strong>{kes(p.amount)}</strong></td>
              <td>{p.paid_at ? new Date(p.paid_at).toLocaleString() : '—'}</td>
              <td style={{ color: 'var(--text-muted)' }}>{p.notes || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PortalTick({ on }) {
  if (!on) return null;
  return (
    <span className="portal-tick" aria-label="Done">
      ✓
    </span>
  );
}

function PortalLineItemsTable({ items, showPartProgress = false }) {
  const rows = enrichItemsWithSectionTotals(items || []);
  const colSpan = showPartProgress ? 5 : 4;
  // Every line's tick list starts closed so the invoice stays tidy.
  const [openLines, setOpenLines] = useState(() => new Set());
  const toggleLine = (id) =>
    setOpenLines((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div className="table-wrap">
      <table className="cf-lines">
        <thead>
          <tr>
            {showPartProgress && <th className="cf-progress-col">Progress</th>}
            <th>Item</th>
            <th style={{ textAlign: 'right' }}>Qty</th>
            <th className="cf-col-unit" style={{ textAlign: 'right' }}>Unit (ex VAT)</th>
            <th style={{ textAlign: 'right' }}>Line (ex VAT)</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={colSpan} className="empty">No lines.</td>
            </tr>
          )}
          {rows.map((row) => {
            if (row.kind === 'header') {
              return (
                <tr key={row.item.id} style={{ background: '#f0f0f0' }}>
                  <td colSpan={colSpan - 1} style={{ fontWeight: 600, padding: '0.55rem 0.75rem' }}>
                    {row.item.description || 'Section'}
                  </td>
                  <td style={{ textAlign: 'right', fontWeight: 600, padding: '0.55rem 0.75rem' }}>
                    {kes(row.sectionNet)}
                  </td>
                </tr>
              );
            }
            const item = row.item;
            const qty = Number(item.quantity) || 0;
            const price = Number(item.unit_price) || 0;
            const tracked = showPartProgress && isTrackableLine(item);
            const open = tracked && openLines.has(item.id);
            const stepsId = `portal-line-progress-${item.id}`;
            const childParts = visiblePartRows(item.parts || []);
            return (
              <Fragment key={item.id}>
                <tr className={open ? 'cf-line-open' : undefined}>
                  {showPartProgress && (
                    <td className="cf-progress-col">
                      {tracked && (
                        <LineProgressToggle
                          item={item}
                          open={open}
                          onToggle={() => toggleLine(item.id)}
                          controlsId={stepsId}
                        />
                      )}
                    </td>
                  )}
                  <td>
                    {item.description}
                    <InvoiceLineSubtextView subtext={item.subtext} />
                    <InvoiceLineDiscountView discountPercent={item.discount_percent} />
                  </td>
                  <td style={{ textAlign: 'right' }}>{qty}</td>
                  <td className="cf-col-unit" style={{ textAlign: 'right' }}>{kes(price)}</td>
                  <td style={{ textAlign: 'right' }}>{kes(invoiceLineNet(item))}</td>
                </tr>
                {open && (
                  <tr className="lp-row">
                    <td colSpan={colSpan}>
                      <LineProgressSteps id={stepsId} item={item} canTick={() => false}>
                        {childParts.length > 0 && (
                          <ul className="lp-parts">
                            {childParts.map((part) => (
                              <li key={part.id}>
                                <span className="lp-part-name">{part.description}</span>
                                <span className={partFlagOn(part, 'received_confirmed') ? 'on' : undefined}>
                                  {partFlagOn(part, 'received_confirmed') ? '✓ ' : ''}Received
                                </span>
                                {partCanBeFitted(part) && (
                                  <span className={partFlagOn(part, 'fitted_confirmed') ? 'on' : undefined}>
                                    {partFlagOn(part, 'fitted_confirmed') ? '✓ ' : ''}Fitted
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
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
  );
}

function PortalDocumentTotals({ doc }) {
  if (!doc) return null;
  const hasInvoicePaymentSummary = doc.balance != null && doc.balance !== undefined;
  const paid = Number(doc.amount_paid ?? 0);

  return (
    <InvoiceTotalsSummary
      items={doc.items}
      discountPercent={doc.discount_percent}
      amountPaid={paid}
      showPayments={hasInvoicePaymentSummary}
    />
  );
}

function QuoteSection({ quote, allowApprove, onToggleApprove, onApproveAllQuote, showVehicleTested = false, vehicleTestedAt = null, token = null }) {
  // The labour line isn't approved item by item, so it isn't counted as waiting for approval.
  const quotePendingCount = quoteItemsAwaiting(quote);
  const declinedCount = (quote?.items || []).filter((i) => !isHeaderLine(i) && isQuoteLineDeclined(i)).length;
  const needsApproval = quotePendingCount > 0 && allowApprove;
  const meta = [
    quote.invoice_number,
    needsApproval
      ? null
      : quotePendingCount > 0
        ? allowApprove
          ? `${quotePendingCount} not approved`
          : `${quotePendingCount} not included`
        : declinedCount > 0
          ? 'All decided'
          : 'All approved',
    declinedCount > 0 ? `${declinedCount} declined` : null,
    kes(quote.total),
    showVehicleTested && vehicleTestedAt ? 'Vehicle tested ✓' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Collapsible
      title="Quote"
      id="portal-quote"
      badge={needsApproval ? `${quotePendingCount} to approve` : null}
      meta={meta}
      defaultOpen={needsApproval}
    >
      {needsApproval && (
        <div className="cf-quote-bar">
          {needsApproval ? (
            <>
              <span>
                Approve the items you would like us to go ahead with, or decline the ones you don't. Approved items move to
                your invoice and are final; declined items can still be approved later.
              </span>
              {quotePendingCount >= 2 && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    if (!window.confirm("Approve all the remaining items? Once approved they can't be changed here.")) return;
                    onApproveAllQuote(quote.id);
                  }}
                >
                  Approve all
                </button>
              )}
            </>
          ) : (
            <span>Some lines are not approved (approval is only available while the job is open).</span>
          )}
        </div>
      )}
      <div className="table-wrap">
        <table className="cf-lines">
          <thead>
            <tr>
              <th>Approval</th>
              <th>Item</th>
              <th style={{ textAlign: 'right' }}>Qty</th>
              <th className="cf-col-unit" style={{ textAlign: 'right' }}>Unit (ex VAT)</th>
              <th style={{ textAlign: 'right' }}>Line (ex VAT)</th>
            </tr>
          </thead>
          <tbody>
            {(!quote.items || quote.items.length === 0) && (
              <tr><td colSpan={5} className="empty">No quote lines.</td></tr>
            )}
            {enrichItemsWithSectionTotals(quote.items).map((row) => {
              if (row.kind === 'header') {
                return (
                  <tr key={row.item.id} style={{ background: '#f0f0f0' }}>
                    <td />
                    <td colSpan={3} style={{ fontWeight: 600, padding: '0.55rem 0.75rem' }}>
                      {row.item.description || 'Section'}
                    </td>
                    <td style={{ textAlign: 'right', fontWeight: 600, padding: '0.55rem 0.75rem' }}>
                      {kes(row.sectionNet)}
                    </td>
                  </tr>
                );
              }
              const item = row.item;
              const qty = Number(item.quantity) || 0;
              const price = Number(item.unit_price) || 0;
              return (
                <tr key={item.id}>
                  <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                    {isLabourLine(item) ? (
                      <span className="cf-muted cf-small" title="Labour is charged for the work done; it is not approved item by item">
                        Labour
                      </span>
                    ) : isQuoteLineApproved(item) ? (
                      <span className="cf-approved">
                        ✓ Approved
                        {item.moved_to_invoice_at && <span className="cf-approved-sub">On invoice ↓</span>}
                      </span>
                    ) : isQuoteLineDeclined(item) ? (
                      <span className="cf-declined">
                        ✕ Declined
                        {allowApprove && (
                          <button
                            type="button"
                            className="cf-change"
                            onClick={() => {
                              if (!window.confirm(`Approve "${item.description}" after all? Once approved it can't be changed here.`)) return;
                              onToggleApprove(quote.id, item.id, true);
                            }}
                          >
                            Change
                          </button>
                        )}
                      </span>
                    ) : allowApprove ? (
                      <span className="cf-decide">
                        <button
                          type="button"
                          className="btn primary cf-btn-sm"
                          onClick={() => {
                            if (!window.confirm(`Approve "${item.description}"? Once approved it can't be changed here.`)) return;
                            onToggleApprove(quote.id, item.id, true);
                          }}
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          className="btn cf-btn-sm cf-decline-btn"
                          onClick={() => {
                            if (!window.confirm(`Decline "${item.description}"? We won't go ahead with it. You can change your mind later.`)) return;
                            onToggleApprove(quote.id, item.id, false);
                          }}
                        >
                          Decline
                        </button>
                      </span>
                    ) : (
                      <span style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>
                        {allowApprove ? 'Pending' : 'Not included'}
                      </span>
                    )}
                  </td>
                  <td>
                    {item.description}
                    <InvoiceLineSubtextView subtext={item.subtext} />
                  </td>
                  <td style={{ textAlign: 'right' }}>{qty}</td>
                  <td className="cf-col-unit" style={{ textAlign: 'right' }}>{kes(price)}</td>
                  <td style={{ textAlign: 'right' }}>{kes(qty * price)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <PortalDocumentTotals doc={quote} />
      {showVehicleTested && <VehicleTestedTick id={`portal-vehicle-tested-${quote.id}`} at={vehicleTestedAt} />}
      {token && (
        <div className="cf-doc-actions">
          <PdfLink token={token} doc={quote} label="Download quote PDF" />
        </div>
      )}
    </Collapsible>
  );
}

function PortalMileageReadOnly({ job }) {
  const testDrivesList = job.test_drives || [];
  const tdComputed = testDriveComputedRows(testDrivesList, job.odometer_in, job.fuel_in);
  const ho = handoverComputed(
    testDrivesList,
    job.odometer_in,
    job.fuel_in,
    job.odometer_out,
    job.fuel_out,
  );
  const rowStyle = {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '0.35rem 0.75rem',
    alignItems: 'baseline',
    marginBottom: '0.35rem',
  };

  const inKm = job.odometer_in != null ? `${Number(job.odometer_in).toLocaleString()} km in` : null;
  const outKm = job.odometer_out != null ? `${Number(job.odometer_out).toLocaleString()} km out` : null;
  const tdCount = testDrivesList.length;
  const meta = [
    inKm,
    outKm,
    job.fuel_in ? `Fuel in ${job.fuel_in}` : null,
    tdCount ? `${tdCount} test ${tdCount === 1 ? 'drive' : 'drives'}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Collapsible title="Vehicle details" meta={meta || 'Mileage and fuel not recorded yet'}>
      <div>
        <div style={rowStyle}>
          <strong>Mileage in</strong>
          <span>{job.odometer_in != null ? `${Number(job.odometer_in).toLocaleString()} km` : '—'}</span>
          <strong>Fuel in</strong>
          <span>{job.fuel_in || '—'}</span>
        </div>
        {tdComputed.length > 0 && (
          <ol className="cf-td-list">
            {tdComputed.map((row) => {
              const td = testDrivesList[row.index] || {};
              return (
                <li key={row.id}>
                  <div className="cf-td-head">
                    <strong>Test drive {row.index + 1}</strong>
                    {td.created_at && <span className="cf-muted">{formatStageDate(td.created_at)}</span>}
                  </div>
                  <div className="cf-td-facts">
                    <span>{formatKmDelta(row.covered)} driven</span>
                    <span>Fuel used {row.used}</span>
                    {td.odometer != null && <span className="cf-muted">back at {Number(td.odometer).toLocaleString()} km</span>}
                  </div>
                  {td.notes && <div className="cf-td-notes">{td.notes}</div>}
                </li>
              );
            })}
          </ol>
        )}
        <div style={rowStyle}>
          <strong>Mileage out</strong>
          <span>{job.odometer_out != null ? `${Number(job.odometer_out).toLocaleString()} km` : '—'}</span>
          <span>
            Mileage covered {formatKmDelta(ho.mileageCovered)}
          </span>
          <strong>Fuel out</strong>
          <span>{job.fuel_out || '—'}</span>
          <span>, Fuel used {ho.fuelUsed}</span>
        </div>
      </div>
    </Collapsible>
  );
}

function FeedbackSection({ job, onSubmitRating }) {
  const { rating, feedback } = job;
  const [localRating, setLocalRating] = useState(rating || 0);
  const [localFeedback, setLocalFeedback] = useState(feedback || '');

  return (
    <section className="card" style={{ marginTop: '1rem' }}>
      <h3 style={{ marginTop: 0 }}>Your feedback</h3>
      {rating ? (
        <>
          <p style={{ margin: '0.25rem 0' }}>Rating: {'★'.repeat(rating)}{'☆'.repeat(5 - rating)}</p>
          {feedback && <p style={{ margin: 0 }}>{feedback}</p>}
          {rating >= 4 && (
            <div className="cf-review">
              <div>
                <strong>Thank you!</strong> Would you share that on Google? It takes a minute and really helps other
                drivers find us.
              </div>
              <a className="btn primary cf-btn-sm" href={GOOGLE_REVIEW_URL} target="_blank" rel="noopener noreferrer">
                Leave a Google review ★
              </a>
            </div>
          )}
        </>
      ) : (
        <>
          <div style={{ marginBottom: '0.5rem' }}>
            {[1, 2, 3, 4, 5].map((r) => (
              <label key={r} style={{ marginRight: '0.5rem', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name={`rating-${job.id}`}
                  value={r}
                  checked={localRating === r}
                  onChange={() => setLocalRating(r)}
                />{' '}
                {r}
              </label>
            ))}
          </div>
          <textarea
            rows={2}
            style={{ width: '100%', marginBottom: '0.5rem' }}
            placeholder="How was the service?"
            value={localFeedback}
            onChange={(e) => setLocalFeedback(e.target.value)}
          />
          <button
            type="button"
            className="btn primary"
            onClick={() => onSubmitRating(job.id, localRating, localFeedback)}
            disabled={!localRating}
          >
            Submit feedback
          </button>
        </>
      )}
    </section>
  );
}
