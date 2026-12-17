// Copy of server/src/partPriceText.js for the browser preview of past prices (keep the two in step: cp server/src/partPriceText.js client/src/utils/partPriceText.js).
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

/**
 * Real make and model family from messy make / model text, e.g. "PRADO" → toyota / prado,
 * "Toyota L/C GX" → toyota / land cruiser, "SHOGUN" → mitsubishi / pajero, "RANGE ROVER" → land rover / range rover.
 * Rules are tried in order; the first make whose pattern matches wins.
 */
const MAKES = [
  ['land rover', /land ?rover|range ?rover|defender|discovery|freelander/, [
    ['range rover', /range ?rover|evoque/], ['defender', /defender|\b(90|110|130)\b/], ['discovery', /discovery|\blr[34]\b/], ['freelander', /freelander/],
  ]],
  ['toyota', /toyota|land ?cruiser|land ?cuiser|landcruiser|\bl ?c\b|\bprado\b|\bpardo\b|hilux|rav ?4|harrier|vitz|vits|probox|corolla|fielder|axio|premio|noah|spacio|vanguard|kluger|fortuner|carina|crown|innova|avensis|pixis|hiace|\bvx\b|\bgx\b/, [
    ['prado', /prado|pardo/], ['hilux surf', /surf/], ['hilux', /hilux/], ['rav4', /rav ?4/], ['harrier', /harrier/], ['vanguard', /vanguard/],
    ['fortuner', /fortuner/], ['hiace', /hiace/], ['probox', /probox/], ['corolla', /corolla|fielder|axio/], ['premio', /premio/], ['noah', /noah/],
    ['vitz', /vitz|vits/], ['land cruiser', /land ?cruiser|land ?cuiser|landcruiser|\bl ?c\b|\bv8\b|\bvx\b|\bgx\b|amazon/],
  ]],
  ['mitsubishi', /mitsubishi|miysubishi|pajero|shogun|\bl200\b|canter|\bcolt\b/, [
    ['pajero io', /pajero ?io|\bio\b/], ['pajero sport', /pajero sport/], ['pajero', /pajero|shogun/], ['l200', /l200/], ['canter', /canter/],
  ]],
  ['nissan', /nissan|datsun|x ?trail|patrol|navara|hardbody|juke|wingroad|sylphy|dualis/, [
    ['patrol', /patrol/], ['x-trail', /x ?trail/], ['navara', /navara|hardbody/], ['juke', /juke/], ['note', /\bnote\b/], ['dualis', /dualis/],
  ]],
  ['subaru', /subaru|impreza|forester|outback|\bxv\b|legacy/, [
    ['impreza', /impreza/], ['forester', /forester/], ['outback', /outback/], ['xv', /\bxv\b/], ['legacy', /legacy/],
  ]],
  ['suzuki', /suzuki|escudo|jimny|vitara/, [['escudo', /escudo|vitara/], ['jimny', /jimny/]]],
  ['mercedes', /mercedes|benz|unimog|sprinter/, [['sprinter', /sprinter/], ['unimog', /unimog/]]],
  ['volkswagen', /volkswagen|\bvw\b|golf|touareg|amarok/, [['golf', /golf/], ['touareg', /touareg/], ['amarok', /amarok/]]],
  ['isuzu', /isuzu|trooper|d ?max/, [['trooper', /trooper/], ['d-max', /d ?max/]]],
  ['lexus', /lexus/, []], ['mazda', /mazda/, []], ['ford', /\bford\b|ranger/, [['ranger', /ranger/]]], ['honda', /honda/, []],
  ['peugeot', /peugeot/, []], ['kia', /\bkia\b/, []], ['hyundai', /hyundai/, []], ['bmw', /\bbmw\b/, []], ['audi', /\baudi\b/, []],
  ['jeep', /\bjeep\b/, []], ['hummer', /hummer|hammer/, []], ['fiat', /\bfiat\b/, []], ['porsche', /porsche/, []], ['jaguar', /jaguar/, []],
  ['volvo', /volvo/, []], ['mg', /\bmg\b/, []], ['mahindra', /mahindra/, []], ['renault', /renault/, []], ['chevrolet', /chevrolet/, []],
];

function canonText(text) {
  const t = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9/ -]/g, ' ').replace(/\//g, ' ').replace(/\s+/g, ' ')} `;
  for (const [mk, re, families] of MAKES) {
    if (!re.test(t)) continue;
    const fam = families.find(([, fre]) => fre.test(t));
    return { make: mk, family: fam ? fam[0] : '' };
  }
  return null;
}

/**
 * The model decides when it names a car on its own ("Prado" is a Toyota even if the make was typed as
 * "Land Rover": Homer / James, 17 Dec 2026, Land Rover prices showed for a Prado). Otherwise make + model.
 */
export function canonVehicle(make, model) {
  const byModel = canonText(model);
  if (byModel && byModel.family) return byModel;
  return canonText(`${make || ''} ${model || ''}`) || { make: '', family: '' };
}

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u', 'y']);

/**
 * Likely the same word misspelt: one missing / extra letter, two letters swapped, or a vowel changed
 * ("stearing" ~ "steering", "allignment" ~ "alignment", "absober" ~ "absorber"). Up to two such slips for
 * long words. Changing one consonant for another is NOT allowed, so "brake" ≠ "brace", "seal" ≠ "seat".
 */
/** Real, different words that look like misspellings of each other: never treated as the same. */
const DIFFERENT_WORDS = [
  ['drier', 'driver'], ['hitch', 'hatch'], ['charger', 'charge'], ['balancer', 'balance'], ['insulator', 'isolator'],
  ['striker', 'sticker'], ['striker', 'stricker'], ['sticker', 'stricker'], ['machined', 'machine'], ['plate', 'plat'],
  ['bolt', 'belt'], ['liner', 'linear'], ['mount', 'mounting'], ['heater', 'heated'], ['cover', 'covers'],
].map(([x, y]) => [x, y].sort().join('|'));
const DIFFERENT = new Set(DIFFERENT_WORDS);

export function similarWord(a, b) {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5 || a[0] !== b[0] || /\d/.test(a + b)) return false;
  if (DIFFERENT.has([a, b].sort().join('|'))) return false;
  const short = Math.min(a.length, b.length) < 6;
  const max = Math.min(a.length, b.length) >= 8 ? 2 : 1;
  if (Math.abs(a.length - b.length) > max) return false;
  // Damerau-Levenshtein with consonant substitutions made too expensive to count.
  const n = a.length;
  const m = b.length;
  const d = Array.from({ length: n + 1 }, (_, i) => [i, ...Array(m).fill(0)]);
  for (let j = 1; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const same = a[i - 1] === b[j - 1];
      // A changed vowel only counts in longer words ("stearing"); in short ones it is often a different word ("hitch"/"hatch").
      const sub = same ? 0 : !short && VOWELS.has(a[i - 1]) && VOWELS.has(b[j - 1]) ? 1 : 99;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + sub);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[n][m] <= max;
}

/* ---------- Past-price search (shared by the server and the browser preview) ---------- */

/** Descriptions that say the part was second-hand. */
export const USED_RE = /second ?hand|2nd ?hand|\bused\b|ex[- ]?jap|recondition|\brecon\b/i;

/** Franchise dealers: genuine parts. Everyone else is aftermarket / local. */
const GENUINE_SUPPLIERS = [/toyota kenya/i, /simba colt/i, /subaru k/i, /dt dobie/i, /crown motors/i, /cmc motors/i, /isuzu/i];

/**
 * Dealers that only sell their own make. A line from one of them on another make is a mis-match in the old
 * records (the purchase order belonged to a different part), so its supplier is not trusted.
 */
const DEALER_MAKES = [
  [/toyota kenya/i, ['toyota', 'lexus']],
  [/simba colt/i, ['mitsubishi']],
  [/subaru k/i, ['subaru']],
  [/isuzu/i, ['isuzu']],
];
export function dealerMismatch(supplier, make) {
  if (!supplier || !make) return false;
  const d = DEALER_MAKES.find(([re]) => re.test(supplier));
  return !!d && !d[1].includes(make);
}

export function supplierKind(name) {
  if (!name) return 'unknown';
  if (/^our store$|chequered flag stores/i.test(name)) return 'store';
  if (GENUINE_SUPPLIERS.some((re) => re.test(name))) return 'genuine';
  return 'aftermarket';
}

export function supplierLabel(name) {
  if (!name) return 'Supplier not recorded';
  if (/petty cash/i.test(name)) return 'Bought locally (petty cash)';
  if (/chequered flag stores/i.test(name)) return 'Our store';
  return name;
}

/** Mechanic Desk history rows ({ d, mk, md, dt, p, c, s }) → search records. */
export function historyRecords(rows) {
  return rows.map((r) => {
    const car = canonVehicle(r.mk, r.md);
    const mismatch = dealerMismatch(r.s, car.make);
    return {
      description: r.d,
      make: r.mk || '',
      model: r.md || '',
      date: r.dt || '',
      price: Number(r.p) || 0,
      used: USED_RE.test(r.d),
      cost: mismatch ? null : Number(r.c) || null,
      supplier: mismatch ? '' : r.s || '',
      source: 'mechanic_desk',
      tokens: partTokens(r.d),
      car,
    };
  });
}

/** Every word used in the records, with how often. */
export function buildVocab(records, base = null) {
  const vocab = new Map(base || []);
  for (const rec of records) for (const t of rec.tokens) vocab.set(t, (vocab.get(t) || 0) + 1);
  return vocab;
}

/** Words in past descriptions that count as this query word: itself, a misspelling of it, or (last word) a longer word it starts. */
function wordMatches(q, vocab, isLast) {
  const out = new Set([q]);
  for (const w of vocab.keys()) {
    if (w === q) continue;
    if (isLast && q.length >= 2 && w.startsWith(q)) out.add(w);
    else if (similarWord(q, w)) out.add(w);
  }
  return out;
}

/** 2 = same make and model, 1 = same make, 0 = another make (or the car is unknown). */
function vehicleLevel(car, target) {
  if (!target.make || !car.make || car.make !== target.make) return 0;
  return target.family && car.family === target.family ? 2 : 1;
}

/** How old a past price is: 0 = within 12 months, 1 = within 3 years, 2 = older or no date. */
export function priceAgeTier(date, now = Date.now()) {
  const d = String(date || '').slice(0, 10);
  if (!d) return 2;
  const day = (n) => new Date(now - n * 864e5).toISOString().slice(0, 10);
  if (d >= day(365)) return 0;
  if (d >= day(3 * 365)) return 1;
  return 2;
}

function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/**
 * Search past prices for a part on (ideally) the same car.
 * Only the customer's make is shown when we know it (no Subaru prices on a Land Rover); other makes are
 * counted in `other_makes` and returned only with includeOther. Misspelt past descriptions are matched too
 * ("stearing" for "steering"); the spellings found are listed in `spellings`.
 */
export function rankPartPrices(all, vocab, { q, make, model, limit = 6, includeOther = false, includeOtherModels = false }) {
  const qTokens = partTokens(q);
  if (!qTokens.length) return { query: q, options: [] };
  const target = canonVehicle(make, model);
  // No car (or a make we don't recognise): showing every make is how Land Rover parts ended up on a Prado quote.
  // Ask for the vehicle first; includeOther still searches everything on purpose.
  if (!target.make && !includeOther) return { query: q, options: [], needs_vehicle: true, other_makes: 0, other_models: 0 };

  const matchSets = qTokens.map((t, i) => wordMatches(t, vocab, i === qTokens.length - 1));

  const hits = [];
  let otherMakes = 0;
  const spellingCounts = new Map();
  for (const rec of all) {
    if (!(rec.price > 0)) continue;
    const t = rec.tokens;
    const used = [];
    let ok = true;
    for (let i = 0; i < matchSets.length; i++) {
      const w = t.find((x) => matchSets[i].has(x));
      if (!w) { ok = false; break; }
      if (w !== qTokens[i] && !w.startsWith(qTokens[i])) used.push(w);
    }
    if (!ok) continue;
    const level = vehicleLevel(rec.car, target);
    if (target.make && level === 0) {
      otherMakes++;
      if (!includeOther) continue;
    }
    for (const w of used) spellingCounts.set(w, (spellingCounts.get(w) || 0) + 1);
    hits.push({ rec, level, extra: t.length - qTokens.length });
  }
  const spellings = [...spellingCounts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([word, count]) => ({ word, count }));
  // Same model first: when the car's own model has prices, other models of the make are only counted (shown on request).
  let otherModels = 0;
  if (target.family && !includeOtherModels && hits.some((h) => h.level === 2)) {
    otherModels = new Set(hits.filter((h) => h.level === 1).map((h) => supplierLabel(h.rec.supplier))).size;
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].level === 1) hits.splice(i, 1);
  }
  if (!hits.length) return { query: q, options: [], other_makes: otherMakes, other_models: otherModels, spellings, make: target.make, family: target.family };
  // Best record per supplier: closest car, then closest description, then most recent.
  // How closely the name matches: 0 = same words, 1 = one extra word ("front windscreen"), 2 = more.
  const closeness = (h) => Math.min(Math.max(h.extra, 0), 2);
  // How recent the sale is: 0 = last 12 months, 1 = last 3 years, 2 = older. Prices go up, so on a
  // like-for-like match the newest sale gives the most accurate cost.
  const stale = (date) => priceAgeTier(date);
  // Our own system's prices are newer than the Mechanic Desk history, so they win on an equal match.
  const ours = (rec) => (rec.source === 'workshop' ? 0 : 1);
  const better = (a, b) =>
    b.level - a.level ||
    closeness(a) - closeness(b) ||
    Number(!!a.rec.used) - Number(!!b.rec.used) ||
    stale(a.rec.date) - stale(b.rec.date) ||
    ours(a.rec) - ours(b.rec) ||
    String(b.rec.date).localeCompare(String(a.rec.date));
  const groups = new Map();
  for (const h of hits) {
    const key = supplierLabel(h.rec.supplier);
    const g = groups.get(key) || { hits: [] };
    g.hits.push(h);
    groups.set(key, g);
  }
  const options = [];
  for (const [label, g] of groups) {
    g.hits.sort(better);
    // Skip one-off odd prices (typos, a different part with the same name): with 3+ comparable sales,
    // a price under a third or over 3x the middle price is not used as the estimate.
    let best = g.hits[0];
    const peers = g.hits.filter((h) => h.level === best.level && closeness(h) === closeness(best));
    if (peers.length >= 3) {
      const mid = median(peers.map((h) => h.rec.price));
      best = peers.find((h) => h.rec.price >= mid / 3 && h.rec.price <= mid * 3) || best;
    }
    const same = g.hits.filter((h) => h.level === best.level && closeness(h) === closeness(best));
    const recent = same.slice(0, 5).map((h) => h.rec.price);
    options.push({
      supplier: label,
      kind: supplierKind(best.rec.supplier),
      price: best.rec.price,
      date: best.rec.date,
      description: best.rec.description,
      vehicle: [best.rec.make, best.rec.model].filter(Boolean).join(' ') || 'car not recorded',
      cost: best.rec.cost,
      level: best.level,
      exact: best.extra <= 0,
      closeness: closeness(best),
      matches: same.length,
      range: recent.length > 1 ? [Math.min(...recent), Math.max(...recent)] : null,
      source: best.rec.source,
      used: !!best.rec.used,
      age: priceAgeTier(best.rec.date),
      ours_count: same.filter((h) => h.rec.source === 'workshop').length,
    });
  }
  options.sort(
    (a, b) =>
      b.level - a.level ||
      a.closeness - b.closeness ||
      Number(a.used) - Number(b.used) ||
      stale(a.date) - stale(b.date) ||
      (a.source === 'workshop' ? 0 : 1) - (b.source === 'workshop' ? 0 : 1) ||
      (a.kind === 'unknown') - (b.kind === 'unknown') ||
      String(b.date).localeCompare(String(a.date)),
  );
  // Keep genuine and aftermarket both visible: up to `limit` overall, at least the best genuine one.
  const top = options.slice(0, limit);
  const genuine = options.find((o) => o.kind === 'genuine' && o.level >= 1);
  if (genuine && !top.includes(genuine)) top[top.length - 1] = genuine;
  return { query: q, options: top, other_makes: includeOther ? 0 : otherMakes, other_models: otherModels, spellings, make: target.make, family: target.family };
}

/* ---------- Second-hand parts ---------- */

/** Lines a second-hand part makes no sense for (labour, services, fluids, consumables, small fixings). */
const NOT_SECOND_HAND = /labou?r|service|diagnos|alignment|balanc|inspect|test|scan|cod(e|ing)|program|\bfees?\b|\bcharges?\b|transport|\btow(ing)?\b|sublet|wash|polish|paint|spray|weld|oil|fluid|coolant|filter|grease|sealant|gasket|seal\b|o-?ring|bolt|nut\b|screw|clip|washer|bulb|fuse|wiper|tyre|tire|refill|gas\b|consumable|battery|brake pad|pads\b|disc pad|shoe|belt|hose|plug|cable tie|tape|glue|\brags?\b|cleaner|degreaser|additive/i;

/** Can the customer ask for a second-hand version of this quote line? */
export function secondHandEligible(item) {
  const type = String(item?.type || '').toLowerCase();
  if (type === 'labour' || type === 'header') return false;
  if (!(Number(item?.unit_price) > 0)) return false;
  return !NOT_SECOND_HAND.test(String(item?.description || ''));
}

/** Rough second-hand price range: a share of the new price, rounded to KES 100. */
export const SECOND_HAND_SHARE = [0.4, 0.6];
export function roughSecondHandPrice(newPrice) {
  const p = Number(newPrice) || 0;
  const r = (x) => Math.max(100, Math.round((p * x) / 100) * 100);
  return [r(SECOND_HAND_SHARE[0]), r(SECOND_HAND_SHARE[1])];
}
