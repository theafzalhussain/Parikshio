'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  BrainCircuit,
  CalendarDays,
  ChevronDown,
  Crosshair,
  Download,
  Lightbulb,
  Minus,
  RefreshCw,
  ShieldAlert,
  Target,
  TrendingDown,
  TrendingUp,
  Users
} from 'lucide-react';
import { AdminShell } from '@/components/AdminShell';
import { BarChart, HBar, SpeedScoreScatter, Sparkline, TrendChart, accuracyColor, chartColors } from '@/components/charts/Charts';
import { Badge, EmptyState, Panel, SectionHead, Stat } from '@/components/ui/Panel';
import { Button, IconButton, LinkButton } from '@/components/ui/Button';
import { SegmentedControl, Select } from '@/components/ui/Field';
import { Avatar, Loading, TypePill, typeLabel } from '@/components/ui/Pills';
import { useToast } from '@/components/ui/Toast';
import { api, cx, fmtMs } from '@/lib/api';
import type {
  InsightsReport,
  LearningPattern,
  Recommendation,
  RiskLevel,
  StudentInsight,
  TopicInsight,
  TrendDirection
} from '@shared/insights';

type Range = '30' | '90' | '365' | 'all';

const RANGE_OPTIONS: { value: Range; label: string }[] = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'all', label: 'All time' }
];

const RISK_TONE: Record<RiskLevel, 'ember' | 'amber' | 'mint'> = { high: 'ember', medium: 'amber', low: 'mint' };
const PRIORITY_TONE: Record<Recommendation['priority'], 'ember' | 'amber' | 'neutral'> = {
  high: 'ember',
  medium: 'amber',
  low: 'neutral'
};
const PATTERN_META: Record<LearningPattern, { label: string; color: string; note: string }> = {
  rushing: { label: 'Rushing', color: chartColors.amber, note: 'fast answers, low marks: likely guessing' },
  struggling: { label: 'Struggling', color: chartColors.ember, note: 'uses the timer and still loses marks' },
  fluent: { label: 'Fluent', color: chartColors.mint, note: 'quick and accurate' },
  steady: { label: 'Steady', color: chartColors.royal, note: 'no strong speed pattern' }
};

function dateLabel(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function TrendBadge({ trend, slope }: { trend: TrendDirection; slope: number }) {
  if (trend === 'insufficient') return <Badge tone="neutral">not enough history</Badge>;
  if (trend === 'improving')
    return (
      <Badge tone="mint">
        <TrendingUp className="h-3 w-3" /> +{Math.abs(slope)} / session
      </Badge>
    );
  if (trend === 'declining')
    return (
      <Badge tone="ember">
        <TrendingDown className="h-3 w-3" /> −{Math.abs(slope)} / session
      </Badge>
    );
  return (
    <Badge tone="neutral">
      <Minus className="h-3 w-3" /> steady
    </Badge>
  );
}

function heatColor(pct: number | null): string {
  if (pct === null) return 'transparent';
  const base = pct >= 70 ? '83,207,162' : pct >= 50 ? '245,181,68' : '240,102,86';
  const alpha = 0.18 + (pct >= 70 ? (pct - 70) / 30 : pct >= 50 ? (70 - pct) / 20 : (50 - pct) / 50) * 0.42;
  return `rgba(${base},${alpha.toFixed(2)})`;
}

export default function InsightsPage() {
  const { push } = useToast();
  const [range, setRange] = useState<Range>('90');
  const [subject, setSubject] = useState('');
  const [data, setData] = useState<InsightsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [riskFilter, setRiskFilter] = useState<'all' | RiskLevel>('all');
  const [showAllStudents, setShowAllStudents] = useState(false);
  const [showAllTopics, setShowAllTopics] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    const query = new URLSearchParams({ days: range, ...(subject ? { subject } : {}) });
    api<{ insights: InsightsReport }>(`/admin/insights?${query.toString()}`)
      .then((res) => {
        setData(res.insights);
        setError(null);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
  }, [range, subject]);

  useEffect(() => {
    load();
  }, [load]);

  const students = useMemo(
    () => (data?.students ?? []).filter((s) => riskFilter === 'all' || s.risk.level === riskFilter),
    [data, riskFilter]
  );

  function exportCsv() {
    if (!data) return;
    const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [
      ['Student', 'Student ID', 'Risk', 'Risk score', 'Predicted next %', 'Overall %', 'Trend per session', 'Sessions attended', 'Sessions expected', 'Completion %', 'Weak topics', 'Reasons', 'Suggested action'],
      ...data.students.map((s) => [
        s.name,
        s.studentCode ?? '',
        s.risk.level,
        s.risk.score,
        s.predictedNextPct,
        s.scorePct,
        s.slope,
        s.sessionsAttended,
        s.sessionsExpected,
        Math.round(s.completionRate * 100),
        s.weakTopics.map((w) => `${w.topic} (${Math.round(w.scorePct)}%)`).join('; '),
        s.reasons.join('; '),
        s.action
      ])
    ];
    const csv = rows.map((r) => r.map(cell).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `parikshio-student-watchlist-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    push({ kind: 'success', title: 'Watchlist exported', body: `${data.students.length} students with risk, reasons and actions.` });
  }

  const empty = data && data.summary.sessions === 0;

  return (
    <AdminShell
      title="Advanced analytics"
      subtitle="Trends across sessions, learning gaps and early warnings for students who need help"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <LinkButton href="/admin" variant="ghost" size="sm" className="max-sm:hidden">
            Overview
          </LinkButton>
          <Button size="sm" variant="secondary" onClick={exportCsv} disabled={!data || !data.students.length}>
            <Download className="h-3.5 w-3.5" /> Export watchlist
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        {/* filters */}
        <Panel className="flex flex-wrap items-center gap-2.5 p-3">
          <span className="flex items-center gap-2 px-1 text-[12.5px] text-white/55">
            <CalendarDays className="h-3.5 w-3.5" /> Period
          </span>
          <SegmentedControl value={range} onChange={setRange} options={RANGE_OPTIONS} />
          <div className="min-w-[200px] flex-1 sm:max-w-xs">
            <Select value={subject} onChange={(e) => setSubject(e.target.value)} aria-label="Filter by subject">
              <option value="">All subjects</option>
              {(data?.subjects ?? []).map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          </div>
          <IconButton onClick={load} aria-label="Refresh" title="Refresh" className="ml-auto">
            <RefreshCw className={cx('h-4 w-4', loading && 'animate-spin')} />
          </IconButton>
        </Panel>

        {!data ? (
          <Panel className="p-6">{error ? <p className="text-[14px] text-ember-400">{error}</p> : <Loading label="Analysing assessment history" />}</Panel>
        ) : empty ? (
          <EmptyState
            icon={<BrainCircuit className="h-5 w-5" />}
            title="No graded answers in this period"
            body="Insights appear once your sessions have graded answers. Try a longer period, another subject, or run a session first."
            action={
              range !== 'all' ? (
                <Button size="sm" variant="secondary" onClick={() => setRange('all')}>
                  Show all time
                </Button>
              ) : (
                <LinkButton href="/admin/exams" size="sm" variant="secondary">
                  Open live sessions
                </LinkButton>
              )
            }
          />
        ) : (
          <Report data={data} students={students} riskFilter={riskFilter} onRiskFilter={setRiskFilter} showAllStudents={showAllStudents} onShowAllStudents={setShowAllStudents} showAllTopics={showAllTopics} onShowAllTopics={setShowAllTopics} />
        )}
      </div>
    </AdminShell>
  );
}

function Report({
  data,
  students,
  riskFilter,
  onRiskFilter,
  showAllStudents,
  onShowAllStudents,
  showAllTopics,
  onShowAllTopics
}: {
  data: InsightsReport;
  students: StudentInsight[];
  riskFilter: 'all' | RiskLevel;
  onRiskFilter: (v: 'all' | RiskLevel) => void;
  showAllStudents: boolean;
  onShowAllStudents: (v: boolean) => void;
  showAllTopics: boolean;
  onShowAllTopics: (v: boolean) => void;
}) {
  const { summary } = data;
  const lastSession = data.sessions[data.sessions.length - 1];
  const visibleStudents = showAllStudents ? students : students.slice(0, 8);
  const visibleTopics = showAllTopics ? data.topics : data.topics.slice(0, 8);
  const patternCounts = data.speedAccuracy.reduce<Record<LearningPattern, number>>(
    (acc, p) => ({ ...acc, [p.pattern]: acc[p.pattern] + (p.answered >= 4 ? 1 : 0) }),
    { rushing: 0, struggling: 0, fluent: 0, steady: 0 }
  );

  return (
    <div className="space-y-5">
      {/* headline numbers */}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <Stat
          label="Class average"
          value={`${Math.round(summary.avgScorePct)}%`}
          hint={`${summary.sessions} session${summary.sessions === 1 ? '' : 's'} · ${summary.students} students`}
          tone="gold"
          icon={<Target className="h-3.5 w-3.5" />}
        />
        <Stat
          label="Trend"
          value={
            summary.trend === 'insufficient' ? '—' : `${summary.scoreSlope > 0 ? '+' : ''}${summary.scoreSlope}`
          }
          hint={summary.trend === 'insufficient' ? 'needs 3 sessions' : `points per session · ${summary.trend}`}
          tone={summary.trend === 'declining' ? 'ember' : summary.trend === 'improving' ? 'mint' : 'royal'}
          icon={summary.trend === 'declining' ? <TrendingDown className="h-3.5 w-3.5" /> : <TrendingUp className="h-3.5 w-3.5" />}
        />
        <Stat
          label="Next session"
          value={summary.projectedNextPct === null ? '—' : `${Math.round(summary.projectedNextPct)}%`}
          hint={summary.projectedNextPct === null ? 'needs 2 sessions' : 'projected class average'}
          tone="sky"
          icon={<Crosshair className="h-3.5 w-3.5" />}
        />
        <Stat
          label="At risk"
          value={summary.atRisk.high + summary.atRisk.medium}
          hint={`${summary.atRisk.high} high · ${summary.atRisk.medium} medium`}
          tone={summary.atRisk.high ? 'ember' : 'amber'}
          icon={<ShieldAlert className="h-3.5 w-3.5" />}
        />
        <Stat
          label="Attendance"
          value={`${Math.round(summary.attendanceRate * 100)}%`}
          hint={`${Math.round(summary.completionRate * 100)}% of delivered questions answered`}
          tone="mint"
          icon={<Users className="h-3.5 w-3.5" />}
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.45fr_1fr] [&>*]:min-w-0">
        {/* trend */}
        <Panel className="p-5">
          <SectionHead
            eyebrow="History"
            title="Performance trend"
            sub="Class average per session, oldest to newest. The dashed point is the projection for the next session."
            action={<TrendBadge trend={summary.trend} slope={summary.scoreSlope} />}
          />
          <div className="mt-5">
            <TrendChart
              points={data.sessions.map((s) => ({ label: dateLabel(s.at), value: Math.round(s.avgScorePct), hint: s.title }))}
              projected={summary.projectedNextPct === null ? null : Math.round(summary.projectedNextPct)}
              height={190}
            />
          </div>
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <div>
              <p className="eyebrow mb-2">Participants per session</p>
              <BarChart
                height={90}
                accent={chartColors.royal}
                data={data.sessions.slice(-8).map((s) => ({ label: dateLabel(s.at), value: s.participants, hint: `${s.participants}` }))}
              />
            </div>
            <div>
              <p className="eyebrow mb-2">Answers per week</p>
              <BarChart
                height={90}
                accent={chartColors.mint}
                data={data.weekly.slice(-8).map((w) => ({ label: dateLabel(w.weekStart), value: w.responses, hint: `${w.responses} · ${Math.round(w.avgScorePct)}%` }))}
              />
            </div>
          </div>
          {lastSession && (
            <p className="mt-4 text-[12.5px] text-white/50">
              Latest:{' '}
              <Link href={`/admin/analytics/${lastSession.examId}`} className="text-white/75 underline-offset-2 hover:underline">
                {lastSession.title}
              </Link>{' '}
              · {Math.round(lastSession.avgScorePct)}% average · {lastSession.participants} students · {lastSession.completion}% completion
            </p>
          )}
        </Panel>

        {/* recommendations */}
        <Panel className="p-5">
          <SectionHead eyebrow="Act on it" title="Recommended interventions" />
          <div className="mt-4 space-y-2.5">
            {data.recommendations.length === 0 && (
              <p className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-4 text-[13px] text-white/55">
                Nothing urgent. Scores, attendance and topics are all within normal ranges for this period.
              </p>
            )}
            {data.recommendations.map((rec, i) => (
              <div key={i} className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5">
                <div className="flex items-start gap-2.5">
                  <Lightbulb
                    className={cx(
                      'mt-0.5 h-4 w-4 shrink-0',
                      rec.priority === 'high' ? 'text-ember-300' : rec.priority === 'medium' ? 'text-amber-300' : 'text-white/45'
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[13.5px] font-medium text-white">{rec.title}</p>
                      <Badge tone={PRIORITY_TONE[rec.priority]}>{rec.priority}</Badge>
                    </div>
                    <p className="mt-1 text-[12.5px] leading-relaxed text-white/60">{rec.detail}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      {/* watchlist */}
      <Panel className="p-5">
        <SectionHead
          eyebrow="Predictive"
          title="Student watchlist"
          sub="Ranked by risk of a poor next result, from their standing against the class, its trend, attendance and unanswered questions."
          action={
            <SegmentedControl
              value={riskFilter}
              onChange={onRiskFilter}
              options={[
                { value: 'all', label: `All (${data.students.length})` },
                { value: 'high', label: `High (${summary.atRisk.high})` },
                { value: 'medium', label: `Medium (${summary.atRisk.medium})` },
                { value: 'low', label: 'Low' }
              ]}
            />
          }
        />
        <div className="mt-4 space-y-2">
          {visibleStudents.length === 0 && <p className="py-6 text-center text-[13px] text-white/45">No students in this group.</p>}
          {visibleStudents.map((s) => (
            <StudentRow key={s.studentId} s={s} />
          ))}
        </div>
        {students.length > 8 && (
          <button
            type="button"
            onClick={() => onShowAllStudents(!showAllStudents)}
            className="focus-ring mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] py-2 text-[13px] text-white/60 transition hover:text-white"
          >
            {showAllStudents ? 'Show fewer' : `Show all ${students.length}`}
            <ChevronDown className={cx('h-3.5 w-3.5 transition', showAllStudents && 'rotate-180')} />
          </button>
        )}
        <details className="mt-4 rounded-xl border border-white/[0.07] bg-white/[0.015] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-white/55">
          <summary className="cursor-pointer text-white/70">How the prediction works</summary>
          <p className="mt-2">
            Each session gives a student a score: marks earned over the marks of every question delivered in it (unanswered questions
            count as zero; answers still waiting for grading are left out). Students are then compared with the class in each session,
            so one hard paper that lowers everyone&apos;s marks is not read as everyone slipping. The next score is the class&apos;s
            projected average, plus where the student usually stands against the class (recent sessions count more), plus their drift
            from session to session. With only one or two sessions the projection stays close to the class average. Risk adds up the
            projected score, falling behind, missed sessions and unanswered questions. It is a prompt to look closer, not a verdict.
          </p>
        </details>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-[1.25fr_1fr] [&>*]:min-w-0">
        {/* topics */}
        <Panel className="p-5">
          <SectionHead
            eyebrow="Learning gaps"
            title="Topic mastery"
            sub="Weakest first. The arrow compares later answers with earlier ones."
            action={
              <div className="flex gap-1.5">
                <Badge tone="ember">{data.topics.filter((t) => t.status === 'gap').length} gaps</Badge>
                <Badge tone="amber">{data.topics.filter((t) => t.status === 'watch').length} to watch</Badge>
              </div>
            }
          />
          <div className="mt-4 space-y-3">
            {visibleTopics.map((t) => (
              <TopicRow key={t.topic} t={t} />
            ))}
          </div>
          {data.topics.length > 8 && (
            <button
              type="button"
              onClick={() => onShowAllTopics(!showAllTopics)}
              className="focus-ring mt-3 text-[12.5px] text-white/55 transition hover:text-white"
            >
              {showAllTopics ? 'Show fewer topics' : `Show all ${data.topics.length} topics`}
            </button>
          )}
        </Panel>

        {/* formats + difficulty */}
        <div className="space-y-4">
          <Panel className="p-5">
            <p className="eyebrow">Question formats</p>
            <div className="mt-3 space-y-3">
              {data.types.map((t) => (
                <div key={t.key}>
                  <HBar label={`${typeLabel(t.key)} · ${t.attempts} answers`} value={Math.round(t.scorePct)} max={100} suffix="%" accent={accuracyColor(t.scorePct)} />
                  <p className="mt-1 text-[11px] text-white/40">avg time {fmtMs(t.avgLatencyMs)}</p>
                </div>
              ))}
            </div>
          </Panel>
          <Panel className="p-5">
            <p className="eyebrow">Difficulty calibration</p>
            <div className="mt-3 space-y-3">
              {data.difficulty.map((d) => (
                <HBar
                  key={d.key}
                  label={`${d.key[0].toUpperCase()}${d.key.slice(1)} · ${d.attempts} answers`}
                  value={Math.round(d.scorePct)}
                  max={100}
                  suffix="%"
                  accent={accuracyColor(d.scorePct)}
                />
              ))}
            </div>
            <p className="mt-3 text-[11.5px] leading-relaxed text-white/40">Easy questions should score highest and hard ones lowest.</p>
          </Panel>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-2 [&>*]:min-w-0">
        {/* patterns */}
        <Panel className="p-5">
          <SectionHead eyebrow="Learning patterns" title="Speed against score" sub="Each dot is a student. Hover for the name." />
          <div className="mt-4">
            <SpeedScoreScatter
              points={data.speedAccuracy.map((p) => ({
                id: p.studentId,
                label: p.name,
                x: p.speed,
                y: p.scorePct,
                color: PATTERN_META[p.pattern].color
              }))}
            />
          </div>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {(Object.keys(PATTERN_META) as LearningPattern[]).map((p) => (
              <div key={p} className="flex items-start gap-2 rounded-xl border border-white/[0.06] bg-white/[0.015] px-3 py-2">
                <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full" style={{ background: PATTERN_META[p].color }} />
                <div className="min-w-0">
                  <p className="text-[12.5px] text-white/80">
                    {PATTERN_META[p].label} <span className="num text-white/50">· {patternCounts[p]}</span>
                  </p>
                  <p className="text-[11.5px] text-white/45">{PATTERN_META[p].note}</p>
                </div>
              </div>
            ))}
          </div>
        </Panel>

        {/* hardest questions + misconceptions */}
        <Panel className="p-5">
          <SectionHead eyebrow="Diagnostics" title="Most-missed questions" />
          <div className="mt-3 space-y-2">
            {data.hardestQuestions.length === 0 && (
              <p className="py-4 text-center text-[13px] text-white/45">No question is below 60% with three or more answers.</p>
            )}
            {data.hardestQuestions.map((q) => (
              <div key={q.questionId} className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <TypePill type={q.type} />
                  <span className="truncate text-[11.5px] text-white/45">{q.topic}</span>
                  <span className={cx('num ml-auto text-[13.5px] font-semibold', q.scorePct < 40 ? 'text-ember-400' : 'text-amber-300')}>
                    {Math.round(q.scorePct)}%
                  </span>
                </div>
                <p className="mt-1.5 line-clamp-2 text-[13px] leading-relaxed text-white/75">{q.prompt}</p>
                <p className="mt-1 text-[11px] text-white/40">
                  {q.attempts} answers · marked {q.difficulty}
                </p>
              </div>
            ))}
          </div>
          {data.misconceptions.length > 0 && (
            <>
              <p className="eyebrow mb-2 mt-5">Common wrong answers</p>
              <div className="space-y-2">
                {data.misconceptions.map((m) => (
                  <div key={m.questionId} className="rounded-xl border border-amber-400/20 bg-amber-400/[0.05] p-3">
                    <p className="line-clamp-2 text-[12.5px] text-white/70">{m.prompt}</p>
                    <p className="mt-1.5 text-[12.5px] text-white/80">
                      <span className="num font-semibold text-amber-300">{m.wrongShare}%</span> chose “{m.wrongOption}” · correct: “
                      {m.correctOption}”
                    </p>
                  </div>
                ))}
              </div>
            </>
          )}
        </Panel>
      </div>

      {/* heatmap */}
      {data.heatmap.topics.length > 0 && data.heatmap.rows.length > 0 && (
        <Panel className="p-5">
          <SectionHead
            eyebrow="Gaps by student"
            title="Topic heatmap"
            sub="The students most at risk against the most-assessed topics. Empty cells mean the student has no graded answer in that topic."
          />
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[640px] border-separate border-spacing-1 text-[12px]">
              <thead>
                <tr>
                  <th scope="col" className="w-44 px-2 text-left font-medium text-white/50">
                    Student
                  </th>
                  {data.heatmap.topics.map((t) => (
                    <th key={t} scope="col" className="max-w-[110px] truncate px-1 text-center font-medium text-white/50" title={t}>
                      {t}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.heatmap.rows.map((row) => (
                  <tr key={row.studentId}>
                    <th scope="row" className="truncate px-2 py-1 text-left font-normal text-white/75">
                      {row.name}
                    </th>
                    {row.cells.map((c, i) => (
                      <td
                        key={i}
                        className="num rounded-md px-1 py-1.5 text-center text-white/85"
                        style={{ background: heatColor(c) }}
                        title={c === null ? 'no graded answers' : `${c}%`}
                      >
                        {c === null ? <span className="text-white/20">–</span> : Math.round(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <Panel className="flex flex-wrap items-center gap-3 p-4">
        <Activity className="h-4 w-4 text-white/40" />
        <span className="text-[12.5px] text-white/50">
          {summary.responses.toLocaleString()} answers from {summary.sessions} sessions · generated {new Date(data.generatedAt).toLocaleTimeString()}
        </span>
        <LinkButton href="/admin/analytics" variant="ghost" size="sm" className="ml-auto">
          <BarChart3 className="h-3.5 w-3.5" /> Per-session reports
        </LinkButton>
      </Panel>
    </div>
  );
}

function StudentRow({ s }: { s: StudentInsight }) {
  const [open, setOpen] = useState(false);
  const TrendIcon = s.trend === 'improving' ? ArrowUpRight : s.trend === 'declining' ? ArrowDownRight : Minus;
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-3.5">
      <div className="flex flex-wrap items-center gap-3">
        <Avatar name={s.name} size={34} />
        <div className="min-w-[140px] flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-[14px] font-medium text-white">{s.name}</p>
            <Badge tone={RISK_TONE[s.risk.level]}>
              {s.risk.level} risk · {s.risk.score}
            </Badge>
          </div>
          <p className="mt-0.5 truncate text-[11.5px] text-white/45">
            {s.studentCode ? <span className="font-mono">{s.studentCode} · </span> : null}
            {s.sessionsAttended}/{s.sessionsExpected} sessions · {Math.round(s.completionRate * 100)}% answered · {s.confidence} confidence
          </p>
        </div>
        <div className="hidden w-28 sm:block" aria-hidden="true">
          {s.history.length >= 2 ? (
            <Sparkline
              points={s.history.map((h) => h.pct)}
              height={30}
              stroke={s.trend === 'declining' ? chartColors.ember : chartColors.mint}
              fill={s.trend === 'declining' ? 'rgba(240,102,86,0.12)' : chartColors.mintSoft}
            />
          ) : (
            <p className="text-center text-[11px] text-white/30">one session</p>
          )}
        </div>
        <div className="w-24 text-right">
          <p className={cx('num text-[18px] font-semibold leading-none', s.predictedNextPct < 50 ? 'text-ember-300' : s.predictedNextPct < 70 ? 'text-amber-200' : 'text-mint-300')}>
            {Math.round(s.predictedNextPct)}%
          </p>
          <p className="mt-1 flex items-center justify-end gap-1 text-[10.5px] uppercase tracking-[0.1em] text-white/45">
            <TrendIcon className="h-3 w-3" /> next
          </p>
        </div>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Show'} details for ${s.name}`}
          className="focus-ring rounded-lg p-1.5 text-white/40 transition hover:bg-white/[0.06] hover:text-white"
        >
          <ChevronDown className={cx('h-4 w-4 transition', open && 'rotate-180')} />
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {s.reasons.slice(0, open ? undefined : 2).map((r, i) => (
          <span key={i} className="rounded-lg bg-white/[0.04] px-2 py-1 text-[11.5px] text-white/65 ring-1 ring-inset ring-white/[0.06]">
            {r}
          </span>
        ))}
        {!open && s.reasons.length > 2 && <span className="px-1 py-1 text-[11.5px] text-white/40">+{s.reasons.length - 2} more</span>}
      </div>
      <p className="mt-2 text-[12.5px] text-white/70">
        <span className="text-gold-200/80">Suggested:</span> {s.action}
      </p>
      {open && (
        <div className="mt-3 grid gap-3 border-t border-white/[0.06] pt-3 sm:grid-cols-3">
          <div>
            <p className="eyebrow mb-1">Scores</p>
            <p className="text-[12.5px] text-white/70">
              Overall {Math.round(s.scorePct)}% · recent {Math.round(s.recentPct)}% · {s.vsClass > 0 ? '+' : ''}
              {Math.round(s.vsClass)} vs class · trend {s.slope > 0 ? '+' : ''}
              {s.slope}/session
            </p>
          </div>
          <div>
            <p className="eyebrow mb-1">Weak topics</p>
            <p className="text-[12.5px] text-white/70">
              {s.weakTopics.length ? s.weakTopics.map((w) => `${w.topic} ${Math.round(w.scorePct)}%`).join(' · ') : 'None below 50%'}
            </p>
          </div>
          <div>
            <p className="eyebrow mb-1">Strong topics</p>
            <p className="text-[12.5px] text-white/70">
              {s.strongTopics.length ? s.strongTopics.map((w) => `${w.topic} ${Math.round(w.scorePct)}%`).join(' · ') : '—'}
            </p>
          </div>
          <div className="sm:col-span-3">
            <p className="eyebrow mb-1">Session history</p>
            <div className="flex flex-wrap gap-1.5">
              {s.history.map((h) => (
                <Link
                  key={h.examId}
                  href={`/admin/analytics/${h.examId}`}
                  className="num rounded-md px-2 py-1 text-[11.5px] text-white/85 ring-1 ring-inset ring-white/[0.06] transition hover:ring-white/25"
                  style={{ background: heatColor(h.pct) }}
                  title={new Date(h.at).toLocaleString()}
                >
                  {dateLabel(h.at)} · {Math.round(h.pct)}%
                </Link>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function TopicRow({ t }: { t: TopicInsight }) {
  const color = t.status === 'gap' ? chartColors.ember : t.status === 'watch' ? chartColors.amber : chartColors.mint;
  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
        <span className="min-w-0 truncate text-[13.5px] text-white/80">{t.topic}</span>
        <span className="flex items-center gap-2">
          {t.deltaPct !== null && Math.abs(t.deltaPct) >= 3 && (
            <span className={cx('num inline-flex items-center gap-0.5 text-[11.5px]', t.deltaPct > 0 ? 'text-mint-300' : 'text-ember-300')}>
              {t.deltaPct > 0 ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}
              {Math.abs(Math.round(t.deltaPct))}
            </span>
          )}
          <span className="num text-[13px] font-medium text-white/90">{Math.round(t.scorePct)}%</span>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
        <div className="h-full rounded-full transition-all duration-700" style={{ width: `${Math.max(2, t.scorePct)}%`, background: `linear-gradient(90deg, ${color}55, ${color})` }} />
      </div>
      <p className="mt-1 text-[11px] text-white/40">
        {t.attempts} answers · {t.sessions} session{t.sessions === 1 ? '' : 's'} · {t.studentsBelow} of {t.students} students below 50% · last {dateLabel(t.lastAssessedAt)}
      </p>
    </div>
  );
}
