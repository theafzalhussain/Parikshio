// ─────────────────────────────────────────────────────────────
// Parikshio — answer-key matching for written answers
//
// One matcher, used by every grading path, so the answer shown in the question
// bank and the marks awarded in a live session can never disagree. It answers a
// single question: how much of the examiner's key does this answer actually
// cover?
//
// The result is used as a *floor*, never a ceiling: the AI evaluator may award
// more than the key match suggests, never less. That is what makes a correct
// answer safe — if the student said what the key says, no model can mark it
// wrong.
// ─────────────────────────────────────────────────────────────

import type { QuestionType } from './types';
import { contentTokens, countWords, normalise, tokenPresent } from './text';

export interface KeyInput {
  type: QuestionType;
  points: number;
  prompt: string;
  acceptedAnswers: string[];
  explanation?: string;
}

export interface KeyPointMatch {
  /** The key point as the examiner wrote it (trimmed). */
  text: string;
  /** Content-word stems this point is made of. */
  total: number;
  /** How many of them the answer contains. */
  matched: number;
  /** 0–1 credit for this point. */
  score: number;
}

export interface KeyMatch {
  /** How the match was established. `none` means the key was not met at all. */
  kind: 'exact' | 'coverage' | 'none';
  /** 0–1 share of the key the answer covers. 1 = everything the key asks for. */
  coverage: number;
  points: KeyPointMatch[];
  /** Key points needed for full credit — lower than `points.length` for "any six …". */
  required: number;
  referenceWords: number;
  answerWords: number;
  /** The answer reproduces the examiner's own wording, so its marks are not in doubt. */
  verbatim: boolean;
  /** The answer reads as prose rather than a list of the key's words. */
  prose: boolean;
}

export const EMPTY_MATCH: KeyMatch = {
  kind: 'none',
  coverage: 0,
  points: [],
  required: 0,
  referenceWords: 0,
  answerWords: 0,
  verbatim: false,
  prose: false
};

/** Matching this share of a key point's content words earns the whole point. */
const POINT_FULL_AT = 0.6;
/** A point with this many words needs at least two hits, so one stray word proves nothing. */
const MIN_HITS_FOR_LONG_POINT = 2;
/** Never split a key into more points than this. */
const MAX_KEY_POINTS = 24;
/**
 * A coverage match must also be this share of the examiner's own model answer
 * before it counts as complete. Stops a short keyword list from claiming every
 * point of a long model answer.
 */
const FULL_CREDIT_LENGTH_RATIO = 0.6;
/**
 * A key this short ("Photosynthesis", "CPU") says the examiner wants the term,
 * not an essay, so the length guard above does not apply to it.
 */
const BRIEF_KEY_WORDS = 3;
/**
 * The most a coverage match alone is worth, as a share of the question.
 *
 * Deliberately modest. Word overlap proves an answer is *about* the right
 * material; it cannot tell a correct explanation from one that says the
 * opposite using the same vocabulary. So coverage guarantees the answer is not
 * marked wrong, and the AI evaluator — which reads the meaning — awards the
 * rest. Reproducing the examiner's own wording is the one case where the key
 * can safely award full marks on its own (see `verbatim`).
 */
const COVERAGE_FLOOR_SHARE = 0.34;
/**
 * Below this share of function words a piece of text is a list, not an answer.
 * Compared against the examiner's own key so a key that is itself a list is
 * judged on its own terms.
 */
const PROSE_RATIO = 0.5;

// ── cleaning the key ──────────────────────────────────────────

/**
 * Mark allocations the examiner wrote into the key — "(1 mark)", "[2]",
 * "0.5 mark each", "(1 mark for all three)". They are instructions to the
 * marker, not content a student has to reproduce.
 */
const MARK_NOTE =
  /\(\s*(?:\d+(?:[./]\d+)?|½|¼|¾|one|two|three|half)\s*(?:marks?|pts?|points?)\b[^)]*\)|\[\s*\d+(?:[./]\d+)?\s*\]|\b(?:\d+(?:[./]\d+)?|½|¼|¾)\s*(?:marks?|pts?)\b(?:\s+(?:each|every|per\s+\w+|for\s+(?:all\s+)?(?:\w+\s*){0,3}))?/gi;

/** Lead-ins that introduce the key without being part of it. */
const KEY_LEAD_IN = /^\s*(?:ans(?:wer)?|sol(?:ution)?|key|model\s+answer|expected\s+answer)\s*[:.\-–)]\s*/i;

/** "e.g." / "for example" opening a list item — a cue, not content. */
const EXAMPLE_LEAD_IN = /^\s*(?:e\.?\s*g\.?|eg|for\s+example|such\s+as|for\s+instance|viz\.?|namely)\s*[:,.]?\s*/i;

/**
 * A fragment that is only an instruction to the candidate — "Any six",
 * "Attempt any 3 of the following". The paper's answer key often opens with
 * one, and it used to survive as a marking point of its own: the AI was shown
 * "Any six" as something to credit, and the coverage denominator counted it as
 * a point no answer could ever match.
 */
const INSTRUCTION_ONLY =
  /^\s*(?:attempt\s+|write\s+|give\s+|name\s+|list\s+|state\s+|mention\s+|explain\s+|describe\s+)?(?:any|at\s*least|atleast)\s+(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:of\s+(?:the\s+)?(?:follow(?:ing)?|these|above)|points?|items?|each)?\s*[.:,;-]*\s*$/i;

/** "e.g." and friends would otherwise be read as the end of a sentence. */
const ABBREVIATIONS: [RegExp, string][] = [
  [/\be\.\s*g\./gi, '\u0001'],
  [/\bi\.\s*e\./gi, '\u0002'],
  [/\betc\./gi, '\u0003'],
  [/\bviz\./gi, '\u0004'],
  [/\bvs\./gi, '\u0005'],
  [/\bno\./gi, '\u0006'],
  [/\bfig\./gi, '\u0007']
];

function maskAbbreviations(text: string): string {
  return ABBREVIATIONS.reduce((acc, [re, token]) => acc.replace(re, token), text);
}

function unmaskAbbreviations(text: string): string {
  return ABBREVIATIONS.reduce((acc, [, token], i) => {
    const plain = ['e.g.', 'i.e.', 'etc.', 'viz.', 'vs.', 'no.', 'fig.'][i];
    return acc.split(token).join(plain);
  }, text);
}

function cleanKeyText(text: string): string {
  return (text ?? '')
    .replace(MARK_NOTE, ' ')
    .replace(KEY_LEAD_IN, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ── "any six …" ───────────────────────────────────────────────

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12
};

/**
 * "Explain **any six** keyboard shortcuts" — the key may list more than the
 * question asks for, and a student who gives six of eight deserves full marks.
 * Returns the count the question asks for, or `null`.
 *
 * Only "any N" and "at least N" count. A bare "Name one magnetic device" is
 * not a choice from a list — it is one of several things the question wants —
 * and reading it as "one key point is enough" let a half-finished answer take
 * full marks.
 */
function requestedCount(text: string): number | null {
  const re = /\b(?:any|at\s*least|atleast)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i;
  const hit = re.exec(text ?? '');
  if (!hit) return null;
  const token = hit[1].toLowerCase();
  const value = /^\d+$/.test(token) ? Number(token) : NUMBER_WORDS[token];
  // "any one" is a real instruction, but a count of 1 is too blunt a lever to
  // apply automatically, so it is ignored.
  return Number.isFinite(value) && value >= 2 && value <= 30 ? value : null;
}

/**
 * How many of the key's points this question actually asks for, when it says
 * so ("any six of the following"). The AI evaluator is told this too: without
 * it, a model looking at a seven-item marking reference docks marks from a
 * student who correctly gave the six the question wanted.
 */
export function requestedKeyCount(q: KeyInput): number | null {
  const points = keyPointsOf(q);
  if (points.length < 2) return null;
  const asked = requestedCount(q.prompt) ?? requestedCount((q.acceptedAnswers ?? []).join(' '));
  if (asked === null || asked >= points.length) return null;
  return Math.max(1, asked);
}

// ── splitting the key into points ─────────────────────────────

function splitSentences(text: string): string[] {
  const masked = maskAbbreviations(text);
  return masked
    // A full stop or semicolon that is not inside a number ("9.8") ends a point.
    .split(/\s*[;\n]\s*|(?<!\d)\.(?!\d)\s*/)
    .map((piece) => unmaskAbbreviations(piece).trim())
    .filter(Boolean);
}

/**
 * The key points a written answer is marked against. Several accepted answers
 * are already one point each; a single block is split into the sentences (or,
 * for a plain list, the items) the examiner wrote.
 */
export function keyPointsOf(q: KeyInput): string[] {
  const entries = (q.acceptedAnswers ?? []).map(cleanKeyText).filter((a) => contentTokens(a).length > 0);
  if (entries.length === 0) return [];

  let pieces: string[];
  if (entries.length > 1) {
    pieces = entries;
  } else {
    pieces = splitSentences(entries[0]);
    // A one-sentence key that is really a comma-separated list ("Ctrl + S save,
    // Win + D show desktop, …") is marked item by item.
    if (pieces.length === 1) {
      const items = pieces[0].split(/\s*,\s*/).map((s) => s.trim()).filter(Boolean);
      const worthSplitting = items.length >= 3 && q.points >= 2;
      if (worthSplitting) pieces = items;
    }
  }

  // Pure instructions ("Any six") are dropped — they are not something a
  // student can be credited for. A fragment with a single content word is
  // folded into the point before it, but kept when it stands alone: a key that
  // is just a term ("Photosynthesis") is the whole answer.
  const out: string[] = [];
  for (const raw of pieces) {
    const piece = raw.replace(EXAMPLE_LEAD_IN, '').trim();
    if (!piece || INSTRUCTION_ONLY.test(piece)) continue;
    const tokens = contentTokens(piece);
    if (tokens.length === 0) continue;
    if (tokens.length < 2 && out.length > 0) {
      out[out.length - 1] = `${out[out.length - 1]} ${piece}`;
      continue;
    }
    out.push(piece);
  }
  return out.slice(0, MAX_KEY_POINTS);
}

// ── the match ─────────────────────────────────────────────────

/**
 * Alternatives the examiner offered inside one key point: "Magnetic: HDD or
 * floppy disk", "CD, DVD or Blu-ray". Naming any one of them makes the point,
 * so they are scored separately and the best is kept — otherwise a student who
 * correctly named one device lost marks for not listing the others too.
 */
function alternativesOf(point: string): string[] {
  const parts = point
    .split(/\s+or\s+|\s*\/\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts : [];
}

/**
 * Content words the key shares with the question itself carry no evidence: a
 * student can copy them straight off the screen. Excluding them means echoing
 * the question back earns nothing, and the words that *do* count are the ones
 * only someone who knew the answer would write.
 */
function informativeTokens(point: string, promptTokens: readonly string[]): string[] {
  const tokens = contentTokens(point);
  const own = tokens.filter((token) => !tokenPresent(token, promptTokens));
  // If the key says nothing the question does not, fall back to all of it
  // rather than scoring the point as unmatchable.
  return own.length > 0 ? own : tokens;
}

function ratioOf(tokens: readonly string[], answerTokens: readonly string[]): { matched: number; total: number } {
  let matched = 0;
  for (const token of tokens) {
    if (tokenPresent(token, answerTokens)) matched++;
  }
  return { matched, total: tokens.length };
}

function scorePoint(point: string, answerTokens: readonly string[], promptTokens: readonly string[]): KeyPointMatch {
  const tokens = informativeTokens(point, promptTokens);
  const total = tokens.length;
  if (total === 0) return { text: point, total: 0, matched: 0, score: 0 };

  const whole = ratioOf(tokens, answerTokens);
  let best = { matched: whole.matched, total, ratio: whole.matched / total };

  // Any single alternative, named in full, makes the point.
  for (const alternative of alternativesOf(point)) {
    const altTokens = informativeTokens(alternative, promptTokens);
    if (altTokens.length === 0) continue;
    const { matched } = ratioOf(altTokens, answerTokens);
    const ratio = matched / altTokens.length;
    if (ratio > best.ratio) best = { matched, total: altTokens.length, ratio };
  }

  // One incidental word inside a long key point is not evidence the student
  // made that point.
  if (best.total >= 3 && best.matched < MIN_HITS_FOR_LONG_POINT) {
    return { text: point, total, matched: whole.matched, score: 0 };
  }
  return { text: point, total, matched: whole.matched, score: Math.min(1, best.ratio / POINT_FULL_AT) };
}

/** Share of words that are not content words. Prose has them; a keyword list does not. */
function functionWordShare(text: string): number {
  const words = countWords(text);
  if (words === 0) return 0;
  return Math.max(0, 1 - contentTokens(text).length / words);
}

/**
 * Whether the answer reproduces the examiner's own wording. This is the one
 * signal strong enough to award full marks without the AI: the student either
 * wrote the model answer or quoted it, and no amount of word-shuffling fakes it.
 */
function isVerbatim(q: KeyInput, points: readonly string[], answer: string): boolean {
  const given = normalise(cleanKeyText(answer));
  if (!given) return false;
  const contains = (candidate: string) => {
    const text = normalise(candidate);
    return text.length > 0 && (given === text || given.includes(text));
  };
  // The whole key, as written or with its mark annotations stripped.
  if ((q.acceptedAnswers ?? []).some((a) => contains(a) || contains(cleanKeyText(a)))) return true;
  // A multi-point key reproduced point by point.
  return points.length > 1 && points.every((point) => contains(point));
}

/**
 * How much of the examiner's key this answer covers.
 *
 * `verbatim` answers have earned the question's full marks outright. Everything
 * else gets a proportional `coverage` score, which `keyAward` turns into a
 * modest floor rather than a final mark — word overlap shows an answer is about
 * the right material, not that what it says is true. Written answers only;
 * objective formats are graded by option index.
 */
export function matchAnswerKey(q: KeyInput, answer: string): KeyMatch {
  const raw = (answer ?? '').trim();
  const points = keyPointsOf(q);
  if (!raw || points.length === 0) return EMPTY_MATCH;

  const reference = points.join(' ');
  const referenceWords = countWords(reference);
  const answerWords = countWords(raw);
  const asked = requestedCount(q.prompt) ?? requestedCount((q.acceptedAnswers ?? []).join(' '));
  const required = asked !== null ? Math.min(points.length, Math.max(1, asked)) : points.length;
  const base = { required, referenceWords, answerWords };

  if (isVerbatim(q, points, raw)) {
    return {
      ...base,
      kind: 'exact',
      coverage: 1,
      verbatim: true,
      prose: true,
      points: points.map((text) => {
        const total = contentTokens(text).length;
        return { text, total, matched: total, score: 1 };
      })
    };
  }

  const answerTokens = contentTokens(raw);
  const promptTokens = contentTokens(q.prompt ?? '');
  const scored = points.map((point) => scorePoint(point, answerTokens, promptTokens));
  // Best points first, so "any six of eight" credits the six the student knew.
  const earned = scored
    .map((p) => p.score)
    .sort((a, b) => b - a)
    .slice(0, required)
    .reduce((a, b) => a + b, 0);
  let coverage = required > 0 ? Math.min(1, earned / required) : 0;

  // An answer written as prose is evidence of understanding; the same words as
  // a bare list are not. Judged against the key's own style, so a key that is
  // itself a list does not demand prose of the student.
  const referenceProse = functionWordShare(reference);
  const answerProse = functionWordShare(raw);
  const prose = referenceProse < 0.2 || answerProse >= referenceProse * PROSE_RATIO;

  // Covering every point of a long model answer in a handful of words is
  // keyword matching, not an answer. A key that is only a term or two is exempt
  // — naming it is the whole answer the examiner asked for.
  if (referenceWords > BRIEF_KEY_WORDS) {
    const floor = Math.max(3, Math.floor(referenceWords * FULL_CREDIT_LENGTH_RATIO));
    if (answerWords < floor) coverage = Math.min(coverage, answerWords / floor);
    if (!prose) coverage = Math.min(coverage, POINT_FULL_AT);
  }

  if (coverage <= 0) return { ...base, ...EMPTY_MATCH, points: scored, verbatim: false, prose };
  return { ...base, kind: 'coverage', coverage, points: scored, verbatim: false, prose };
}

/**
 * Marks the key match is worth — a floor, not a verdict.
 *
 * An answer that reproduces the examiner's wording takes the full marks. Any
 * other match is capped well below full: it guarantees the answer is not marked
 * wrong, and leaves the AI evaluator, which reads the meaning rather than
 * counting words, to award the rest.
 */
export function keyAward(q: KeyInput, match: KeyMatch): number {
  const worth = Number.isFinite(q.points) && q.points > 0 ? q.points : 0;
  if (worth <= 0 || match.coverage <= 0) return 0;
  if (match.verbatim) return worth;
  // Marks move in quarter steps on small questions and half steps on the rest,
  // matching what every other scorer in the app produces.
  const step = worth <= 1 ? 0.25 : 0.5;
  const share = Math.min(match.coverage, COVERAGE_FLOOR_SHARE);
  const scaled = Math.floor((worth * share) / step) * step;
  const capped = Math.min(worth - step, scaled);
  return Math.max(0, Math.round(Math.max(step, capped) * 100) / 100);
}

/** Stronger local evidence when a model cannot evaluate a written answer.
 * Match distinct clauses rather than pooling key words across unrelated facts.
 * Leave uncertain, negated or incomplete explanations at the existing floor.
 */
export function completeLocalAnswer(q: KeyInput, answer: string, match: KeyMatch): boolean {
  if (match.kind !== 'coverage' || match.coverage < 1 || !match.prose || !match.required) return false;
  if (/\b(?:never|no|not|without|false|incorrect|ignore|except|instead|cannot|neither|wrong)\b|n['’]t\b|नहीं/i.test(answer + ' ' + match.points.map(p => p.text).join(' '))) return false;
  if (match.answerWords < Math.max(4, match.referenceWords * 0.7) || match.answerWords > match.referenceWords * 2.5) return false;
  const clauses = answer.split(/[;!?\n]|\.(?:\s+|$)|(?:,\s+|\s+and\s+)(?=(?!it\b)[\w-]+\s+(?:[\w-]+\s+)?(?:is|are|means)\b)/i)
    .map(s => contentTokens(s)).filter(words => words.length);
  const used = new Set<number>();
  for (const point of match.points) {
    const [label, ...body] = point.text.split(':');
    const value = body.join(':');
    const alternatives = value && /\bor\b/i.test(value) ? value.split(/\s+or\s+|,\s*/i).map(v => label + ' ' + v) : [point.text];
    const found = clauses.findIndex((words, i) => !used.has(i) && alternatives.some(text => {
      const tokens = contentTokens(text);
      if (tokens.length < 2 || words[0] !== tokens[0] && (value || tokens.length < 5)) return false;
      if (!tokens.every(t => words.includes(t))) return false;
      // Preserve relation order. Labelled statements may switch active/passive voice.
      if (value && tokens.length >= 6) return words.indexOf(tokens[1]) < words.indexOf(tokens[2]);
      let pos = -1;
      for (const token of tokens) {
        pos = words.indexOf(token, pos + 1);
        if (pos < 0) return false;
      }
      return true;
    }));
    if (found >= 0) used.add(found);
  }
  return used.size >= match.required;
}
