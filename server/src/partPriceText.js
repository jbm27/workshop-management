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

export function canonVehicle(make, model) {
  const text = ` ${String(make || '').toLowerCase().replace(/[^a-z0-9/ -]/g, ' ').replace(/\//g, ' ').replace(/\s+/g, ' ')} ${String(model || '').toLowerCase().replace(/[^a-z0-9/ -]/g, ' ').replace(/\//g, ' ').replace(/\s+/g, ' ')} `;
  for (const [mk, re, families] of MAKES) {
    if (!re.test(text)) continue;
    const fam = families.find(([, fre]) => fre.test(text));
    return { make: mk, family: fam ? fam[0] : '' };
  }
  return { make: '', family: '' };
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
