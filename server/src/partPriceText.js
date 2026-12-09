/** Text helpers shared by the part price history builder and the price search. */

const STOP = new Set(['set', 'of', 'and', 'the', 'for', 'a', 'x', 'pc', 'pcs', 'piece', 'pieces', 'new', 'kit', 'with', 'to']);
const ALIAS = { fr: 'front', frt: 'front', rr: 'rear', lh: 'left', rh: 'right', assy: 'assembly', shocks: 'shock', absorbers: 'absorber' };

export function normPartText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Simple singular form so "pads" matches "pad" and "bushes" matches "bush". */
function stem(w) {
  if (ALIAS[w]) w = ALIAS[w];
  if (w.length > 4 && w.endsWith('es') && /(sh|ch|x|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** Meaningful words of a part description, singular, without filler words. */
export function partTokens(s) {
  return normPartText(s)
    .split(' ')
    .filter((w) => w && !STOP.has(w))
    .map(stem);
}
