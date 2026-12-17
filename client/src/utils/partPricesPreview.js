/**
 * Browser-only fallback for the "Past prices" panel on the Vercel test site, used while the live server
 * does not have /api/part-prices yet. Searches the Mechanic Desk history (public/part-price-history.bin)
 * with the same matching code as the server. Our own system's invoices are not included here.
 */
import { historyRecords, buildVocab, rankPartPrices } from './partPriceText';

let loading = null;

async function loadRecords() {
  if (!loading) {
    loading = (async () => {
      const res = await fetch('/part-price-history.bin');
      if (!res.ok) throw new Error(`history ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      let text;
      if (buf[0] === 0x1f && buf[1] === 0x8b) {
        const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
        text = await new Response(stream).text();
      } else {
        text = new TextDecoder().decode(buf); // already unzipped by the host
      }
      const records = historyRecords(JSON.parse(text));
      return { records, vocab: buildVocab(records) };
    })().catch((e) => {
      loading = null;
      throw e;
    });
  }
  return loading;
}

/** True on Vercel preview deployments (…-git-…vercel.app) and local dev, never on the production site. */
export function previewPricesAllowed() {
  const h = window.location.hostname;
  return /-git-/.test(h) || h === 'localhost' || h === '127.0.0.1';
}

/** Same response shape as GET /api/part-prices. */
export async function searchPartPricesPreview({ q, make, model, includeOther, includeOtherModels }) {
  const { records, vocab } = await loadRecords();
  const out = rankPartPrices(records, vocab, { q, make, model, includeOther, includeOtherModels });
  return { ...out, vehicle: [make, model].filter(Boolean).join(' '), preview: true };
}
