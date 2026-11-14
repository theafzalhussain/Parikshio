// ─────────────────────────────────────────────────────────────
// Advanced analytics — the report the faculty insights page renders
// ─────────────────────────────────────────────────────────────
//
// Built by `buildInsights()` in server/insights.ts from one faculty member's
// own sessions. Every figure is a percentage of marks (awarded / possible)
// unless it says otherwise; pending answers are left out until they are graded.

import type { Difficulty, ExamStatus, QuestionType } from './types';

export type TrendDirection = 'improving' | 'declining' | 'steady' | 'insufficient';
export type RiskLevel = 'high' | 'medium' | 'low';
export type TopicStatus = 'gap' | 'watch' | 'strong';
/** How a student works, from speed (share of the timer used) against score. */
export type LearningPattern = 'rushing' | 'struggling' | 'fluent' | 'steady';

/** Ranges the dashboard offers, in days. `null` = all time. */
export const INSIGHT_RANGES = [30, 90, 365] as const;

export interface SessionTrendPoint {
  examId: string;
  title: string;
  subject: string;
  code: string;
  status: ExamStatus;
  /** When the session ran: its first answer, or its creation time. */
  at: number;
  participants: number;
  /** Questions that reached students. */
  delivered: number;
  avgScorePct: number;
  /** Correct (any credit) / graded answers. */
  accuracy: number;
  /** Answered / (participants × delivered). */
  completion: number;
}

export interface WeeklyPoint {
  /** Monday 00:00 (server time) of the week. */
  weekStart: number;
  responses: number;
  activeStudents: number;
  avgScorePct: number;
}

export interface TopicInsight {
  topic: string;
  attempts: number;
  scorePct: number;
  accuracy: number;
  students: number;
  /** Students whose own score in this topic is under 50%. */
  studentsBelow: number;
  /** Later answers minus earlier answers, in points of %. Null without enough history. */
  deltaPct: number | null;
  sessions: number;
  lastAssessedAt: number;
  status: TopicStatus;
}

export interface GroupStat<K extends string> {
  key: K;
  attempts: number;
  scorePct: number;
  accuracy: number;
  avgLatencyMs: number;
}

export interface QuestionInsight {
  questionId: string;
  prompt: string;
  topic: string;
  type: QuestionType;
  difficulty: Difficulty;
  attempts: number;
  scorePct: number;
}

/** An MCQ / True-False distractor that a large share of the class picked. */
export interface Misconception {
  questionId: string;
  prompt: string;
  topic: string;
  correctOption: string;
  wrongOption: string;
  /** Share of answers that picked `wrongOption`. */
  wrongShare: number;
  attempts: number;
}

export interface StudentPoint {
  studentId: string;
  name: string;
  /** Average share of the question timer used (0 = instant, 1 = the whole timer). */
  speed: number;
  scorePct: number;
  answered: number;
  pattern: LearningPattern;
}

export interface StudentInsight {
  studentId: string;
  name: string;
  studentCode?: string;
  sessionsAttended: number;
  /** Sessions held in their subjects since they first took part. */
  sessionsExpected: number;
  attendanceRate: number;
  /** Delivered questions they answered, in the sessions they attended. */
  completionRate: number;
  answered: number;
  scorePct: number;
  /** Weighted towards recent sessions. */
  recentPct: number;
  /** Points above (+) or below (−) the class average in recent sessions. */
  vsClass: number;
  /**
   * Change per session in their standing against the class average, in points.
   * Measured against the class rather than as raw scores, so one hard test that
   * pulls everybody down does not read as every student declining.
   */
  slope: number;
  predictedNextPct: number;
  trend: TrendDirection;
  risk: { score: number; level: RiskLevel };
  /** How much history the prediction rests on. */
  confidence: 'low' | 'medium' | 'high';
  reasons: string[];
  action: string;
  weakTopics: { topic: string; scorePct: number }[];
  strongTopics: { topic: string; scorePct: number }[];
  history: { examId: string; at: number; pct: number }[];
  pattern: LearningPattern | null;
  lastActiveAt: number;
}

export interface Recommendation {
  priority: 'high' | 'medium' | 'low';
  kind: 'topic' | 'trend' | 'students' | 'misconception' | 'format' | 'difficulty' | 'participation' | 'stale';
  title: string;
  detail: string;
  /** Student ids the recommendation is about, when it names students. */
  studentIds?: string[];
}

export interface InsightsReport {
  generatedAt: number;
  rangeDays: number | null;
  subject: string | null;
  /** Every subject the faculty member has sessions in, for the filter. */
  subjects: string[];
  summary: {
    sessions: number;
    students: number;
    responses: number;
    avgScorePct: number;
    /** Change per session in the class average, in points of %. */
    scoreSlope: number;
    trend: TrendDirection;
    /** Projected class average for the next session. Null with fewer than 2 sessions. */
    projectedNextPct: number | null;
    atRisk: { high: number; medium: number };
    attendanceRate: number;
    completionRate: number;
  };
  sessions: SessionTrendPoint[];
  weekly: WeeklyPoint[];
  topics: TopicInsight[];
  types: GroupStat<QuestionType>[];
  difficulty: GroupStat<Difficulty>[];
  hardestQuestions: QuestionInsight[];
  misconceptions: Misconception[];
  speedAccuracy: StudentPoint[];
  students: StudentInsight[];
  heatmap: { topics: string[]; rows: { studentId: string; name: string; cells: (number | null)[] }[] };
  recommendations: Recommendation[];
}
