// ─────────────────────────────────────────────────────────────
// AI question paper generator — rules shared by the form and the server
// ─────────────────────────────────────────────────────────────
//
// The form shows the exact blueprint the server will ask the AI for, so the
// counts, marks and timers live here and both sides compute them the same way.

import type { Difficulty, QuestionInput } from './types';

/** Formats the generator writes, in paper order. */
export type GenQuestionType = 'mcq' | 'truefalse' | 'fill' | 'short' | 'long';
export const GEN_TYPES: readonly GenQuestionType[] = ['mcq', 'truefalse', 'fill', 'short', 'long'];

export type GenDifficulty = Difficulty | 'mixed';
export const GEN_DIFFICULTIES: readonly GenDifficulty[] = ['easy', 'medium', 'hard', 'mixed'];

export const GEN_LIMITS = {
  /** Most questions of one format in a single paper. */
  perType: 25,
  /** Most questions in one paper. */
  total: 50,
  topicChars: 120,
  courseChars: 80,
  notesChars: 600,
  titleChars: 120
} as const;

/** Marks and timer every generated question starts with (editable after saving). */
export const GEN_DEFAULTS: Record<GenQuestionType, { points: number; timerSeconds: number }> = {
  mcq: { points: 1, timerSeconds: 45 },
  truefalse: { points: 1, timerSeconds: 30 },
  fill: { points: 1, timerSeconds: 45 },
  short: { points: 2, timerSeconds: 150 },
  long: { points: 5, timerSeconds: 480 }
};

export const GEN_TYPE_LABEL: Record<GenQuestionType, string> = {
  mcq: 'Multiple choice (MCQ)',
  truefalse: 'True / False',
  fill: 'Fill in the blanks',
  short: 'Short answer',
  long: 'Long answer'
};

export type GenCounts = Record<GenQuestionType, number>;

export interface PaperGenRequest {
  topic: string;
  course: string;
  difficulty: GenDifficulty;
  /** Checked formats. */
  types: GenQuestionType[];
  /** Requested count per checked format. Ignored when `auto` is on. */
  counts: Partial<GenCounts>;
  /** Let the generator pick a balanced count for each checked format. */
  auto: boolean;
  /** Optional guidance from the teacher (chapter, syllabus, focus). */
  notes?: string;
}

/** A generated question as the preview shows it; `draftId` only identifies it in the browser. */
export type GeneratedQuestion = QuestionInput & { draftId: string };

export interface GeneratedPaperDraft {
  title: string;
  topic: string;
  course: string;
  difficulty: GenDifficulty;
  blueprint: GenCounts;
  questions: GeneratedQuestion[];
  totalMarks: number;
  warnings: string[];
  model: string;
  latencyMs: number;
  generatedAt: number;
}

export type CourseLevel = 'primary' | 'middle' | 'secondary' | 'senior' | 'college';

const ROMAN: Record<string, number> = {
  i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12
};

const COLLEGE_CUE =
  /\b(?:b\.?\s?tech|m\.?\s?tech|b\.?\s?e|m\.?\s?e|b\.?\s?sc|m\.?\s?sc|b\.?\s?a|m\.?\s?a|b\.?\s?com|m\.?\s?com|bca|mca|mba|bba|ph\.?\s?d|mbbs|degree|college|universit\w*|semester|sem|undergrad\w*|postgrad\w*|ug|pg|diploma|engineering|honours|hons)\b/i;
const SENIOR_CUE = /\b(?:jee|neet|cuet|board\s+exam|higher\s+secondary|intermediate|puc|\+2)\b/i;

/**
 * Rough school stage of a "Class / Course" value: "Class 7" → middle,
 * "Grade X" → secondary, "XII" → senior, "B.Tech CSE" → college. Unknown values
 * are treated as secondary school, the most common case.
 */
export function courseLevel(course: string): CourseLevel {
  const text = (course ?? '').trim();
  if (!text) return 'secondary';
  if (COLLEGE_CUE.test(text)) return 'college';
  if (SENIOR_CUE.test(text)) return 'senior';
  const labelled =
    /\b(?:class|grade|std\.?|standard|year|form)\s*[-:#]?\s*(\d{1,2}|[ivx]{1,4})\b/i.exec(text) ??
    /^\s*(\d{1,2})(?:st|nd|rd|th)?\b/i.exec(text) ??
    /^\s*([ivx]{1,4})\s*$/i.exec(text);
  if (labelled) {
    const raw = labelled[1].toLowerCase();
    const n = /^\d+$/.test(raw) ? Number(raw) : ROMAN[raw] ?? NaN;
    if (Number.isFinite(n) && n >= 1) {
      if (n <= 5) return 'primary';
      if (n <= 8) return 'middle';
      if (n <= 10) return 'secondary';
      if (n <= 12) return 'senior';
      return 'college';
    }
  }
  return 'secondary';
}

/** A typical paper for each stage. */
const LEVEL_MIX: Record<CourseLevel, GenCounts> = {
  primary: { mcq: 10, truefalse: 5, fill: 8, short: 5, long: 1 },
  middle: { mcq: 10, truefalse: 5, fill: 6, short: 5, long: 2 },
  secondary: { mcq: 10, truefalse: 5, fill: 5, short: 6, long: 3 },
  senior: { mcq: 10, truefalse: 4, fill: 5, short: 6, long: 4 },
  college: { mcq: 8, truefalse: 4, fill: 4, short: 6, long: 4 }
};

/** When only one format is checked, the paper is that format alone and runs longer. */
const SINGLE_TYPE: GenCounts = { mcq: 20, truefalse: 20, fill: 15, short: 10, long: 5 };

function clampCount(n: number): number {
  return Math.max(1, Math.min(GEN_LIMITS.perType, Math.round(n)));
}

/**
 * "Auto" counts: a balanced paper for the class stage and difficulty, using only
 * the checked formats. Harder papers trade a few MCQs for written answers.
 */
export function autoCounts(types: readonly GenQuestionType[], difficulty: GenDifficulty, course: string): GenCounts {
  const counts: GenCounts = { mcq: 0, truefalse: 0, fill: 0, short: 0, long: 0 };
  const chosen = GEN_TYPES.filter((t) => types.includes(t));
  if (!chosen.length) return counts;
  const level = courseLevel(course);
  if (chosen.length === 1) {
    const only = chosen[0];
    counts[only] = only === 'long' && level === 'primary' ? 3 : SINGLE_TYPE[only];
    return counts;
  }
  const base = { ...LEVEL_MIX[level] };
  if (difficulty === 'easy') {
    base.mcq += 2;
    base.truefalse += 1;
    base.fill += 1;
    base.long -= 1;
  } else if (difficulty === 'hard') {
    base.mcq -= 2;
    base.truefalse -= 1;
    base.short += 1;
    base.long += 1;
  }
  for (const type of chosen) counts[type] = clampCount(base[type]);
  return counts;
}

/** The counts the server will generate for a request (auto or manual). */
export function blueprintFor(req: Pick<PaperGenRequest, 'types' | 'counts' | 'auto' | 'difficulty' | 'course'>): GenCounts {
  if (req.auto) return autoCounts(req.types, req.difficulty, req.course);
  const counts: GenCounts = { mcq: 0, truefalse: 0, fill: 0, short: 0, long: 0 };
  for (const type of GEN_TYPES) {
    if (!req.types.includes(type)) continue;
    const n = Number(req.counts?.[type] ?? 0);
    counts[type] = Number.isFinite(n) ? Math.max(0, Math.min(GEN_LIMITS.perType, Math.floor(n))) : 0;
  }
  return counts;
}

export function blueprintTotals(counts: GenCounts): { questions: number; marks: number; minutes: number } {
  let questions = 0;
  let marks = 0;
  let seconds = 0;
  for (const type of GEN_TYPES) {
    questions += counts[type];
    marks += counts[type] * GEN_DEFAULTS[type].points;
    seconds += counts[type] * GEN_DEFAULTS[type].timerSeconds;
  }
  return { questions, marks, minutes: Math.round(seconds / 60) };
}

function cleanText(value: unknown, max: number): string {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Validates a request body. Returns the cleaned request with its blueprint, or
 * the first problem as a sentence the form can show.
 */
export function parseGenRequest(body: unknown): { request: PaperGenRequest; blueprint: GenCounts } | { error: string } {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const topic = cleanText(raw.topic, GEN_LIMITS.topicChars);
  const course = cleanText(raw.course, GEN_LIMITS.courseChars);
  const notes = cleanText(raw.notes, GEN_LIMITS.notesChars);
  if (topic.length < 2) return { error: 'Enter the topic or subject for the paper.' };
  if (course.length < 1) return { error: 'Enter the class or course the paper is for.' };
  const difficulty = GEN_DIFFICULTIES.includes(raw.difficulty as GenDifficulty) ? (raw.difficulty as GenDifficulty) : null;
  if (!difficulty) return { error: 'Pick a difficulty level.' };
  const types = Array.isArray(raw.types)
    ? GEN_TYPES.filter((t) => (raw.types as unknown[]).includes(t))
    : [];
  if (!types.length) return { error: 'Tick at least one question type.' };
  const auto = raw.auto === true;
  const counts: Partial<GenCounts> = {};
  // With Auto on the typed counts are not used, so they are not checked either.
  if (!auto && raw.counts && typeof raw.counts === 'object') {
    for (const type of GEN_TYPES) {
      const value = (raw.counts as Record<string, unknown>)[type];
      if (value === undefined || value === null || value === '') continue;
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > GEN_LIMITS.perType) {
        return { error: `${GEN_TYPE_LABEL[type]}: enter a whole number from 0 to ${GEN_LIMITS.perType}.` };
      }
      counts[type] = n;
    }
  }
  const request: PaperGenRequest = { topic, course, difficulty, types, counts, auto, ...(notes ? { notes } : {}) };
  const blueprint = blueprintFor(request);
  const total = blueprintTotals(blueprint).questions;
  if (!auto) {
    const empty = types.find((t) => blueprint[t] === 0);
    if (empty) return { error: `${GEN_TYPE_LABEL[empty]} is ticked: set how many to generate, or untick it.` };
  }
  if (total < 1) return { error: 'Ask for at least one question.' };
  if (total > GEN_LIMITS.total) return { error: `A paper can have at most ${GEN_LIMITS.total} questions (you asked for ${total}).` };
  return { request, blueprint };
}

export function defaultPaperTitle(topic: string, course: string): string {
  const t = topic.trim();
  const c = course.trim();
  return (c ? `${t} — ${c}` : t).slice(0, GEN_LIMITS.titleChars);
}
