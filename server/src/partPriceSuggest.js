/**
 * Offline historical unit-price suggestions for quote/invoice line descriptions.
 * Normalise + token match against invoice_items (excludes labour). No ML stack.
 */

import { db } from './db.js';

const CACHE_TTL_MS = 60_000;
const MAX_MATCHES = 8;
const MIN_QUERY_LEN = 2;

/** @type {{ builtAt: number, groups: Map<string, GroupStats>, tokenIndex: Map<string, Set<string>> } | null} */
let cache = null;

/**
 * @typedef {{
 *   key: string,
 *   sampleDescription: string,
 *   count: number,
 *   prices: number[],
 *   lastUnitPrice: number | null,
 *   lastAt: string | null,
 * }} GroupStats
 */

export function normalizePartDescription(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/['"`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizePartDescription(value) {
  return normalizePartDescription(value)
    .split(' ')
    .filter((t) => t.length >= 2);
}

function medianSorted(sorted) {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100;
  }
  return sorted[mid];
}

function modeRounded(prices) {
  if (!prices.length) return null;
  const freq = new Map();
  for (const p of prices) {
    const r = Math.round(p);
    freq.set(r, (freq.get(r) || 0) + 1);
  }
  let best = null;
  let bestN = 0;
  for (const [price, n] of freq) {
    if (n > bestN || (n === bestN && (best == null || price < best))) {
      best = price;
      bestN = n;
    }
  }
  return best;
}

function priceStats(group) {
  const sorted = group.prices.slice().sort((a, b) => a - b);
  const median = medianSorted(sorted);
  const mostCommon = modeRounded(group.prices);
  return {
    count: group.count,
    median,
    most_common: mostCommon,
    last: group.lastUnitPrice,
    last_at: group.lastAt,
    min: sorted[0] ?? null,
    max: sorted[sorted.length - 1] ?? null,
    sample_description: group.sampleDescription,
    normalized_key: group.key,
  };
}

/**
 * Build / refresh in-memory index from invoice_items (non-labour, priced).
 * Safe for ~50k+ lines in sql.js — rebuilt at most once per CACHE_TTL_MS.
 */
export function ensurePartPriceIndex(options = {}) {
  const force = Boolean(options.force);
  const now = Date.now();
  if (!force && cache && now - cache.builtAt < CACHE_TTL_MS) return cache;

  const rows = db
    .prepare(
      `
    SELECT description, unit_price, created_at, type
    FROM invoice_items
    WHERE unit_price IS NOT NULL
      AND unit_price > 0
      AND LOWER(COALESCE(type, '')) != 'labour'
      AND LOWER(COALESCE(type, '')) != 'header'
      AND TRIM(COALESCE(description, '')) != ''
  `,
    )
    .all();

  /** @type {Map<string, GroupStats>} */
  const groups = new Map();
  /** @type {Map<string, Set<string>>} */
  const tokenIndex = new Map();

  for (const row of rows) {
    const key = normalizePartDescription(row.description);
    if (!key) continue;
    const unit = Number(row.unit_price);
    if (!Number.isFinite(unit) || unit <= 0) continue;
    const at = row.created_at ? String(row.created_at) : null;

    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        sampleDescription: String(row.description).trim(),
        count: 0,
        prices: [],
        lastUnitPrice: null,
        lastAt: null,
      };
      groups.set(key, g);
      for (const tok of tokenizePartDescription(key)) {
        if (!tokenIndex.has(tok)) tokenIndex.set(tok, new Set());
        tokenIndex.get(tok).add(key);
      }
    }
    g.count += 1;
    g.prices.push(unit);
    if (!g.lastAt || (at && at >= g.lastAt)) {
      g.lastAt = at || g.lastAt;
      g.lastUnitPrice = unit;
      g.sampleDescription = String(row.description).trim();
    }
  }

  cache = { builtAt: now, groups, tokenIndex };
  return cache;
}

/** Test helper — inject a pre-built index without touching the DB. */
export function _setPartPriceIndexForTests(next) {
  cache = next;
}

export function invalidatePartPriceIndex() {
  cache = null;
}

/**
 * Score how well candidate key matches query tokens (0..1).
 * Prefers candidates that cover query tokens; slight bonus when lengths are close.
 */
export function scorePartMatch(queryKey, candidateKey) {
  const qTokens = tokenizePartDescription(queryKey);
  const cTokens = tokenizePartDescription(candidateKey);
  if (!qTokens.length || !cTokens.length) return 0;
  if (queryKey === candidateKey) return 1;

  const cSet = new Set(cTokens);
  let hit = 0;
  for (const t of qTokens) {
    if (cSet.has(t)) hit += 1;
  }
  const coverage = hit / qTokens.length;
  if (coverage < 0.5) return 0;

  const qSet = new Set(qTokens);
  let reverseHit = 0;
  for (const t of cTokens) {
    if (qSet.has(t)) reverseHit += 1;
  }
  const reverse = reverseHit / cTokens.length;
  const lengthPenalty = Math.abs(qTokens.length - cTokens.length) / Math.max(qTokens.length, cTokens.length);
  return Math.max(0, coverage * 0.75 + reverse * 0.25 - lengthPenalty * 0.15);
}

/**
 * @param {string} query
 * @param {{ limit?: number }} [options]
 */
export function suggestPartPrices(query, options = {}) {
  const q = normalizePartDescription(query);
  if (q.length < MIN_QUERY_LEN) {
    return { query: String(query || '').trim(), normalized: q, matches: [] };
  }

  const index = ensurePartPriceIndex();
  const limit = Math.min(Math.max(Number(options.limit) || 5, 1), MAX_MATCHES);

  /** @type {{ key: string, score: number }[]} */
  const scored = [];

  const exact = index.groups.get(q);
  if (exact) scored.push({ key: q, score: 1 });

  const candidateKeys = new Set();
  for (const tok of tokenizePartDescription(q)) {
    const set = index.tokenIndex.get(tok);
    if (!set) continue;
    for (const key of set) candidateKeys.add(key);
  }

  for (const key of candidateKeys) {
    if (key === q) continue;
    const score = scorePartMatch(q, key);
    if (score >= 0.55) scored.push({ key, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ca = index.groups.get(a.key)?.count || 0;
    const cb = index.groups.get(b.key)?.count || 0;
    return cb - ca;
  });

  const matches = [];
  const seen = new Set();
  for (const { key, score } of scored) {
    if (seen.has(key)) continue;
    seen.add(key);
    const group = index.groups.get(key);
    if (!group) continue;
    const stats = priceStats(group);
    matches.push({
      score: Math.round(score * 1000) / 1000,
      ...stats,
      suggested_unit_price: stats.median,
    });
    if (matches.length >= limit) break;
  }

  return {
    query: String(query || '').trim(),
    normalized: q,
    match_count: matches.length,
    best: matches[0] || null,
    matches,
  };
}
