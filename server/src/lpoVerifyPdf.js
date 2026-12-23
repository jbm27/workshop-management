import QRCode from 'qrcode';
import { db } from './db.js';
import { config } from './config.js';
import { newLpoPublicVerifyToken } from './lpoPublicToken.js';

function normalizeBaseUrl(s) {
  return String(s || '').trim().replace(/\/+$/, '');
}

function requestBaseUrl(req) {
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const xfHost = String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
  const proto = xfProto || req?.protocol || 'http';
  const host = xfHost || String(req?.get?.('host') || '').trim();
  if (!host) return '';
  return normalizeBaseUrl(`${proto}://${host}`);
}

function resolvePublicBaseUrl(req) {
  const envBase = normalizeBaseUrl(process.env.PUBLIC_BASE_URL || '');
  if (envBase) return envBase;
  const reqBase = requestBaseUrl(req);
  if (reqBase) return reqBase;
  return normalizeBaseUrl(config.publicBaseUrl || 'http://localhost:3001');
}

/** Persist an unguessable token if the LPO does not already have one. */
export function ensureLpoVerifyToken(lpo) {
  let token = String(lpo?.public_verify_token || '').trim();
  if (!token) {
    token = newLpoPublicVerifyToken();
    if (lpo?.id) {
      db.prepare(`UPDATE lpos SET public_verify_token = ?, updated_at = datetime('now') WHERE id = ?`).run(token, lpo.id);
    }
    if (lpo) lpo.public_verify_token = token;
  }
  return token;
}

export function resolveLpoVerifyUrl(lpo, req) {
  const token = ensureLpoVerifyToken(lpo);
  const base = resolvePublicBaseUrl(req);
  return `${base}/api/public/lpo-verify/${token}`;
}

/**
 * Ensures `lpo` has a verify token, draws a QR + caption on the PDF, returns Y below the block.
 * @param {import('pdfkit')} doc
 * @param {Record<string, unknown>} lpo - row including `id`, `public_verify_token`
 * @param {{ margin: number; contentWidth: number; y: number }} box
 * @param {import('express').Request} req
 * @param {{ qrSize?: number }} [opts] qrSize in PDF points (default 72; thermal uses ~56)
 */
export async function embedLpoVerifyQr(doc, lpo, box, req, opts = {}) {
  const { margin, contentWidth } = box;
  let y = box.y;
  const verifyUrl = resolveLpoVerifyUrl(lpo, req);
  let qrBuf;
  try {
    qrBuf = await QRCode.toBuffer(verifyUrl, { type: 'png', width: 240, margin: 1 });
  } catch (e) {
    console.error('[LPO PDF] QR encode failed', e);
    return y;
  }
  const qrW = Math.min(Number(opts.qrSize) || 72, Math.max(40, contentWidth));
  const caption = 'Supplier: scan this QR code to confirm this order on our system before releasing parts.';
  const gap = 8;
  const captionWidth = contentWidth - qrW - gap;
  // Narrow slips: stack caption above QR so neither clips the 108 mm width.
  if (captionWidth < 90) {
    doc.fontSize(7).font('Helvetica').fillColor('#333333');
    doc.text(caption, margin, y, { width: contentWidth });
    y = doc.y + 4;
    const qrX = margin + Math.max(0, (contentWidth - qrW) / 2);
    doc.image(qrBuf, qrX, y, { width: qrW, height: qrW });
    return y + qrW + 8;
  }
  const qrX = margin + contentWidth - qrW;
  doc.image(qrBuf, qrX, y, { width: qrW, height: qrW });
  doc.fontSize(7).font('Helvetica').fillColor('#333333');
  doc.text(caption, margin, y, { width: captionWidth });
  return Math.max(doc.y, y + qrW) + 10;
}
