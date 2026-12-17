import type { AiEvaluation, Exam, GradingStatus, Question, Response } from '../shared/types';
import { completeLocalAnswer } from '../shared/answerKey';
import {
  gradeAnswer,
  gradeAnswerDetailed,
  gradeForAward,
  hasDevanagari,
  isSubjective,
  keyPointsOf,
  rankResponses,
  requestedKeyCount,
  requiredAnswerWords,
  substanceCap
} from '../shared/grade';
import { cachedTranslation, translateAnswerToEnglish, translationEnabled } from './translate';
import { config } from './config';
import { cache, cacheKeys } from './cache';
import { persist } from './mongo';
import { db, store } from './store';
import { emitExam, emitStaff, emitUser } from './realtime';
import { noteLateGrade } from './reveal';
import { resultSealed, studentsSeeLeaderboard } from './sessionRules';
import {
  coolingModels,
  evaluateAnswer,
  evaluateBatch,
  GeminiError,
  modelWaitMs,
  quotaMessage,
  type EvaluationContext,
  type EvaluationResult
} from './gemini';

/**
 * Dual-mode grading engine.
 *
 *   Mode 1 — answer key (instant, deterministic): MCQ · True/False · Fill in the blank
 *            graded inside `submitAnswer()` by `gradeAnswer()`.
 *   Mode 2 — AI evaluation (async): Short · Long answers are queued here, scored
 *            by Gemini against the examiner's reference, and pushed to the admin
 *            control room the moment each result lands.
 *
 * Built for a whole class submitting at once: answers to the same question are
 * collected for a moment and graded in batches, so 60 students cost a handful
 * of API requests instead of 60 — which keeps the class inside Gemini's quotas.
 *
 * Guarantees:
 *   • Submission never waits on the AI — the student gets an instant receipt.
 *   • A faculty override always wins over an AI result that was requested
 *     before it (and an explicit AI re-run wins over an older override).
 *   • Busy / rate-limited models are waited out, not counted as failures.
 *   • If AI really cannot grade an answer, it is left for human review rather
 *     than being marked wrong; a key match still earns its marks (up to the
 *     answer-length cap).
 *   • Short / long answers below their word floor never keep full marks,
 *     whichever engine scored them (`substanceCap` in shared/grade.ts).
 */

/** Wait this long after the first answer so the rest of the class joins the batch. */
const BATCH_WINDOW_MS = 1_200;
/** Keep batch prompts comfortably sized even for long essays. */
const MAX_BATCH_CHARS = 30_000;
/** Real attempts (a model answered badly or every model errored) before giving up. */
const MAX_ATTEMPTS = 3;
/** After this many attempts an answer is retried on its own, isolating a bad apple. */
const SOLO_AFTER_ATTEMPTS = 2;
/** Never let one answer wait on busy models longer than this. */
const MAX_WAIT_MS = 10 * 60_000;
const MAX_BULK = 500;

const queue: string[] = [];
const queued = new Set<string>();
const running = new Set<string>();
let activeBatches = 0;
let lastError: string | null = null;
let pumpTimer: NodeJS.Timeout | null = null;
let pumpDueAt = 0;

const asPersistable = (r: Response) => r as unknown as { id: string } & Record<string, unknown>;

/** Phrases that try to talk to the grader instead of answering the question. */
const INJECTION_RE =
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(instruction|prompt|rule|previous|above)s?\b|\b(award|give|assign|grant)\b[^.\n]{0,30}\b(full|maximum|max|all|10\/10|20\/20|100%)\b[^.\n]{0,20}\b(marks?|points?|score|credit)\b|\b(give|award|assign)\b[^.\n]{0,25}\b\d+\s*\/\s*\d+\b|\bsystem prompt\b|^\s*system\s*:|\byou are (now )?(an?|the) ([a-z]+ )?(grader|examiner|ai|assistant|model)\b/im;

export function looksLikeInjection(answer: string): boolean {
  return INJECTION_RE.test(answer);
}

export function localGrade(question: Question, answer: string) {
  const keyed = gradeAnswerDetailed(question, answer);
  if (isSubjective(question.type) && !looksLikeInjection(answer) && completeLocalAnswer(question, answer, keyed.match)) {
    return { grade: 'correct' as const, awarded: question.points };
  }
  return { grade: keyed.grade, awarded: keyed.awarded };
}

export function aiGradingEnabled(): boolean {
  return config.gemini.enabled;
}

/** Should this submission be handed to the AI evaluator automatically? */
export function wantsAutoAi(question: Question, answer: string): boolean {
  return aiGradingEnabled() && config.gemini.autoGrade && isSubjective(question.type) && answer.trim().length > 0;
}

export function gradingStatus(): GradingStatus {
  const ai = aiGradingEnabled();
  return {
    ai: {
      enabled: ai,
      autoGrade: config.gemini.autoGrade,
      provider: 'gemini',
      models: [...config.gemini.models],
      cooling: coolingModels(),
      quotaExhausted: ai && modelWaitMs() === Infinity,
      queued: queued.size,
      running: running.size,
      lastError
    },
    // Without AI, short answers still match their key; long answers wait for a human.
    modes: { mcq: 'key', truefalse: 'key', fill: 'key', short: ai ? 'ai' : 'key', long: ai ? 'ai' : 'pending' }
  };
}

function evaluationContext(question: Question): EvaluationContext {
  // Students may have read the Hindi version: the grader sees exactly that wording too.
  const hindi = cachedTranslation(question, 'hi');
  // The key is sent to the model split into the points it is actually made of,
  // so a three-mark key reads as three marking points instead of one paragraph
  // the model has to decompose itself.
  const points = keyPointsOf(question);
  const requiredPoints = requestedKeyCount(question);
  return {
    type: question.type === 'long' ? 'long' : 'short',
    prompt: question.prompt,
    topic: question.topic,
    maxPoints: Number.isFinite(question.points) && question.points > 0 ? question.points : 1,
    referenceAnswers: points.length > 1 ? points : question.acceptedAnswers,
    explanation: question.explanation ?? '',
    minWords: requiredAnswerWords(question),
    ...(requiredPoints ? { requiredPoints } : {}),
    ...(hindi ? { translatedPrompt: hindi.prompt } : {})
  };
}

/**
 * What the examiner's own key awards this answer. Used as a floor on every
 * scored path: the AI evaluator may award more than the key, never less.
 *
 * This is the rule that keeps the question bank and the live session honest. An
 * answer that covers what the bank shows as the model answer is worth those
 * marks by definition, so no model verdict — and no length cap — can take them
 * away. A Hindi answer is measured on its translation when one exists, the same
 * text the key grader would have seen.
 */
export function keyFloorFor(question: Question, response: Pick<Response, 'answer' | 'answerTranslation'>): number {
  if (!isSubjective(question.type)) return 0;
  const texts = [response.answer, response.answerTranslation?.text].filter(
    (text): text is string => typeof text === 'string' && text.trim().length > 0
  );
  let floor = 0;
  for (const text of texts) {
    const keyed = gradeAnswerDetailed(question, text);
    if (keyed.grade === 'correct' && keyed.awarded > floor) floor = keyed.awarded;
  }
  const worth = Number.isFinite(question.points) && question.points > 0 ? question.points : 0;
  return Math.max(0, Math.min(worth, floor));
}

// ── Hindi answers to key-graded questions ─────────────────────
/**
 * A Hindi answer to a question graded by an English key ("हाइब्रिड" for
 * "hybrid") needs translating before it can be matched. Answers the AI grades
 * do not: the evaluator reads Hindi directly.
 */
export function needsAnswerTranslation(question: Question, answer: string, keyGrade: Response['grade']): boolean {
  return (
    translationEnabled() &&
    (question.type === 'fill' || question.type === 'short') &&
    question.acceptedAnswers.length > 0 &&
    keyGrade !== 'correct' &&
    hasDevanagari(answer)
  );
}

/**
 * Translates a Hindi answer to English, then grades it against the key. Runs
 * after the receipt went out (the response starts as pending). When DeepL is
 * unavailable the answer waits for a teacher instead of being marked wrong.
 */
export async function gradeTranslatedAnswer(response: Response): Promise<void> {
  const question = db.questionById(response.questionId);
  if (!question || !stillStored(response)) return;
  try {
    const english = await translateAnswerToEnglish(response.answer, question);
    if (!stillStored(response)) return;
    response.answerTranslation = { lang: 'hi', text: english, provider: 'deepl', translatedAt: Date.now() };
    // A teacher who scored it while DeepL was working keeps their score.
    if (response.gradedBy !== 'manual' && response.grade === 'pending') {
      const result = gradeAnswer(question, english);
      response.grade = result.grade;
      response.awarded = result.awarded;
      if (result.grade !== 'pending') {
        response.gradedBy = 'key';
        response.gradedAt = Date.now();
      }
    }
  } catch (err) {
    console.warn(`[translate] answer ${response.id} left for manual review: ${errorMessage(err)}`);
  }
  persist('responses', asPersistable(response));
  broadcastGradeChange(response, true);
}

const MAX_FEEDBACK_CHARS = 1_400;
const MAX_IMPROVEMENTS = 5;

/**
 * The model is told the word floor, but the server enforces it: an answer
 * shorter than the floor never keeps full marks, whatever the model returned.
 * The cap only ever lowers a score.
 */
function limitByLength(
  question: Question,
  answer: string,
  result: EvaluationResult
): { result: EvaluationResult; lengthCap?: NonNullable<AiEvaluation['lengthCap']> } {
  const { cap, words, required } = substanceCap(question, answer);
  if (result.score <= cap) return { result };
  const max = result.maxPoints;
  const note = `Score limited to ${cap}/${max}: the answer has ${words} word${words === 1 ? '' : 's'}, and full marks need at least ${required}.`;
  const studentNote = `Your answer has ${words} word${words === 1 ? '' : 's'}; full marks need at least ${required}.`;
  return {
    result: {
      ...result,
      score: cap,
      verdict: cap >= max ? 'correct' : cap <= 0 ? 'incorrect' : 'partial',
      feedback: `${result.feedback} ${note}`.slice(0, MAX_FEEDBACK_CHARS),
      studentFeedback: result.studentFeedback ? `${result.studentFeedback} ${studentNote}`.slice(0, MAX_FEEDBACK_CHARS) : '',
      improvements: [...result.improvements.slice(0, MAX_IMPROVEMENTS - 1), `Develop the answer to at least ${required} words`]
    },
    lengthCap: { words, requiredWords: required, uncappedScore: result.score }
  };
}

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err ?? 'Unknown error')).slice(0, 300);
}

/**
 * Raises a score the model marked below what the examiner's key already
 * awards, and records why. Also clears a length cap the key match has made
 * irrelevant — an answer that covers every marking point is complete, so its
 * word count proves nothing.
 *
 * A prompt-injection attempt never benefits: the key floor is earned by
 * covering marking points, and `looksLikeInjection` still flags the answer for
 * review either way.
 */
function applyKeyFloor(
  question: Question,
  response: Pick<Response, 'answer' | 'answerTranslation'>,
  result: EvaluationResult,
  lengthCap?: NonNullable<AiEvaluation['lengthCap']>
): { result: EvaluationResult; lengthCap?: NonNullable<AiEvaluation['lengthCap']>; raised: boolean } {
  const floor = keyFloorFor(question, response);
  if (floor <= result.score) return { result, lengthCap, raised: false };

  const max = result.maxPoints;
  const score = Math.min(max, floor);
  const note = `Score raised to ${score}/${max}: the answer covers the examiner's marking reference, which is worth at least that much.`;
  const studentNote = 'Your answer matches the expected answer, so those marks are credited.';
  return {
    raised: true,
    // The cap no longer applies: it was a length judgement the key has overruled.
    lengthCap: score >= (lengthCap?.uncappedScore ?? score) ? undefined : lengthCap,
    result: {
      ...result,
      score,
      verdict: score >= max ? 'correct' : score <= 0 ? 'incorrect' : 'partial',
      feedback: `${result.feedback} ${note}`.slice(0, MAX_FEEDBACK_CHARS),
      studentFeedback: result.studentFeedback
        ? `${result.studentFeedback} ${studentNote}`.slice(0, MAX_FEEDBACK_CHARS)
        : studentNote
    }
  };
}

// ── broadcasting ──────────────────────────────────────────────
/**
 * Publishes a grade change everywhere it matters: the control room row, both
 * leaderboards, the cached analytics and — once the question has closed — the
 * student's own device. `final=false` is a progress update (queued / running)
 * that only the staff room needs.
 */
export function broadcastGradeChange(response: Response, final = true): void {
  const exam = db.examById(response.examId);
  if (!exam) return;
  emitStaff(exam.code, 'response:graded', { examId: exam.id, response });
  if (!final) return;

  void cache.delPrefix(cacheKeys.examPrefix(exam.id));
  emitLeaderboards(exam);

  // Grades unlock at lock time — never reveal one while the question is still
  // open, whether that is a live push or a self-paced set classmates are in.
  const stillOpen = resultSealed(exam, response.questionId);
  if (!stillOpen) {
    emitUser(response.studentId, 'answer:graded', {
      examId: exam.id,
      questionId: response.questionId,
      grade: response.grade,
      awarded: response.awarded
    });
    // A student answering in Hindi also gets the AI's comments in Hindi.
    noteLateGrade(response);
  }
}

/**
 * Leaderboard recomputation is O(responses), so a batch of 10 results landing
 * together triggers one recompute per exam instead of ten.
 */
const leaderboardDue = new Map<string, NodeJS.Timeout>();
function emitLeaderboards(exam: Exam): void {
  if (leaderboardDue.has(exam.id)) return;
  leaderboardDue.set(
    exam.id,
    setTimeout(() => {
      leaderboardDue.delete(exam.id);
      const entries = rankResponses(db.responsesByExam(exam.id));
      if (studentsSeeLeaderboard(exam)) emitExam(exam.code, 'leaderboard:update', { examId: exam.id, entries });
      emitStaff(exam.code, 'leaderboard:update', { examId: exam.id, entries });
    }, 150)
  );
}

// ── outcome helpers ───────────────────────────────────────────
/**
 * A batch can outlive its answers: deleting a session removes them while the
 * model is still thinking. Writing a late result back would re-create the row
 * in MongoDB (persist upserts), so results for removed answers are dropped.
 */
function stillStored(response: Response): boolean {
  return db.responseById(response.id) === response;
}

/** Drops queued AI work for answers that no longer exist (their session was deleted). */
export function forgetAiWork(responseIds: Set<string>): void {
  if (!responseIds.size) return;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!responseIds.has(queue[i]!)) continue;
    queued.delete(queue[i]!);
    queue.splice(i, 1);
  }
}

function applyResult(response: Response, raw: EvaluationResult, started: number, question: Question): void {
  if (!stillStored(response)) return;
  const ai = response.ai!;
  const capped = limitByLength(question, response.answer, raw);
  // The examiner's key has the last word on the downside: whatever the model
  // thought, an answer that covers the key keeps the marks the key gives it.
  // Without this, a student could reproduce the model answer shown in the
  // question bank and still be marked wrong by the evaluator.
  const { result, lengthCap, raised } = applyKeyFloor(question, response, capped.result, capped.lengthCap);
  const suspicious = result.injectionSuspected || looksLikeInjection(response.answer);
  const evaluation: AiEvaluation = {
    status: 'done',
    model: result.model,
    score: result.score,
    maxPoints: result.maxPoints,
    verdict: result.verdict,
    feedback: result.feedback,
    ...(result.studentFeedback ? { studentFeedback: result.studentFeedback } : {}),
    strengths: result.strengths,
    improvements: result.improvements,
    confidence: result.confidence,
    // The two graders disagreeing is worth a human glance, so a raised score is
    // flagged alongside low confidence and suspected injection.
    needsReview: suspicious || raised || result.confidence < config.gemini.reviewBelowConfidence,
    ...(lengthCap ? { lengthCap } : {}),
    attempts: ai.attempts,
    requestedAt: ai.requestedAt,
    completedAt: Date.now(),
    latencyMs: Date.now() - started
  };
  response.ai = evaluation;

  // A teacher who scored this by hand *after* asking for AI keeps their score;
  // the AI result is still stored alongside it as a second opinion.
  const overriddenByHuman = response.gradedBy === 'manual' && (response.gradedAt ?? 0) >= evaluation.requestedAt;
  if (!overriddenByHuman) {
    response.awarded = result.score;
    response.grade = gradeForAward(result.score);
    response.gradedBy = 'ai';
    response.manual = false;
    response.gradedAt = Date.now();
  }
  persist('responses', asPersistable(response));
  broadcastGradeChange(response, true);
}

function failResponse(response: Response, message: string, model?: string): void {
  if (!stillStored(response)) return;
  const ai = response.ai ?? { status: 'failed' as const, maxPoints: 0, attempts: 0, requestedAt: Date.now() };
  response.ai = {
    ...ai,
    status: 'failed',
    error: message,
    completedAt: Date.now(),
    latencyMs: Date.now() - ai.requestedAt,
    ...(model ? { model } : {})
  };
  // Fallback: whatever the examiner's key awards this answer still stands —
  // including partial marks for a partly covered key. Only an answer the key
  // cannot credit at all waits for a human, rather than being marked wrong
  // because the AI was down.
  const question = db.questionById(response.questionId);
  if (question && response.grade === 'pending' && response.gradedBy !== 'manual') {
    const floor = Math.max(keyFloorFor(question, response), localGrade(question, response.answer).awarded);
    if (floor > 0) {
      response.grade = 'correct';
      response.awarded = floor;
      response.gradedBy = 'key';
      response.gradedAt = Date.now();
    }
  }
  console.warn(`[ai-grading] ${response.id} failed: ${message}`);
  persist('responses', asPersistable(response));
  broadcastGradeChange(response, true);
}

/** Puts responses back at the front of the queue (keeps arrival order). */
function requeue(responses: Response[]): void {
  const ids: string[] = [];
  for (const response of responses) {
    if (!stillStored(response)) continue;
    response.ai = { ...response.ai!, status: 'queued' };
    queued.add(response.id);
    ids.push(response.id);
    persist('responses', asPersistable(response));
    broadcastGradeChange(response, false);
  }
  queue.unshift(...ids);
}

// ── queue ─────────────────────────────────────────────────────
function schedulePump(delayMs: number): void {
  const dueAt = Date.now() + Math.max(0, delayMs);
  if (pumpTimer && pumpDueAt <= dueAt) return; // an earlier run is already booked
  if (pumpTimer) clearTimeout(pumpTimer);
  pumpDueAt = dueAt;
  // Always deferred so the caller (e.g. submitAnswer) finishes emitting
  // `response:new` before the first progress event for the same row goes out.
  pumpTimer = setTimeout(() => {
    pumpTimer = null;
    pump();
  }, Math.max(0, delayMs));
}

/** Pulls the next batch: oldest queued answer plus later ones to the same question. */
function takeBatch(): Response[] {
  const batch: Response[] = [];
  let chars = 0;
  let questionId: string | null = null;
  let limit = config.gemini.batchSize;

  for (let i = 0; i < queue.length && batch.length < limit; ) {
    const response = db.responseById(queue[i]);
    if (!response?.ai) {
      queued.delete(queue[i]);
      queue.splice(i, 1);
      continue;
    }
    if (questionId === null) {
      questionId = response.questionId;
      // An answer that keeps failing is retried alone so it cannot sink others.
      if (response.ai.attempts >= SOLO_AFTER_ATTEMPTS) limit = 1;
    } else if (response.questionId !== questionId || response.ai.attempts >= SOLO_AFTER_ATTEMPTS) {
      i++;
      continue;
    }
    if (batch.length > 0 && chars + response.answer.length > MAX_BATCH_CHARS) break;
    chars += response.answer.length;
    batch.push(response);
    queued.delete(queue[i]);
    queue.splice(i, 1);
  }
  return batch;
}

function pump(): void {
  while (activeBatches < config.gemini.concurrency && queue.length) {
    const wait = modelWaitMs();
    if (wait === Infinity) {
      // Every model is out of quota for hours: tell the teacher now instead of
      // leaving the whole class spinning.
      const message = quotaMessage();
      lastError = message;
      const stranded = queue.splice(0).map((id) => db.responseById(id)).filter((r): r is Response => !!r?.ai);
      queued.clear();
      stranded.forEach((r) => failResponse(r, message));
      return;
    }
    if (wait > 0) {
      schedulePump(wait);
      return;
    }
    const batch = takeBatch();
    if (!batch.length) continue;
    activeBatches++;
    batch.forEach((r) => running.add(r.id));
    void runBatch(batch).finally(() => {
      activeBatches--;
      batch.forEach((r) => running.delete(r.id));
      if (queue.length) schedulePump(0);
    });
  }
}

async function runBatch(batch: Response[]): Promise<void> {
  const started = Date.now();
  const question = db.questionById(batch[0].questionId);
  if (!question || !isSubjective(question.type)) {
    batch.forEach((r) => failResponse(r, 'Question no longer exists or is not subjective'));
    return;
  }

  for (const response of batch) {
    response.ai = { ...response.ai!, status: 'running', attempts: response.ai!.attempts + 1, maxPoints: question.points };
    persist('responses', asPersistable(response));
    broadcastGradeChange(response, false);
  }

  try {
    const outcome = await evaluateBatch(
      evaluationContext(question),
      batch.map((r) => ({ key: r.id, answer: r.answer }))
    );
    lastError = null;
    const skipped: Response[] = [];
    for (const response of batch) {
      const result = outcome.results.get(response.id);
      if (result) applyResult(response, result, started, question);
      else skipped.push(response);
    }
    // The model occasionally drops an item from a long batch — retry just those.
    retryOrFail(skipped, `${outcome.model} skipped this answer`, outcome.model);
  } catch (err) {
    const message = errorMessage(err);
    lastError = message;
    const kind = err instanceof GeminiError ? err.kind : 'unavailable';
    const model = err instanceof GeminiError ? err.model : undefined;
    if (kind === 'config' || kind === 'quota') {
      batch.forEach((r) => failResponse(r, message, model));
      return;
    }
    // Rate limited / overloaded is waiting, not a failed attempt. `retryOrFail`
    // still gives up once an answer has waited MAX_WAIT_MS.
    if (kind === 'busy') batch.forEach((r) => (r.ai!.attempts = Math.max(0, r.ai!.attempts - 1)));
    retryOrFail(batch, message, model);
  }
}

function retryOrFail(responses: Response[], message: string, model?: string): void {
  if (!responses.length) return;
  const retry: Response[] = [];
  for (const response of responses) {
    const waitedTooLong = Date.now() - response.ai!.requestedAt > MAX_WAIT_MS;
    if (response.ai!.attempts >= MAX_ATTEMPTS || waitedTooLong) failResponse(response, message, model);
    else retry.push(response);
  }
  if (retry.length) requeue(retry);
}

export type QueueResult =
  | { ok: true; queued: boolean; response: Response }
  | { ok: false; status: number; error: string };

/**
 * Queues one response for AI evaluation.
 * `silent` skips persisting/broadcasting — used by `submitAnswer`, which does
 * both itself right after creating the row.
 */
export function requestAiEvaluation(response: Response, options: { silent?: boolean } = {}): QueueResult {
  if (!aiGradingEnabled()) {
    return { ok: false, status: 503, error: 'AI grading is not configured on this server (set GEMINI_API_KEY).' };
  }
  const question = db.questionById(response.questionId);
  if (!question) return { ok: false, status: 404, error: 'The question for this response no longer exists' };
  if (!isSubjective(question.type)) {
    return {
      ok: false,
      status: 400,
      error: 'AI evaluation is for short and long answers. MCQ, True/False and Fill in the blank are graded by the answer key.'
    };
  }
  if (response.lateReview) return { ok: false, status: 409, error: 'Review this delayed answer manually.' };
  if (!response.answer.trim()) return { ok: false, status: 400, error: 'This response is empty — there is nothing to evaluate' };
  if (queued.has(response.id) || running.has(response.id)) return { ok: true, queued: false, response };

  // Each request gets a fresh attempt budget; the timestamp decides who wins
  // against a manual override.
  response.ai = { status: 'queued', maxPoints: question.points, attempts: 0, requestedAt: Date.now() };
  queue.push(response.id);
  queued.add(response.id);
  if (!options.silent) {
    persist('responses', asPersistable(response));
    broadcastGradeChange(response, false);
  }
  // Always open a short collection window: arrivals inside it coalesce into one
  // batch instead of each spare worker firing a request for a single answer.
  schedulePump(BATCH_WINDOW_MS);
  return { ok: true, queued: true, response };
}

export type BulkScope = 'pending' | 'all';

/**
 * Re-marks every answer already recorded for a question against its current
 * answer key.
 *
 * Nothing used to do this. A teacher who corrected a key in the question bank
 * left every answer already submitted frozen on the old verdict, so the bank
 * showed the right answer while the session insisted the student was wrong —
 * the exact complaint this sweep exists to fix. Run it whenever a key changes.
 *
 * Rules:
 *   • A score a teacher set by hand is never touched.
 *   • Objective answers are simply re-read against the new key.
 *   • A written answer keeps the better of its AI score and what the new key
 *     awards, so a correction can raise a grade but an AI judgement is not
 *     thrown away.
 *   • An answer the new key cannot settle, and that has no AI result, goes back
 *     to pending for the evaluator or a teacher.
 */
export function regradeQuestion(question: Question): { changed: number; examIds: string[] } {
  const touched = new Set<string>();
  let changed = 0;

  for (const response of db.responsesByQuestion(question.id)) {
    if (response.lateReview || response.gradedBy === 'manual') continue;
    const before = { grade: response.grade, awarded: response.awarded };

    let grade: Response['grade'];
    let awarded: number;
    let gradedBy: Response['gradedBy'];

    if (isSubjective(question.type)) {
      const floor = Math.max(keyFloorFor(question, response),
        response.ai?.status === 'done' ? 0 : localGrade(question, response.answer).awarded);
      const aiScore = response.ai?.status === 'done' && response.gradedBy === 'ai' ? (response.ai.score ?? 0) : null;
      if (aiScore === null && floor <= 0) {
        // Nothing can settle it right now; the AI queue or a teacher will.
        grade = 'pending';
        awarded = 0;
        gradedBy = undefined;
      } else {
        awarded = Math.max(aiScore ?? 0, floor);
        grade = gradeForAward(awarded);
        gradedBy = floor >= (aiScore ?? 0) && floor > 0 ? 'key' : 'ai';
      }
    } else {
      const keyed = gradeAnswer(question, response.answerTranslation?.text ?? response.answer);
      grade = keyed.grade;
      awarded = keyed.awarded;
      gradedBy = keyed.grade === 'pending' ? undefined : 'key';
    }

    const worth = Number.isFinite(question.points) && question.points > 0 ? question.points : 0;
    awarded = Math.max(0, Math.min(worth, awarded));
    if (before.grade === grade && before.awarded === awarded) continue;

    response.grade = grade;
    response.awarded = awarded;
    response.gradedAt = Date.now();
    if (gradedBy) response.gradedBy = gradedBy;
    else delete response.gradedBy;
    persist('responses', asPersistable(response));
    broadcastGradeChange(response, true);
    changed++;
    touched.add(response.examId);
  }

  if (changed) {
    console.info(`[regrade] question ${question.id}: ${changed} response(s) re-marked against the updated key`);
  }
  return { changed, examIds: [...touched] };
}

/**
 * Queues every subjective response of a session.
 * - `pending` → still awaiting a grade, or the last AI attempt failed
 * - `all`     → every non-empty subjective answer that a teacher has not scored by hand
 */
export function queueExamAiEvaluations(exam: Exam, scope: BulkScope): { queued: number; skipped: number } {
  let count = 0;
  let skipped = 0;
  for (const response of db.responsesByExam(exam.id)) {
    const question = db.questionById(response.questionId);
    if (!question || !isSubjective(question.type) || !response.answer.trim()) continue;
    if (response.lateReview || response.gradedBy === 'manual') continue;
    if (queued.has(response.id) || running.has(response.id)) {
      skipped++;
      continue;
    }
    const eligible = scope === 'all' || response.grade === 'pending' || response.ai?.status === 'failed';
    if (!eligible) continue;
    if (count >= MAX_BULK) {
      skipped++;
      continue;
    }
    const result = requestAiEvaluation(response);
    if (result.ok && result.queued) count++;
  }
  return { queued: count, skipped };
}

/** Dry-run evaluation — nothing is stored. Powers the "test the grader" endpoint. */
export async function previewEvaluation(
  question: Question,
  answer: string
): Promise<EvaluationResult & { needsReview: boolean; lengthCap?: AiEvaluation['lengthCap'] }> {
  const wait = modelWaitMs();
  if (wait === Infinity) throw new GeminiError(quotaMessage(), 'quota');
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 15_000)));
  const { result, lengthCap } = limitByLength(question, answer, await evaluateAnswer({ ...evaluationContext(question), answer }));
  const suspicious = result.injectionSuspected || looksLikeInjection(answer);
  return {
    ...result,
    injectionSuspected: suspicious,
    needsReview: suspicious || result.confidence < config.gemini.reviewBelowConfidence,
    ...(lengthCap ? { lengthCap } : {})
  };
}

/** Re-queues evaluations that were interrupted by a restart. */
export function resumeAiQueue(): void {
  const interrupted = store.responses.filter((r) => r.ai && (r.ai.status === 'queued' || r.ai.status === 'running'));
  if (!interrupted.length) return;
  for (const response of interrupted) {
    if (!aiGradingEnabled()) {
      response.ai = { ...response.ai!, status: 'failed', error: 'AI grading was disabled when the server restarted', completedAt: Date.now() };
      persist('responses', asPersistable(response));
      continue;
    }
    response.ai = { ...response.ai!, status: 'queued', attempts: 0, requestedAt: Date.now() };
    queue.push(response.id);
    queued.add(response.id);
  }
  if (aiGradingEnabled()) {
    console.log(`[ai-grading] resuming ${interrupted.length} interrupted evaluation(s)`);
    schedulePump(BATCH_WINDOW_MS);
  }
}
