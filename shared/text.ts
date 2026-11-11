// ─────────────────────────────────────────────────────────────
// Parikshio — text primitives shared by the answer-key matcher
// and the grading rules. Kept in its own module so `grade.ts` and
// `answerKey.ts` can both use them without importing each other.
// ─────────────────────────────────────────────────────────────

/** Devanagari script (Hindi, Marathi, Sanskrit …). */
const DEVANAGARI = /[\u0900-\u097F]/;

/** True when the text contains Hindi (Devanagari) letters. */
export function hasDevanagari(text: string): boolean {
  return DEVANAGARI.test(text ?? '');
}

/**
 * Normalise a free-text answer for tolerant comparison. Unicode-aware, so a
 * Hindi answer keeps its letters (and vowel signs) instead of collapsing to an
 * empty string; Devanagari digits become ASCII ("२५६" = "256").
 */
export function normalise(value: string): string {
  return (value ?? '')
    .toString()
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u0966-\u096F]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/[\u2018\u2019\u201c\u201d]/g, "'")
    .replace(/[\u0964\u0965]/g, ' ') // danda । ॥ (Hindi full stops)
    .replace(/[^\p{L}\p{M}\p{N}\s.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Counts words that carry letters or digits (a lone "=" or "-" is not a word). */
export function countWords(text: string): number {
  return (text ?? '')
    .trim()
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

/** Levenshtein distance — used for typo-tolerant answer matching. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

// ── tokens ────────────────────────────────────────────────────

/**
 * Function words that carry no subject content. Deliberately short: a word
 * that might be the point of the answer ("not", "all", "one") stays in, because
 * dropping it would let a wrong answer match a key it contradicts.
 */
const STOPWORDS = new Set([
  'a', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'during', 'each', 'either', 'etc', 'for', 'from', 'had', 'has', 'have',
  'he', 'her', 'here', 'hers', 'him', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its',
  'may', 'me', 'might', 'mr', 'mrs', 'must', 'my', 'of', 'on', 'or', 'our', 'out', 'over', 'own',
  'shall', 'she', 'should', 'since', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'them',
  'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too', 'until', 'up', 'upon',
  'us', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom',
  'whose', 'why', 'will', 'with', 'would', 'you', 'your',
  // Hindi function words, for a key or answer written in Devanagari.
  'का', 'के', 'की', 'को', 'कि', 'है', 'हैं', 'था', 'थे', 'थी', 'और', 'या', 'में', 'से', 'पर',
  'एक', 'यह', 'वह', 'ये', 'वे', 'हो', 'होता', 'होती', 'होते', 'करना', 'लिए', 'भी', 'तो'
]);

export function isStopword(token: string): boolean {
  return STOPWORDS.has(token);
}

/**
 * Light suffix stripping so "memories" matches "memory" and "used" matches
 * "uses". Applied to both sides of every comparison, so it only has to be
 * consistent, not linguistically perfect.
 */
export function stem(token: string): string {
  let t = token;
  if (t.length > 4 && t.endsWith('ies')) t = `${t.slice(0, -3)}y`;
  else if (t.length > 4 && t.endsWith('ing')) t = t.slice(0, -3);
  else if (t.length > 3 && t.endsWith('ed')) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith('es')) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
  if (t.length > 3 && t.endsWith('ly')) t = t.slice(0, -2);
  // A trailing vowel is the commonest spelling difference left over
  // ("storage"/"storages", "use"/"used" → "us").
  if (t.length >= 3 && (t.endsWith('e') || t.endsWith('y'))) t = t.slice(0, -1);
  return t;
}

/**
 * Content word stems of a piece of text, in order and de-duplicated.
 * Punctuation at word edges is dropped first, so "scattering." still yields
 * "scatter" while a decimal such as "9.8" keeps its point.
 */
export function contentTokens(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const word of normalise(text).split(' ')) {
    const bare = word.replace(/^[.'-]+|[.'-]+$/g, '');
    if (!bare || !/[\p{L}\p{N}]/u.test(bare)) continue;
    if (isStopword(bare)) continue;
    const s = stem(bare);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * Whether two content-word stems refer to the same thing. Exact first, then one
 * edit apart for longer stems so a spelling slip ("secondry") still matches.
 */
export function stemsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  return editDistance(a, b) <= 1;
}

/** True when any stem in `haystack` refers to the same thing as `needle`. */
export function tokenPresent(needle: string, haystack: readonly string[]): boolean {
  for (const token of haystack) {
    if (stemsMatch(needle, token)) return true;
  }
  return false;
}
