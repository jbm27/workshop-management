import crypto from 'crypto';

const MIN_KEY_LENGTH = 24;

function bearerToken(req) {
  const header = req.headers?.authorization;
  if (!header) return null;
  const match = String(header).match(/^Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : null;
}

/** Customer ids allowed to appear on the hire-desk lookup. Invalid values mean "not configured". */
export function parseFleetCustomerIds(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const ids = [];
  for (const part of text.split(',')) {
    const token = part.trim();
    if (!/^[1-9]\d*$/.test(token)) return [];
    ids.push(Number(token));
  }
  return [...new Set(ids)];
}

export function fleetConfig() {
  const apiKey = String(process.env.HIRE_FLEET_API_KEY || '').trim();
  const customerIds = parseFleetCustomerIds(process.env.HIRE_FLEET_CUSTOMER_IDS);
  return {
    apiKey,
    customerIds,
    configured: apiKey.length >= MIN_KEY_LENGTH && customerIds.length > 0,
  };
}

export function secretsMatch(provided, expected) {
  const left = Buffer.from(String(provided), 'utf8');
  const right = Buffer.from(String(expected), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Hire-desk key only. A workshop staff session is not accepted here. */
export function requireFleetAccess(req, res, next) {
  const { apiKey, configured } = fleetConfig();
  if (!configured) {
    return res.status(503).json({ error: 'Fleet lookup is not configured' });
  }
  const token = bearerToken(req);
  if (!token || !secretsMatch(token, apiKey)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}
