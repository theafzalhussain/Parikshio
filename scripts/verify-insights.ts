/**
 * Advanced analytics check.
 *
 * Builds a class with known stories — a student whose scores slide, one who
 * improves, one who stops attending, one who rushes, a newcomer, a weak topic
 * and a popular wrong option — and asserts that the insights report finds each
 * of them, and that the arithmetic underneath (unanswered = zero, pending left
 * out, ranges and subjects filtered) is right.
 *
 * Run with:  npx tsx scripts/verify-insights.ts
 *
 * Pure functions only — no server, no database.
 */

import { accuracyTrend, buildInsights, ewma, ewmaWeighted, patternFor, riskScore, slopeOf, type InsightsInput } from '../server/insights';
import type { Exam, Question, QuestionType, Response } from '../shared/types';

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function group(title: string): void {
  console.log(`\n${title}`);
}

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 4, 20, 12);

function question(id: string, type: QuestionType, topic: string, difficulty: Question['difficulty'], extra: Partial<Question> = {}): Question {
  return {
    id,
    type,
    prompt: `Question ${id} about ${topic}`,
    topic,
    difficulty,
    options: type === 'mcq' ? ['Right', 'Close', 'Popular mistake', 'Unlikely'] : [],
    correctOptionIndex: type === 'mcq' ? 0 : null,
    acceptedAnswers: type === 'mcq' ? [] : ['key'],
    points: 10,
    timerSeconds: 60,
    explanation: '',
    createdBy: 'fac',
    createdAt: 0,
    ...extra
  };
}

const questions = [
  question('qa1', 'mcq', 'Algebra', 'easy'),
  question('qa2', 'fill', 'Algebra', 'medium'),
  question('qg1', 'short', 'Geometry', 'medium'),
  question('qo1', 'mcq', 'Optics', 'hard'),
  question('qo2', 'long', 'Optics', 'hard')
];
const qmap = new Map(questions.map((q) => [q.id, q]));

let examSeq = 0;
function exam(subject: string, daysAgo: number, status: Exam['status'] = 'ended'): Exam {
  examSeq += 1;
  return {
    id: `exm_${examSeq}`,
    code: `C${examSeq}`,
    title: `${subject} session ${examSeq}`,
    subject,
    adminId: 'fac',
    adminName: 'Faculty',
    status,
    questionIds: questions.map((q) => q.id),
    createdAt: NOW - daysAgo * DAY,
    current: null
  };
}

let rspSeq = 0;
const responses: Response[] = [];
function answer(e: Exam, studentId: string, name: string, q: Question, pct: number, opts: { latencyShare?: number; option?: number; pending?: boolean } = {}): void {
  rspSeq += 1;
  let awarded = Math.round((q.points * pct) / 100);
  let given = 'text';
  if (q.type === 'mcq') {
    const option = opts.option ?? (pct >= 50 ? 0 : 1);
    awarded = option === q.correctOptionIndex ? q.points : 0;
    given = String(option);
  }
  responses.push({
    id: `r${rspSeq}`,
    examId: e.id,
    questionId: q.id,
    studentId,
    studentName: name,
    answer: given,
    submittedAt: e.createdAt + rspSeq * 1000,
    latencyMs: Math.round(q.timerSeconds * 1000 * (opts.latencyShare ?? 0.5)),
    grade: opts.pending ? 'pending' : awarded > 0 ? 'correct' : 'incorrect',
    awarded: opts.pending ? 0 : awarded,
    manual: false
  });
}

/** Every question of a session at one score level, Optics a little lower for everyone. */
function sit(e: Exam, id: string, name: string, pct: number, opts: { latencyShare?: number; misconception?: boolean } = {}): void {
  for (const q of questions) {
    const level = q.topic === 'Optics' ? Math.max(0, pct - 45) : pct;
    if (q.id === 'qo1') {
      answer(e, id, name, q, level, { latencyShare: opts.latencyShare, option: opts.misconception === false ? 0 : 2 });
    } else {
      answer(e, id, name, q, level, { latencyShare: opts.latencyShare });
    }
  }
}

// Five maths sessions over six weeks, one physics session, one very old one,
// and one whose answers are all still waiting for grading.
const maths = [exam('Maths', 40), exam('Maths', 30), exam('Maths', 20), exam('Maths', 10), exam('Maths', 3)];
const physics = exam('Physics', 5);
const ancient = exam('Maths', 400);
const allPending = exam('Maths', 2, 'live');
const draftOnly = exam('Maths', 1, 'draft');

const story = {
  asha: [92, 90, 94, 91, 93],
  kabir: [90, 75, 55, 40, 25],
  rohan: [30, 45, 60, 70, 85],
  vivaan: [70, 68]
};
maths.forEach((e, i) => {
  sit(e, 's_asha', 'Asha', story.asha[i], { misconception: false });
  sit(e, 's_kabir', 'Kabir', story.kabir[i]);
  sit(e, 's_rohan', 'Rohan', story.rohan[i]);
  if (i < 2) sit(e, 's_vivaan', 'Vivaan', story.vivaan[i]);
  sit(e, 's_ishaan', 'Ishaan', 35, { latencyShare: 0.1 });
  if (i === 4) sit(e, 's_nia', 'Nia', 60);
});
sit(physics, 's_asha', 'Asha', 88, { misconception: false });
sit(ancient, 's_asha', 'Asha', 10);
for (const q of questions) answer(allPending, 's_asha', 'Asha', q, 0, { pending: true });

// One student answers only one question of a session, perfectly.
const partial = exam('Physics', 4);
answer(partial, 's_solo', 'Solo', qmap.get('qa2')!, 100);

const exams = [...maths, physics, ancient, allPending, draftOnly, partial];
const input = (over: Partial<InsightsInput> = {}): InsightsInput => ({
  exams,
  questions: qmap,
  responses,
  now: NOW,
  rangeDays: 365,
  subject: null,
  ...over
});

/* ─────────────────────────────────────────────────────────────── */
group('Maths helpers');
check('slope of 10, 20, 30 is 10 per step', Math.abs(slopeOf([10, 20, 30]) - 10) < 1e-9);
check('slope of a flat line is 0', slopeOf([50, 50, 50, 50]) === 0);
check('slope needs two points', slopeOf([42]) === 0);
check('the weighted average leans to recent values', ewma([0, 100]) === 50 && ewma([0, 0, 100]) > ewma([100, 0, 0]));
check('a tiny session moves a standing less than a full one', ewmaWeighted([50, 0], [10, 1]) > ewmaWeighted([50, 0], [10, 10]));
check('fast and wrong reads as rushing', patternFor(0.1, 30, 10) === 'rushing');
check('slow and wrong reads as struggling', patternFor(0.9, 30, 10) === 'struggling');
check('too few answers give no pattern', patternFor(0.1, 30, 2) === null);
const safe = riskScore({ predictedPct: 92, slope: 1, attendanceRate: 1, sessionsExpected: 5, completionRate: 1 });
const danger = riskScore({ predictedPct: 20, slope: -15, attendanceRate: 0.4, sessionsExpected: 5, completionRate: 0.6 });
check('a strong, steady student is low risk', safe.level === 'low' && safe.score === 0, JSON.stringify(safe));
check('a failing, sliding, absent student is high risk', danger.level === 'high' && danger.score <= 100, JSON.stringify(danger));

group('Sessions and ranges');
const report = buildInsights(input());
check('pending-only and draft sessions are not counted', report.sessions.every((s) => s.examId !== allPending.id && s.examId !== draftOnly.id));
check('the 365-day range drops the old session', report.sessions.every((s) => s.examId !== ancient.id));
check('7 sessions in range (5 maths, 2 physics)', report.summary.sessions === 7, `got ${report.summary.sessions}`);
check('sessions are oldest first', report.sessions.every((s, i, a) => i === 0 || a[i - 1].at <= s.at));
const allTime = buildInsights(input({ rangeDays: null }));
check('all time includes the old session', allTime.summary.sessions === 8, `got ${allTime.summary.sessions}`);
const month = buildInsights(input({ rangeDays: 30 }));
check('30 days keeps only recent sessions', month.sessions.every((s) => s.at >= NOW - 30 * DAY) && month.summary.sessions === 6, `got ${month.summary.sessions}`);
const mathsOnly = buildInsights(input({ subject: 'Maths' }));
check('the subject filter keeps one subject', mathsOnly.summary.sessions === 5 && mathsOnly.sessions.every((s) => s.subject === 'Maths'));
check('an unknown subject is ignored, not trusted', buildInsights(input({ subject: 'Hacking' })).subject === null);
check('every subject is offered in the filter', report.subjects.join('|') === 'Maths|Physics');

group('Scores');
const solo = report.students.find((s) => s.studentId === 's_solo');
check('unanswered delivered questions count as zero', solo?.scorePct === 100, `solo ${solo?.scorePct}`);
// Solo answered the only question delivered in that session, so 100% is right;
// in a maths session an absent answer must cost marks:
const gapExam = exam('Maths', 1);
answer(gapExam, 's_x', 'X', qmap.get('qa1')!, 100);
answer(gapExam, 's_y', 'Y', qmap.get('qa1')!, 100);
answer(gapExam, 's_y', 'Y', qmap.get('qa2')!, 100);
const gapReport = buildInsights(input({ exams: [gapExam], responses: responses.filter((r) => r.examId === gapExam.id) }));
const x = gapReport.students.find((s) => s.studentId === 's_x');
check('a student who skipped a delivered question scores 50%, not 100%', x?.scorePct === 50, `got ${x?.scorePct}`);
check('completion reflects the skipped question', x?.completionRate === 0.5);
const pendingExam = exam('Maths', 1);
answer(pendingExam, 's_p', 'P', qmap.get('qa1')!, 100);
answer(pendingExam, 's_p', 'P', qmap.get('qg1')!, 0, { pending: true });
const pendingReport = buildInsights(input({ exams: [pendingExam], responses: responses.filter((r) => r.examId === pendingExam.id) }));
check('an answer waiting for grading is left out of the score', pendingReport.students[0]?.scorePct === 100, `got ${pendingReport.students[0]?.scorePct}`);
check('the projection stays within 0–100', report.summary.projectedNextPct !== null && report.summary.projectedNextPct >= 0 && report.summary.projectedNextPct <= 100);
check('weekly activity adds up to every answer', report.weekly.reduce((a, w) => a + w.responses, 0) === report.summary.responses, `${report.weekly.reduce((a, w) => a + w.responses, 0)} vs ${report.summary.responses}`);
check('weekly activity covers at most 13 weeks', report.weekly.length <= 13);

group('Predictions for individual students');
const by = (id: string) => report.students.find((s) => s.studentId === id)!;
const kabir = by('s_kabir');
const rohan = by('s_rohan');
const asha = by('s_asha');
const vivaan = by('s_vivaan');
const ishaan = by('s_ishaan');
const nia = by('s_nia');
check('Kabir is declining', kabir.trend === 'declining' && kabir.slope < -5, `slope ${kabir.slope}`);
check('Kabir is high risk', kabir.risk.level === 'high', `${kabir.risk.level} ${kabir.risk.score}`);
check('Kabir’s reasons mention falling behind', kabir.reasons.some((r) => r.includes('Falling behind')), kabir.reasons.join(' | '));
check('Kabir is projected below his overall score', kabir.predictedNextPct < kabir.scorePct);
check('Rohan is improving', rohan.trend === 'improving' && rohan.slope > 5, `slope ${rohan.slope}`);
check('Rohan is at lower risk than Kabir', rohan.risk.score < kabir.risk.score);
check('Rohan is projected above his overall score', rohan.predictedNextPct > rohan.scorePct);
check('Asha is low risk', asha.risk.level === 'low', `${asha.risk.level} ${asha.risk.score}`);
check('Vivaan’s missed sessions are noticed', vivaan.reasons.some((r) => r.startsWith('Missed 3 of the last 3')) && vivaan.attendanceRate < 0.5, vivaan.reasons.join(' | '));
check('Vivaan is asked to be followed up', vivaan.risk.level !== 'low', `${vivaan.risk.level} ${vivaan.risk.score}`);
check('Ishaan is spotted rushing', ishaan.pattern === 'rushing', String(ishaan.pattern));
check('Ishaan’s weak topics are listed', ishaan.weakTopics.length > 0);
check('Nia has low confidence with one session', nia.confidence === 'low' && nia.sessionsAttended === 1);
check(
  'Nia’s projection stays closer to the class than her one result',
  Math.abs(nia.predictedNextPct - (report.summary.projectedNextPct ?? 0)) < Math.abs(nia.vsClass),
  `nia vsClass ${nia.vsClass} → ${nia.predictedNextPct}, class next ${report.summary.projectedNextPct}`
);
check('the watchlist is sorted by risk', report.students.every((s, i, a) => i === 0 || a[i - 1].risk.score >= s.risk.score));
check('every student has an action', report.students.every((s) => s.action.length > 0 && s.reasons.length > 0));
check('the summary counts the high-risk students', report.summary.atRisk.high === report.students.filter((s) => s.risk.level === 'high').length);

group('Learning gaps and patterns');
const optics = report.topics.find((t) => t.topic === 'Optics');
check('Optics is a gap', optics?.status === 'gap', `${optics?.scorePct}%`);
check('topics are listed weakest first', report.topics[0].topic === 'Optics');
check('a re-teach recommendation names Optics', report.recommendations.some((r) => r.kind === 'topic' && r.title === 'Re-teach Optics'));
const mis = report.misconceptions.find((m) => m.questionId === 'qo1');
check('the popular wrong option is found', mis?.wrongOption === 'Popular mistake' && (mis?.wrongShare ?? 0) >= 50, JSON.stringify(mis));
check('a misconception recommendation is made', report.recommendations.some((r) => r.kind === 'misconception'));
check('a recommendation names the high-risk students', report.recommendations.some((r) => r.kind === 'students' && (r.studentIds ?? []).includes('s_kabir')));
check('recommendations are ordered high → low', report.recommendations.every((r, i, a) => i === 0 || ['high', 'medium', 'low'].indexOf(a[i - 1].priority) <= ['high', 'medium', 'low'].indexOf(r.priority)));
check('the hardest questions are all below 60%', report.hardestQuestions.length > 0 && report.hardestQuestions.every((q) => q.scorePct < 60));
check('format stats cover every format answered', report.types.length === 4);
check('difficulty stats are easy → hard', report.difficulty.map((d) => d.key).join(',') === 'easy,medium,hard');
check('the heatmap lines up with its topics', report.heatmap.rows.length <= 12 && report.heatmap.rows.every((r) => r.cells.length === report.heatmap.topics.length));
check('the heatmap starts with the riskiest student', report.heatmap.rows[0]?.studentId === report.students[0].studentId);

group('Overview sparkline (accuracy per session)');
{
  const byExam = new Map<string, Response[]>();
  for (const r of responses) byExam.set(r.examId, [...(byExam.get(r.examId) ?? []), r]);
  const trend = accuracyTrend(exams, byExam);
  check('sessions with only pending or no answers are skipped', trend.every((p) => p.examId !== allPending.id && p.examId !== draftOnly.id));
  check('points run oldest first', trend.every((p, i, a) => i === 0 || a[i - 1].at <= p.at));
  check('the old session is included (no range here)', trend[0]?.examId === ancient.id);
  const s = maths[0];
  const rows = byExam.get(s.id)!.filter((r) => r.grade !== 'pending');
  const expected = Math.round((rows.filter((r) => r.grade === 'correct').length / rows.length) * 100);
  check('accuracy is correct / graded for the session', trend.find((p) => p.examId === s.id)?.accuracy === expected, `${trend.find((p) => p.examId === s.id)?.accuracy} vs ${expected}`);
  check('only the latest sessions are kept', accuracyTrend(exams, byExam, 3).length === 3 && accuracyTrend(exams, byExam, 3)[2].examId === trend[trend.length - 1].examId);
  check('no sessions gives an empty trend', accuracyTrend(exams, new Map()).length === 0);
}

group('Empty and declining class');
const empty = buildInsights(input({ responses: [] }));
check('no answers gives an empty report, not an error', empty.summary.sessions === 0 && empty.students.length === 0 && empty.summary.trend === 'insufficient');
const falling = maths.map((e) => e);
const fallingResponses: Response[] = [];
falling.forEach((e, i) => {
  for (const sid of ['a', 'b', 'c', 'd']) {
    const q = qmap.get('qg1')!;
    fallingResponses.push({
      id: `f${e.id}${sid}`,
      examId: e.id,
      questionId: q.id,
      studentId: sid,
      studentName: sid.toUpperCase(),
      answer: 'x',
      submittedAt: e.createdAt,
      latencyMs: 20_000,
      grade: 'correct',
      awarded: 10 - i * 2,
      manual: false
    });
  }
});
const fallingReport = buildInsights(input({ responses: fallingResponses }));
check('a class falling 20 points a session is declining', fallingReport.summary.trend === 'declining' && fallingReport.summary.scoreSlope <= -15, `slope ${fallingReport.summary.scoreSlope}`);
check('the falling class gets a high-priority trend warning', fallingReport.recommendations.some((r) => r.kind === 'trend' && r.priority === 'high'));
check('the projection follows the fall', (fallingReport.summary.projectedNextPct ?? 100) < fallingReport.sessions[fallingReport.sessions.length - 1].avgScorePct);

/* ─────────────────────────────────────────────────────────────── */

console.log(`\n${'─'.repeat(60)}`);
if (failures.length === 0) {
  console.log(`All ${passed} insights checks passed.`);
  process.exit(0);
}
console.log(`${passed} passed, ${failures.length} FAILED:`);
failures.forEach((f) => console.log(`  · ${f}`));
process.exit(1);
