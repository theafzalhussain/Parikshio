import type { Difficulty, Exam, Question, QuestionType, Response } from '../shared/types';
import type {
  GroupStat,
  InsightsReport,
  LearningPattern,
  Misconception,
  QuestionInsight,
  Recommendation,
  RiskLevel,
  SessionTrendPoint,
  StudentInsight,
  StudentPoint,
  TopicInsight,
  TopicStatus,
  TrendDirection,
  WeeklyPoint
} from '../shared/insights';
import { TYPE_LABEL, resolveOptionIndex } from '../shared/grade';

/**
 * Advanced analytics for one faculty member.
 *
 * A pure function of their sessions, the questions used and the answers given,
 * so it can be tested without a server. The predictions are deliberately
 * simple and explainable — a weighted recent average plus the per-session
 * trend, pulled towards the class average when a student has little history —
 * and every risk flag carries the reasons behind it, so a teacher can check it
 * against what they know about the student.
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MAX_WEEKS = 12;
const STALE_AFTER_DAYS = 21;

export interface InsightsInput {
  /** The faculty member's sessions (all of them; filters are applied here). */
  exams: Exam[];
  questions: Map<string, Question>;
  /** Answers given in those sessions. */
  responses: Response[];
  studentCodes?: Map<string, string>;
  now: number;
  rangeDays: number | null;
  subject: string | null;
}

// ── small numeric helpers ─────────────────────────────────────
const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pctOf = (earned: number, possible: number) => (possible > 0 ? (earned / possible) * 100 : 0);

/** Least-squares slope of `ys` against 0, 1, 2, … (change per step). */
export function slopeOf(ys: number[]): number {
  return weightedLine(ys, ys.map(() => 1)).slope;
}

/**
 * Weighted least-squares line through `ys` at x = 0, 1, 2, …. Used for the
 * class trend with each session weighted by how many students took it, so a
 * session one student sat cannot swing the whole class's line.
 */
export function weightedLine(ys: number[], ws: number[]): { slope: number; intercept: number } {
  const totalW = ws.reduce((a, b) => a + b, 0);
  if (ys.length < 2 || totalW <= 0) return { slope: 0, intercept: ys.length ? mean(ys) : 0 };
  const xMean = ys.reduce((acc, _y, x) => acc + ws[x] * x, 0) / totalW;
  const yMean = ys.reduce((acc, y, x) => acc + ws[x] * y, 0) / totalW;
  let num = 0;
  let den = 0;
  ys.forEach((y, x) => {
    num += ws[x] * (x - xMean) * (y - yMean);
    den += ws[x] * (x - xMean) ** 2;
  });
  const slope = den ? num / den : 0;
  return { slope, intercept: yMean - slope * xMean };
}

/** Exponentially weighted average; recent values count more. */
export function ewma(ys: number[], alpha = 0.5): number {
  if (!ys.length) return 0;
  return ys.slice(1).reduce((acc, y) => alpha * y + (1 - alpha) * acc, ys[0]);
}

/**
 * Like `ewma`, but a value's pull also scales with its weight: a two-question
 * session moves a student's standing less than a full paper does.
 */
export function ewmaWeighted(ys: number[], ws: number[], alpha = 0.5): number {
  if (!ys.length) return 0;
  const typical = median(ws.filter((w) => w > 0)) || 1;
  return ys.slice(1).reduce((acc, y, i) => {
    const a = clamp(alpha * (ws[i + 1] / typical), 0.1, 0.75);
    return a * y + (1 - a) * acc;
  }, ys[0]);
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function weekStartOf(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function topicOf(q: Question): string {
  return (q.topic ?? '').trim() || 'General';
}

function short(text: string, max = 140): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function listNames(names: string[], max = 4): string {
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

function topicStatus(pct: number): TopicStatus {
  return pct < 50 ? 'gap' : pct < 70 ? 'watch' : 'strong';
}

/**
 * Speed is the share of the question timer a student used (0 = instant).
 * Low marks at high speed reads as guessing; low marks at the buzzer as
 * genuinely stuck. Needs a few answers before it says anything.
 */
export function patternFor(speed: number, scorePct: number, answered: number): LearningPattern | null {
  if (answered < 4) return null;
  if (scorePct < 55 && speed < 0.3) return 'rushing';
  if (scorePct < 55 && speed > 0.65) return 'struggling';
  if (scorePct >= 75 && speed < 0.45) return 'fluent';
  return 'steady';
}

/** 0–100 risk from the projection, the trend, attendance and unanswered questions. */
export function riskScore(input: {
  predictedPct: number;
  slope: number;
  attendanceRate: number;
  sessionsExpected: number;
  completionRate: number;
  /** Sessions missed among the last three held in their subjects. */
  missedRecent?: number;
}): { score: number; level: RiskLevel } {
  const performance = clamp((75 - input.predictedPct) / 40, 0, 1) * 50;
  const decline = input.slope < 0 ? clamp(-input.slope / 15, 0, 1) * 25 : 0;
  const absence = input.sessionsExpected >= 2 ? (1 - input.attendanceRate) * 15 : 0;
  // Stopping coming is the earliest warning there is, before any score drops.
  const stopped = (input.missedRecent ?? 0) >= 2 ? 10 : 0;
  const unanswered = (1 - clamp(input.completionRate, 0, 1)) * 10;
  const score = Math.round(clamp(performance + decline + absence + stopped + unanswered, 0, 100));
  return { score, level: score >= 50 ? 'high' : score >= 25 ? 'medium' : 'low' };
}

interface Tally {
  earned: number;
  possible: number;
  correct: number;
  graded: number;
  latency: number;
}
const emptyTally = (): Tally => ({ earned: 0, possible: 0, correct: 0, graded: 0, latency: 0 });
function addTo(t: Tally, r: Response, points: number): void {
  t.earned += Math.min(points, Math.max(0, Number.isFinite(r.awarded) ? r.awarded : 0));
  t.possible += points;
  t.graded += 1;
  t.latency += Number.isFinite(r.latencyMs) ? Math.max(0, r.latencyMs) : 0;
  if (r.grade === 'correct') t.correct += 1;
}
function groupStat<K extends string>(key: K, t: Tally): GroupStat<K> {
  return {
    key,
    attempts: t.graded,
    scorePct: round1(pctOf(t.earned, t.possible)),
    accuracy: t.graded ? Math.round((t.correct / t.graded) * 100) : 0,
    avgLatencyMs: t.graded ? Math.round(t.latency / t.graded) : 0
  };
}

interface StudentSession {
  examId: string;
  subject: string;
  at: number;
  earned: number;
  possible: number;
  pct: number;
  /** `pct` minus the class average of that session. */
  rel: number;
  answered: number;
  delivered: number;
}

function emptyReport(input: InsightsInput, subjects: string[], subject: string | null): InsightsReport {
  return {
    generatedAt: input.now,
    rangeDays: input.rangeDays,
    subject,
    subjects,
    summary: {
      sessions: 0,
      students: 0,
      responses: 0,
      avgScorePct: 0,
      scoreSlope: 0,
      trend: 'insufficient',
      projectedNextPct: null,
      atRisk: { high: 0, medium: 0 },
      attendanceRate: 0,
      completionRate: 0
    },
    sessions: [],
    weekly: [],
    topics: [],
    types: [],
    difficulty: [],
    hardestQuestions: [],
    misconceptions: [],
    speedAccuracy: [],
    students: [],
    heatmap: { topics: [], rows: [] },
    recommendations: []
  };
}

export interface AccuracyPoint {
  examId: string;
  title: string;
  at: number;
  accuracy: number;
}

/**
 * Accuracy (answers with any credit / graded answers) of each session that has
 * graded answers, oldest first, keeping the latest `limit`. The overview's
 * grading-health sparkline; the same definition as its accuracy figure.
 */
export function accuracyTrend(exams: Exam[], responsesByExam: Map<string, Response[]>, limit = 10): AccuracyPoint[] {
  const points: AccuracyPoint[] = [];
  for (const exam of exams) {
    const rows = responsesByExam.get(exam.id) ?? [];
    let graded = 0;
    let correct = 0;
    let at = Infinity;
    for (const r of rows) {
      at = Math.min(at, r.submittedAt);
      if (r.grade === 'pending') continue;
      graded += 1;
      if (r.grade === 'correct') correct += 1;
    }
    if (!graded) continue;
    points.push({ examId: exam.id, title: exam.title, at, accuracy: Math.round((correct / graded) * 100) });
  }
  return points.sort((a, b) => a.at - b.at).slice(-Math.max(1, limit));
}

export function buildInsights(input: InsightsInput): InsightsReport {
  const { questions, now } = input;
  const subjects = [...new Set(input.exams.map((e) => e.subject.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const subject = input.subject && subjects.includes(input.subject) ? input.subject : null;
  const since = input.rangeDays ? now - input.rangeDays * DAY_MS : -Infinity;

  const byExam = new Map<string, Response[]>();
  for (const r of input.responses) {
    const q = questions.get(r.questionId);
    if (!q || !(q.points > 0)) continue;
    const list = byExam.get(r.examId);
    if (list) list.push(r);
    else byExam.set(r.examId, [r]);
  }

  // ── sessions that actually assessed someone, oldest first ──
  const sessionRows: { exam: Exam; at: number; rows: Response[] }[] = [];
  for (const exam of input.exams) {
    if (subject && exam.subject.trim() !== subject) continue;
    const rows = byExam.get(exam.id) ?? [];
    if (!rows.some((r) => r.grade !== 'pending')) continue;
    const at = rows.reduce((min, r) => Math.min(min, r.submittedAt), Infinity);
    const when = Number.isFinite(at) ? at : exam.createdAt;
    if (when < since) continue;
    sessionRows.push({ exam, at: when, rows });
  }
  sessionRows.sort((a, b) => a.at - b.at);
  if (!sessionRows.length) return emptyReport(input, subjects, subject);

  const perStudent = new Map<string, StudentSession[]>();
  const names = new Map<string, { name: string; at: number; code?: string }>();
  const sessions: SessionTrendPoint[] = [];
  const allRows: Response[] = [];

  for (const { exam, at, rows } of sessionRows) {
    allRows.push(...rows);
    const delivered = new Map<string, number>();
    for (const r of rows) delivered.set(r.questionId, questions.get(r.questionId)!.points);
    const deliveredPoints = [...delivered.values()].reduce((a, b) => a + b, 0);

    const mine = new Map<string, Map<string, Response>>();
    for (const r of rows) {
      const m = mine.get(r.studentId) ?? new Map<string, Response>();
      const prev = m.get(r.questionId);
      if (!prev || prev.submittedAt < r.submittedAt) m.set(r.questionId, r);
      mine.set(r.studentId, m);
      const known = names.get(r.studentId);
      if (!known || known.at < r.submittedAt) names.set(r.studentId, { name: r.studentName, at: r.submittedAt, code: r.studentCode ?? known?.code });
    }

    const pcts: number[] = [];
    const scored: StudentSession[] = [];
    let answeredTotal = 0;
    let graded = 0;
    let correct = 0;
    for (const [studentId, answers] of mine) {
      let earned = 0;
      let pendingPoints = 0;
      for (const r of answers.values()) {
        const points = delivered.get(r.questionId)!;
        if (r.grade === 'pending') pendingPoints += points;
        else {
          earned += Math.min(points, Math.max(0, r.awarded || 0));
          graded += 1;
          if (r.grade === 'correct') correct += 1;
        }
      }
      // Unanswered delivered questions count as zero; pending ones wait.
      const possible = deliveredPoints - pendingPoints;
      answeredTotal += answers.size;
      if (possible <= 0) continue;
      const pct = pctOf(earned, possible);
      pcts.push(pct);
      const record: StudentSession = { examId: exam.id, subject: exam.subject.trim(), at, earned, possible, pct, rel: 0, answered: answers.size, delivered: delivered.size };
      scored.push(record);
      const list = perStudent.get(studentId) ?? [];
      list.push(record);
      perStudent.set(studentId, list);
    }
    const sessionMean = mean(pcts);
    for (const record of scored) record.rel = record.pct - sessionMean;

    sessions.push({
      examId: exam.id,
      title: exam.title,
      subject: exam.subject,
      code: exam.code,
      status: exam.status,
      at,
      participants: mine.size,
      delivered: delivered.size,
      avgScorePct: round1(mean(pcts)),
      accuracy: graded ? Math.round((correct / graded) * 100) : 0,
      completion: mine.size && delivered.size ? Math.round((answeredTotal / (mine.size * delivered.size)) * 100) : 0
    });
  }

  const graded = allRows.filter((r) => r.grade !== 'pending');
  const qOf = (r: Response) => questions.get(r.questionId)!;

  // ── weekly activity ──
  const weekly: WeeklyPoint[] = [];
  {
    const buckets = new Map<number, { responses: number; students: Set<string>; earned: number; possible: number }>();
    for (const r of allRows) {
      const week = weekStartOf(r.submittedAt);
      const b = buckets.get(week) ?? { responses: 0, students: new Set<string>(), earned: 0, possible: 0 };
      b.responses += 1;
      b.students.add(r.studentId);
      if (r.grade !== 'pending') {
        const points = qOf(r).points;
        b.earned += Math.min(points, Math.max(0, r.awarded || 0));
        b.possible += points;
      }
      buckets.set(week, b);
    }
    const current = weekStartOf(now);
    const first = Math.max(Math.min(...buckets.keys()), current - (MAX_WEEKS - 1) * WEEK_MS);
    // Stepped by calendar week so daylight-saving shifts never skip one.
    for (let week = weekStartOf(first); week <= current; week = weekStartOf(week + WEEK_MS + 12 * 3_600_000)) {
      const b = buckets.get(week);
      weekly.push({
        weekStart: week,
        responses: b?.responses ?? 0,
        activeStudents: b?.students.size ?? 0,
        avgScorePct: b ? round1(pctOf(b.earned, b.possible)) : 0
      });
      if (weekly.length > MAX_WEEKS + 1) break;
    }
  }

  // ── topics, formats, difficulty, questions ──
  type TopicTally = Tally & {
    students: Map<string, { e: number; p: number }>;
    sessions: Set<string>;
    last: number;
    points: { at: number; e: number; p: number }[];
  };
  const topicTally = new Map<string, TopicTally>();
  const typeTally = new Map<QuestionType, Tally>();
  const diffTally = new Map<Difficulty, Tally>();
  const questionTally = new Map<string, Tally>();
  const studentTopic = new Map<string, Map<string, { e: number; p: number; n: number }>>();
  const studentSpeed = new Map<string, { ratio: number; n: number; e: number; p: number }>();

  for (const r of graded) {
    const q = qOf(r);
    const topic = topicOf(q);
    const earned = Math.min(q.points, Math.max(0, r.awarded || 0));

    const t: TopicTally = topicTally.get(topic) ?? { ...emptyTally(), students: new Map(), sessions: new Set<string>(), last: 0, points: [] };
    addTo(t, r, q.points);
    const st = t.students.get(r.studentId) ?? { e: 0, p: 0 };
    st.e += earned;
    st.p += q.points;
    t.students.set(r.studentId, st);
    t.sessions.add(r.examId);
    t.last = Math.max(t.last, r.submittedAt);
    t.points.push({ at: r.submittedAt, e: earned, p: q.points });
    topicTally.set(topic, t);

    const ty = typeTally.get(q.type) ?? emptyTally();
    addTo(ty, r, q.points);
    typeTally.set(q.type, ty);
    const df = diffTally.get(q.difficulty) ?? emptyTally();
    addTo(df, r, q.points);
    diffTally.set(q.difficulty, df);
    const qt = questionTally.get(q.id) ?? emptyTally();
    addTo(qt, r, q.points);
    questionTally.set(q.id, qt);

    const sm = studentTopic.get(r.studentId) ?? new Map<string, { e: number; p: number; n: number }>();
    const cell = sm.get(topic) ?? { e: 0, p: 0, n: 0 };
    cell.e += earned;
    cell.p += q.points;
    cell.n += 1;
    sm.set(topic, cell);
    studentTopic.set(r.studentId, sm);

    if (q.timerSeconds > 0) {
      const sp = studentSpeed.get(r.studentId) ?? { ratio: 0, n: 0, e: 0, p: 0 };
      sp.ratio += clamp((r.latencyMs || 0) / (q.timerSeconds * 1000), 0, 1.5);
      sp.n += 1;
      sp.e += earned;
      sp.p += q.points;
      studentSpeed.set(r.studentId, sp);
    }
  }

  const topics: TopicInsight[] = [...topicTally.entries()]
    .map(([topic, t]) => {
      const scorePct = round1(pctOf(t.earned, t.possible));
      let deltaPct: number | null = null;
      if (t.graded >= 6 && t.sessions.size >= 2) {
        const sorted = [...t.points].sort((a, b) => a.at - b.at);
        const half = Math.floor(sorted.length / 2);
        const sum = (xs: typeof sorted) => xs.reduce((acc, x) => ({ e: acc.e + x.e, p: acc.p + x.p }), { e: 0, p: 0 });
        const early = sum(sorted.slice(0, half));
        const late = sum(sorted.slice(half));
        deltaPct = round1(pctOf(late.e, late.p) - pctOf(early.e, early.p));
      }
      const studentsBelow = [...t.students.values()].filter((s) => s.p > 0 && s.e / s.p < 0.5).length;
      return {
        topic,
        attempts: t.graded,
        scorePct,
        accuracy: t.graded ? Math.round((t.correct / t.graded) * 100) : 0,
        students: t.students.size,
        studentsBelow,
        deltaPct,
        sessions: t.sessions.size,
        lastAssessedAt: t.last,
        status: topicStatus(scorePct)
      };
    })
    .sort((a, b) => a.scorePct - b.scorePct || b.attempts - a.attempts)
    .slice(0, 24);

  const TYPE_ORDER: QuestionType[] = ['mcq', 'truefalse', 'fill', 'short', 'long'];
  const types = TYPE_ORDER.filter((t) => typeTally.has(t)).map((t) => groupStat(t, typeTally.get(t)!));
  const DIFF_ORDER: Difficulty[] = ['easy', 'medium', 'hard'];
  const difficulty = DIFF_ORDER.filter((d) => diffTally.has(d)).map((d) => groupStat(d, diffTally.get(d)!));

  const hardestQuestions: QuestionInsight[] = [...questionTally.entries()]
    .filter(([, t]) => t.graded >= 3)
    .map(([id, t]) => {
      const q = questions.get(id)!;
      return {
        questionId: id,
        prompt: short(q.prompt, 180),
        topic: topicOf(q),
        type: q.type,
        difficulty: q.difficulty,
        attempts: t.graded,
        scorePct: round1(pctOf(t.earned, t.possible))
      };
    })
    .filter((q) => q.scorePct < 60)
    .sort((a, b) => a.scorePct - b.scorePct || b.attempts - a.attempts)
    .slice(0, 6);

  // ── misconceptions: one wrong option that much of the class chose ──
  const misconceptions: Misconception[] = [];
  {
    const picks = new Map<string, number[]>();
    for (const r of graded) {
      const q = qOf(r);
      if ((q.type !== 'mcq' && q.type !== 'truefalse') || q.correctOptionIndex === null) continue;
      const idx = resolveOptionIndex(q, r.answer);
      const counts = picks.get(q.id) ?? new Array<number>(q.options.length).fill(0);
      if (idx !== null && idx < counts.length) counts[idx] += 1;
      picks.set(q.id, counts);
    }
    for (const [id, counts] of picks) {
      const q = questions.get(id)!;
      const attempts = questionTally.get(id)?.graded ?? 0;
      if (attempts < 4) continue;
      let wrong = -1;
      counts.forEach((c, i) => {
        if (i !== q.correctOptionIndex && (wrong < 0 || c > counts[wrong])) wrong = i;
      });
      if (wrong < 0 || counts[wrong] < 2) continue;
      const share = counts[wrong] / attempts;
      if (share < 0.3) continue;
      misconceptions.push({
        questionId: id,
        prompt: short(q.prompt, 160),
        topic: topicOf(q),
        correctOption: short(q.options[q.correctOptionIndex!] ?? '', 80),
        wrongOption: short(q.options[wrong] ?? '', 80),
        wrongShare: Math.round(share * 100),
        attempts
      });
    }
    misconceptions.sort((a, b) => b.wrongShare - a.wrongShare);
    misconceptions.splice(5);
  }

  // ── speed against accuracy ──
  const speedAccuracy: StudentPoint[] = [...studentSpeed.entries()]
    .filter(([, s]) => s.n > 0 && s.p > 0)
    .map(([studentId, s]) => {
      const speed = clamp(s.ratio / s.n, 0, 1);
      const scorePct = round1(pctOf(s.e, s.p));
      return {
        studentId,
        name: names.get(studentId)?.name ?? 'Student',
        speed: Math.round(speed * 100) / 100,
        scorePct,
        answered: s.n,
        pattern: patternFor(speed, scorePct, s.n) ?? 'steady'
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const patternOf = new Map(speedAccuracy.filter((p) => p.answered >= 4).map((p) => [p.studentId, p.pattern]));

  // ── class summary ──
  const allPcts = [...perStudent.values()].flat().map((s) => s.pct);
  const classMean = mean(allPcts);
  const sessionAvgs = sessions.map((s) => s.avgScorePct);
  const n = sessions.length;
  // Each session counts in proportion to how many students sat it.
  const line = weightedLine(sessionAvgs, sessions.map((s) => s.participants));
  const rawSlope = line.slope;
  const scoreSlope = n >= 3 ? rawSlope : n === 2 ? rawSlope / 2 : 0;
  const trend: TrendDirection = n < 3 ? 'insufficient' : scoreSlope >= 2 ? 'improving' : scoreSlope <= -2 ? 'declining' : 'steady';
  let projectedNextPct: number | null = null;
  if (n >= 2) {
    const extrapolated = line.intercept + rawSlope * n;
    const w = n / (n + 2);
    projectedNextPct = round1(clamp(w * extrapolated + (1 - w) * classMean, 0, 100));
  }

  // ── per student: projection and risk ──
  const students: StudentInsight[] = [];
  for (const [studentId, history] of perStudent) {
    history.sort((a, b) => a.at - b.at);
    const pcts = history.map((h) => h.pct);
    const rels = history.map((h) => h.rel);
    const k = pcts.length;
    const earned = history.reduce((a, h) => a + h.earned, 0);
    const possible = history.reduce((a, h) => a + h.possible, 0);
    const scorePct = pctOf(earned, possible);
    const recentPct = ewmaWeighted(pcts, history.map((h) => h.possible));
    // Standing against the class, session by session: a hard paper lowers
    // everybody's raw score but not their standing, so it is not mistaken for
    // a decline. Shrunk for short histories, where two points make a noisy line.
    const vsClass = ewmaWeighted(rels, history.map((h) => h.possible));
    const slope = k >= 3 ? (slopeOf(rels) * (k - 1)) / (k + 1) : 0;
    // Next session = the class's projected average + where the student usually
    // stands + their drift, pulled towards the class when history is short.
    const classNext = projectedNextPct ?? classMean;
    const projected = clamp(classNext + vsClass + slope, 0, 100);
    const predictedNextPct = (k * projected + 0.5 * classNext) / (k + 0.5);

    const theirSubjects = new Set(history.map((h) => h.subject));
    const firstAt = history[0].at;
    const expected = sessionRows.filter((s) => s.at >= firstAt && theirSubjects.has(s.exam.subject.trim()));
    const attendedIds = new Set(history.map((h) => h.examId));
    const sessionsExpected = Math.max(expected.length, k);
    const attendanceRate = sessionsExpected ? k / sessionsExpected : 1;
    const lastThree = expected.slice(-3);
    const missedRecent = lastThree.filter((s) => !attendedIds.has(s.exam.id)).length;
    const answered = history.reduce((a, h) => a + h.answered, 0);
    const deliveredTotal = history.reduce((a, h) => a + h.delivered, 0);
    const completionRate = deliveredTotal ? answered / deliveredTotal : 1;

    const topicCells = [...(studentTopic.get(studentId)?.entries() ?? [])].map(([topic, c]) => ({
      topic,
      scorePct: round1(pctOf(c.e, c.p)),
      n: c.n
    }));
    const weakTopics = topicCells
      .filter((c) => c.n >= 2 && c.scorePct < 50)
      .sort((a, b) => a.scorePct - b.scorePct)
      .slice(0, 3)
      .map(({ topic, scorePct: s }) => ({ topic, scorePct: s }));
    const strongTopics = topicCells
      .filter((c) => c.n >= 2 && c.scorePct >= 80)
      .sort((a, b) => b.scorePct - a.scorePct)
      .slice(0, 2)
      .map(({ topic, scorePct: s }) => ({ topic, scorePct: s }));

    const risk = riskScore({ predictedPct: predictedNextPct, slope, attendanceRate, sessionsExpected, completionRate, missedRecent });
    const trendDir: TrendDirection = k < 3 ? 'insufficient' : slope >= 3 ? 'improving' : slope <= -3 ? 'declining' : 'steady';
    const pattern = patternOf.get(studentId) ?? null;

    const reasons: string[] = [];
    if (predictedNextPct < 50) reasons.push(`Projected next score ${Math.round(predictedNextPct)}%`);
    if (slope <= -3) reasons.push(`Falling behind the class by about ${Math.round(-slope)} points per session`);
    if (vsClass <= -15 && predictedNextPct >= 50) reasons.push(`Usually ${Math.round(-vsClass)} points below the class average`);
    if (missedRecent > 0 && expected.length >= 2) reasons.push(`Missed ${missedRecent} of the last ${lastThree.length} sessions`);
    if (completionRate < 0.8) reasons.push(`Left ${Math.round((1 - completionRate) * 100)}% of questions unanswered`);
    if (weakTopics.length) reasons.push(`Weak in ${weakTopics.map((w) => `${w.topic} (${Math.round(w.scorePct)}%)`).join(', ')}`);
    if (pattern === 'rushing') reasons.push('Answers very fast but often wrong');
    if (pattern === 'struggling') reasons.push('Uses most of the timer and still loses marks');
    if (!reasons.length && slope >= 3) reasons.push(`Gaining on the class by about ${Math.round(slope)} points per session`);
    if (!reasons.length) reasons.push(`Scoring ${Math.round(scorePct)}% overall`);

    const weakest = weakTopics[0]?.topic;
    let action: string;
    if (risk.level === 'high') action = weakest ? `Meet one-to-one and set revision on ${weakest}` : 'Meet one-to-one to find what is getting in the way';
    else if (missedRecent >= 2) action = 'Follow up on the sessions they missed';
    else if (slope <= -3) action = 'Go over their last session with them before the next one';
    else if (pattern === 'rushing') action = 'Ask them to slow down and read every option before answering';
    else if (pattern === 'struggling') action = weakest ? `Give extra practice on the basics of ${weakest}` : 'Give extra practice on the basics';
    else if (weakest) action = `Set practice questions on ${weakest}`;
    else if (slope >= 3) action = 'Recognise the progress they are making';
    else action = 'No action needed';

    const known = names.get(studentId);
    const studentCode = input.studentCodes?.get(studentId) ?? known?.code;
    students.push({
      studentId,
      name: known?.name ?? 'Student',
      ...(studentCode ? { studentCode } : {}),
      sessionsAttended: k,
      sessionsExpected,
      attendanceRate: Math.round(attendanceRate * 100) / 100,
      completionRate: Math.round(completionRate * 100) / 100,
      answered,
      scorePct: round1(scorePct),
      recentPct: round1(recentPct),
      vsClass: round1(vsClass),
      slope: round1(slope),
      predictedNextPct: round1(predictedNextPct),
      trend: trendDir,
      risk,
      confidence: k >= 4 ? 'high' : k >= 2 ? 'medium' : 'low',
      reasons,
      action,
      weakTopics,
      strongTopics,
      history: history.slice(-10).map((h) => ({ examId: h.examId, at: h.at, pct: round1(h.pct) })),
      pattern,
      lastActiveAt: known?.at ?? history[history.length - 1].at
    });
  }
  students.sort((a, b) => b.risk.score - a.risk.score || a.predictedNextPct - b.predictedNextPct || a.name.localeCompare(b.name));

  // ── heatmap: the most-assessed topics against the students most at risk ──
  const heatTopics = [...topics].sort((a, b) => b.attempts - a.attempts).slice(0, 8).map((t) => t.topic);
  const heatmap = {
    topics: heatTopics,
    rows: students.slice(0, 12).map((s) => ({
      studentId: s.studentId,
      name: s.name,
      cells: heatTopics.map((topic) => {
        const c = studentTopic.get(s.studentId)?.get(topic);
        return c && c.p > 0 ? round1(pctOf(c.e, c.p)) : null;
      })
    }))
  };

  const answeredAll = [...perStudent.values()].flat();
  const summary: InsightsReport['summary'] = {
    sessions: n,
    students: new Set(allRows.map((r) => r.studentId)).size,
    responses: allRows.length,
    avgScorePct: round1(classMean),
    scoreSlope: round1(scoreSlope),
    trend,
    projectedNextPct,
    atRisk: {
      high: students.filter((s) => s.risk.level === 'high').length,
      medium: students.filter((s) => s.risk.level === 'medium').length
    },
    attendanceRate: Math.round(mean(students.map((s) => s.attendanceRate)) * 100) / 100,
    completionRate: (() => {
      const delivered = answeredAll.reduce((a, s) => a + s.delivered, 0);
      return delivered ? Math.round((answeredAll.reduce((a, s) => a + s.answered, 0) / delivered) * 100) / 100 : 0;
    })()
  };

  return {
    generatedAt: now,
    rangeDays: input.rangeDays,
    subject,
    subjects,
    summary,
    sessions,
    weekly,
    topics,
    types,
    difficulty,
    hardestQuestions,
    misconceptions,
    speedAccuracy,
    students,
    heatmap,
    recommendations: recommend({ summary, sessions, topics, types, difficulty, misconceptions, students, now })
  };
}

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 } as const;

function recommend(r: {
  summary: InsightsReport['summary'];
  sessions: SessionTrendPoint[];
  topics: TopicInsight[];
  types: GroupStat<QuestionType>[];
  difficulty: GroupStat<Difficulty>[];
  misconceptions: Misconception[];
  students: StudentInsight[];
  now: number;
}): Recommendation[] {
  const out: Recommendation[] = [];

  const high = r.students.filter((s) => s.risk.level === 'high');
  if (high.length) {
    out.push({
      priority: 'high',
      kind: 'students',
      title: `${high.length} student${high.length === 1 ? ' needs' : 's need'} attention now`,
      detail: `${listNames(high.map((s) => s.name))} ${high.length === 1 ? 'is' : 'are'} on course to score poorly next time. The watchlist below says why.`,
      studentIds: high.map((s) => s.studentId)
    });
  }

  if (r.summary.trend === 'declining') {
    const last = r.sessions[r.sessions.length - 1];
    out.push({
      priority: 'high',
      kind: 'trend',
      title: 'Class scores are falling',
      detail: `The class average drops about ${Math.abs(Math.round(r.summary.scoreSlope))} points per session across ${r.sessions.length} sessions (latest: ${Math.round(last.avgScorePct)}% in ${short(last.title, 60)}).`
    });
  } else if (r.summary.trend === 'improving') {
    out.push({
      priority: 'low',
      kind: 'trend',
      title: 'Class scores are rising',
      detail: `The class average gains about ${Math.round(r.summary.scoreSlope)} points per session across ${r.sessions.length} sessions.`
    });
  }

  const gaps = r.topics.filter((t) => t.status === 'gap' && t.attempts >= 4).slice(0, 3);
  for (const t of gaps) {
    const worse = t.deltaPct !== null && t.deltaPct <= -5 ? ' It is getting worse over time.' : '';
    out.push({
      priority: t.scorePct < 40 || t.studentsBelow >= 3 ? 'high' : 'medium',
      kind: 'topic',
      title: `Re-teach ${t.topic}`,
      detail: `Class average ${Math.round(t.scorePct)}% across ${t.attempts} answers; ${t.studentsBelow} of ${t.students} students are below 50%.${worse}`
    });
  }

  // One card per topic: several popular wrong answers in one topic are one problem to teach.
  const byTopic = new Map<string, Misconception[]>();
  for (const m of r.misconceptions) byTopic.set(m.topic, [...(byTopic.get(m.topic) ?? []), m]);
  for (const [topic, list] of [...byTopic.entries()].slice(0, 2)) {
    const m = list[0];
    const more = list.length > 1 ? ` ${list.length - 1} more question${list.length === 2 ? '' : 's'} in this topic show the same pattern.` : '';
    out.push({
      priority: 'medium',
      kind: 'misconception',
      title: list.length > 1 ? `Clear up misconceptions in ${topic}` : `Clear up a misconception in ${topic}`,
      detail: `${m.wrongShare}% chose "${m.wrongOption}" instead of "${m.correctOption}" in: ${m.prompt}${more}`
    });
  }

  const typed = r.types.filter((t) => t.attempts >= 8);
  if (typed.length >= 2) {
    const worst = typed.reduce((a, b) => (b.scorePct < a.scorePct ? b : a));
    const best = typed.reduce((a, b) => (b.scorePct > a.scorePct ? b : a));
    if (worst.scorePct < 50 && best.scorePct - worst.scorePct >= 15) {
      out.push({
        priority: 'medium',
        kind: 'format',
        title: `Practise ${TYPE_LABEL[worst.key].toLowerCase()} questions`,
        detail: `Students score ${Math.round(worst.scorePct)}% on ${TYPE_LABEL[worst.key].toLowerCase()} questions against ${Math.round(best.scorePct)}% on ${TYPE_LABEL[best.key].toLowerCase()}.`
      });
    }
  }

  const easy = r.difficulty.find((d) => d.key === 'easy');
  const hard = r.difficulty.find((d) => d.key === 'hard');
  if (easy && hard && easy.attempts >= 6 && hard.attempts >= 6 && hard.scorePct > easy.scorePct + 5) {
    out.push({
      priority: 'low',
      kind: 'difficulty',
      title: 'Check the difficulty labels',
      detail: `Questions marked hard score ${Math.round(hard.scorePct)}%, higher than the ${Math.round(easy.scorePct)}% on questions marked easy.`
    });
  }

  if (r.sessions.length >= 3) {
    const latest = r.sessions[r.sessions.length - 1];
    const usual = median(r.sessions.slice(0, -1).map((s) => s.participants));
    if (usual >= 3 && latest.participants < usual * 0.7) {
      out.push({
        priority: 'medium',
        kind: 'participation',
        title: 'Participation dropped',
        detail: `${latest.participants} students took the latest session (${short(latest.title, 60)}), against a usual ${Math.round(usual)}.`
      });
    }
  }

  const stale = r.topics
    .filter((t) => t.status !== 'strong' && r.now - t.lastAssessedAt > STALE_AFTER_DAYS * DAY_MS)
    .slice(0, 2);
  for (const t of stale) {
    out.push({
      priority: 'low',
      kind: 'stale',
      title: `Re-assess ${t.topic}`,
      detail: `Last tested ${Math.round((r.now - t.lastAssessedAt) / DAY_MS)} days ago, when the class scored ${Math.round(t.scorePct)}%.`
    });
  }

  return out.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]).slice(0, 8);
}
