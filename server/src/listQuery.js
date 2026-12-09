/**
 * Shared list pagination helpers for large post-import tables.
 * Caps keep sql.js + JSON payloads from returning entire history by default.
 */

export function parseLimitOffset(query, { defaultLimit = 200, maxLimit = 2000 } = {}) {
  const rawLimit = query?.limit;
  const rawOffset = query?.offset;
  let limit = defaultLimit;
  if (rawLimit != null && String(rawLimit).trim() !== '') {
    const n = parseInt(rawLimit, 10);
    if (Number.isFinite(n) && n > 0) limit = n;
  }
  limit = Math.min(Math.max(1, limit), maxLimit);

  let offset = 0;
  if (rawOffset != null && String(rawOffset).trim() !== '') {
    const n = parseInt(rawOffset, 10);
    if (Number.isFinite(n) && n >= 0) offset = n;
  }
  return { limit, offset };
}

/** SQL fragment: `LIMIT ? OFFSET ?` — push limit then offset onto params. */
export function appendLimitOffset(sql, params, { limit, offset }) {
  return {
    sql: `${sql} LIMIT ? OFFSET ?`,
    params: [...params, limit, offset],
  };
}
