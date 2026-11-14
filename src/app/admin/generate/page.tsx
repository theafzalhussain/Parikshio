'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  Equal,
  FileUp,
  GraduationCap,
  ListChecks,
  PenLine,
  Printer,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  TriangleAlert,
  Type,
  X
} from 'lucide-react';
import { AdminShell } from '@/components/AdminShell';
import { Badge, EmptyState, Panel, SectionHead } from '@/components/ui/Panel';
import { Button, LinkButton } from '@/components/ui/Button';
import { GroupLabel, Input, Label, SegmentedControl, TextArea, Toggle } from '@/components/ui/Field';
import { TypePill } from '@/components/ui/Pills';
import { useToast } from '@/components/ui/Toast';
import { api, ApiError, cx } from '@/lib/api';
import { printPaper } from '@/lib/printPaper';
import {
  GEN_DEFAULTS,
  GEN_LIMITS,
  GEN_TYPES,
  GEN_TYPE_LABEL,
  blueprintFor,
  blueprintTotals,
  courseLevel,
  parseGenRequest,
  type CourseLevel,
  type GenDifficulty,
  type GenQuestionType,
  type GeneratedPaperDraft,
  type GeneratedQuestion
} from '@shared/paperGen';
import type { GradingStatus, Paper } from '@shared/types';

const DRAFT_KEY = 'axiom.paperDraft';

const TYPE_META: Record<GenQuestionType, { icon: typeof ListChecks; hint: string }> = {
  mcq: { icon: ListChecks, hint: 'Four options, one correct' },
  truefalse: { icon: Equal, hint: 'A statement to judge' },
  fill: { icon: Type, hint: 'One blank per sentence' },
  short: { icon: PenLine, hint: '2–4 sentence answers' },
  long: { icon: BookOpen, hint: 'Explain, derive or analyse' }
};

const LEVEL_LABEL: Record<CourseLevel, string> = {
  primary: 'primary school',
  middle: 'middle school',
  secondary: 'secondary school',
  senior: 'senior secondary',
  college: 'college / university'
};

const DIFFICULTY_LABEL: Record<GenDifficulty, string> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
  mixed: 'Mixed'
};

const COURSE_SUGGESTIONS = [
  ...Array.from({ length: 12 }, (_, i) => `Class ${i + 1}`),
  'B.Tech CSE · Semester 3',
  'B.Sc Physics · Year 1',
  'B.Com · Year 2',
  'BBA · Semester 2',
  'MBA · Semester 1',
  'JEE / NEET preparation'
];

interface FormState {
  topic: string;
  course: string;
  difficulty: GenDifficulty;
  types: Record<GenQuestionType, boolean>;
  counts: Record<GenQuestionType, string>;
  auto: boolean;
  notes: string;
}

const initialForm: FormState = {
  topic: '',
  course: '',
  difficulty: 'medium',
  types: { mcq: true, truefalse: false, fill: true, short: true, long: true },
  counts: { mcq: '10', truefalse: '5', fill: '5', short: '5', long: '2' },
  auto: false,
  notes: ''
};

interface SavedState {
  form: FormState;
  draft: GeneratedPaperDraft | null;
  title: string;
}

function requestBody(form: FormState) {
  const types = GEN_TYPES.filter((t) => form.types[t]);
  const counts: Partial<Record<GenQuestionType, number | string>> = {};
  for (const t of types) counts[t] = form.counts[t] === '' ? '' : Number(form.counts[t]);
  return { topic: form.topic, course: form.course, difficulty: form.difficulty, types, counts, auto: form.auto, notes: form.notes };
}

export default function PaperGeneratorPage() {
  const router = useRouter();
  const { push } = useToast();
  const [form, setForm] = useState<FormState>(initialForm);
  const [aiOn, setAiOn] = useState<boolean | null>(null);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<GeneratedPaperDraft | null>(null);
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [withKey, setWithKey] = useState(false);
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    api<{ grading: GradingStatus }>('/grading/status')
      .then((res) => setAiOn(res.grading.ai.enabled))
      .catch(() => setAiOn(false));
    // A draft survives a reload or a detour to another page in this tab.
    try {
      const raw = window.sessionStorage.getItem(DRAFT_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as SavedState;
        if (saved?.form) {
          // Merged field by field, so a draft saved before a type existed still loads.
          setForm({
            ...initialForm,
            ...saved.form,
            types: { ...initialForm.types, ...saved.form.types },
            counts: { ...initialForm.counts, ...saved.form.counts }
          });
        }
        if (saved?.draft) {
          setDraft(saved.draft);
          setTitle(saved.title || saved.draft.title);
        }
      }
    } catch {
      /* a corrupt entry is simply ignored */
    }
    setRestored(true);
  }, []);

  useEffect(() => {
    if (!restored) return;
    try {
      window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ form, draft, title } satisfies SavedState));
    } catch {
      /* storage full or disabled: the draft just isn't kept */
    }
  }, [form, draft, title, restored]);

  const body = requestBody(form);
  const blueprint = useMemo(
    () =>
      blueprintFor({
        types: body.types,
        counts: Object.fromEntries(Object.entries(body.counts).map(([k, v]) => [k, Number(v) || 0])),
        auto: form.auto,
        difficulty: form.difficulty,
        course: form.course
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [form]
  );
  const totals = blueprintTotals(blueprint);
  const level = courseLevel(form.course);

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
    setError(null);
  }

  function toggleType(type: GenQuestionType) {
    setForm((f) => ({ ...f, types: { ...f.types, [type]: !f.types[type] } }));
    setError(null);
  }

  function setCount(type: GenQuestionType, value: string) {
    if (value !== '' && !/^\d{1,2}$/.test(value)) return;
    setForm((f) => ({ ...f, counts: { ...f.counts, [type]: value } }));
    setError(null);
  }

  function toggleAuto(next: boolean) {
    // Turning Auto off starts from the counts Auto had chosen, so nothing jumps.
    setForm((f) => {
      if (next) return { ...f, auto: true };
      const counts = { ...f.counts };
      for (const t of GEN_TYPES) if (f.types[t] && blueprint[t] > 0) counts[t] = String(blueprint[t]);
      return { ...f, auto: false, counts };
    });
    setError(null);
  }

  async function generate() {
    const check = parseGenRequest(body);
    if ('error' in check) {
      setError(check.error);
      return;
    }
    setGenerating(true);
    setError(null);
    try {
      const res = await api<{ draft: GeneratedPaperDraft }>('/papers/generate', { method: 'POST', body });
      setDraft(res.draft);
      setTitle(res.draft.title);
      push({
        kind: res.draft.warnings.length ? 'warn' : 'success',
        title: `${res.draft.questions.length} questions ready for review`,
        body: res.draft.warnings.length ? 'Some parts need a look — see the notes above the paper.' : 'Check them, remove any you do not want, then save.'
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not generate the paper. Try again.');
    } finally {
      setGenerating(false);
    }
  }

  function removeQuestion(q: GeneratedQuestion) {
    setDraft((d) => (d ? { ...d, questions: d.questions.filter((x) => x.draftId !== q.draftId) } : d));
  }

  function discard() {
    setDraft(null);
    setTitle('');
  }

  async function save() {
    if (!draft || !draft.questions.length) return;
    setSaving(true);
    try {
      const res = await api<{ paper: Paper }>('/papers/generate/save', {
        method: 'POST',
        body: {
          title: title.trim() || draft.title,
          topic: draft.topic,
          course: draft.course,
          difficulty: draft.difficulty,
          model: draft.model,
          questions: draft.questions.map(({ draftId: _id, ...q }) => q)
        }
      });
      push({ kind: 'success', title: 'Paper saved to your question bank', body: 'Set timers, push questions or publish it as a session.' });
      setDraft(null);
      setTitle('');
      window.sessionStorage.removeItem(DRAFT_KEY);
      router.push(`/admin/papers/${res.paper.id}`);
    } catch (err) {
      push({ kind: 'error', title: 'Could not save the paper', body: err instanceof ApiError ? err.message : 'Try again' });
    } finally {
      setSaving(false);
    }
  }

  function print() {
    if (!draft) return;
    const ok = printPaper(
      { title: title.trim() || draft.title, topic: draft.topic, course: draft.course, questions: draft.questions },
      withKey
    );
    if (!ok) push({ kind: 'warn', title: 'Pop-up blocked', body: 'Allow pop-ups for this site to print the paper.' });
  }

  const draftMarks = draft ? draft.questions.reduce((sum, q) => sum + q.points, 0) : 0;

  return (
    <AdminShell
      title="AI paper generator"
      subtitle="Write a complete question paper for any topic and class, review it, then save it to your question bank"
      action={
        <LinkButton href="/admin/papers" variant="secondary" size="sm">
          <FileUp className="h-3.5 w-3.5" /> Question papers
        </LinkButton>
      }
    >
      <div className="grid gap-5 xl:grid-cols-[420px_1fr] [&>*]:min-w-0">
        {/* ── form ── */}
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void generate();
          }}
          noValidate
        >
          {aiOn === false && (
            <div role="alert" className="flex gap-2.5 rounded-2xl border border-amber-400/30 bg-amber-400/[0.07] p-3.5 text-[13px] leading-relaxed text-amber-100">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <span>The AI generator needs Gemini. Set GEMINI_API_KEY on the server to turn it on.</span>
            </div>
          )}

          <Panel className="space-y-4 p-5">
            <SectionHead eyebrow="Step 1" title="Paper details" />
            <div>
              <Label htmlFor="gen-topic" hint="required">
                Topic / Subject
              </Label>
              <Input
                id="gen-topic"
                value={form.topic}
                onChange={(e) => update('topic', e.target.value)}
                placeholder="e.g. Photosynthesis, Newton's laws of motion"
                maxLength={GEN_LIMITS.topicChars}
                autoComplete="off"
              />
            </div>
            <div>
              <Label htmlFor="gen-course" hint="required">
                Class / Course
              </Label>
              <Input
                id="gen-course"
                value={form.course}
                onChange={(e) => update('course', e.target.value)}
                placeholder="e.g. Class 10, B.Tech CSE · Semester 3"
                maxLength={GEN_LIMITS.courseChars}
                list="gen-course-options"
                autoComplete="off"
              />
              <datalist id="gen-course-options">
                {COURSE_SUGGESTIONS.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </div>
            <div>
              <GroupLabel id="gen-difficulty">Difficulty level</GroupLabel>
              <div role="group" aria-labelledby="gen-difficulty">
                <SegmentedControl
                  value={form.difficulty}
                  onChange={(v) => update('difficulty', v)}
                  options={(['easy', 'medium', 'hard', 'mixed'] as GenDifficulty[]).map((d) => ({ value: d, label: DIFFICULTY_LABEL[d] }))}
                />
              </div>
            </div>
          </Panel>

          <Panel className="space-y-3 p-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <SectionHead eyebrow="Step 2" title="Question types" />
              <Toggle checked={form.auto} onChange={toggleAuto} label="Auto count" />
            </div>
            <p className="text-[12.5px] leading-relaxed text-white/50">
              {form.auto
                ? `Auto picks a balanced paper for ${LEVEL_LABEL[level]} at ${DIFFICULTY_LABEL[form.difficulty].toLowerCase()} difficulty, using the types you tick.`
                : `Tick the types you want and set how many of each (up to ${GEN_LIMITS.perType} per type, ${GEN_LIMITS.total} in total).`}
            </p>
            <div role="group" aria-label="Question types and counts" className="space-y-2">
              {GEN_TYPES.map((type) => {
                const Icon = TYPE_META[type].icon;
                const checked = form.types[type];
                const inputId = `gen-count-${type}`;
                return (
                  <div
                    key={type}
                    className={cx(
                      'flex items-center gap-3 rounded-xl border px-3 py-2.5 transition',
                      checked ? 'border-royal-400/30 bg-royal-500/[0.06]' : 'border-white/[0.07] bg-white/[0.015]'
                    )}
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                      <input
                        type="checkbox"
                        className="h-4 w-4 shrink-0 cursor-pointer accent-[#DFB873]"
                        checked={checked}
                        onChange={() => toggleType(type)}
                      />
                      <Icon className={cx('h-4 w-4 shrink-0', checked ? 'text-royal-200' : 'text-white/35')} />
                      <span className="min-w-0">
                        <span className={cx('block text-[13.5px] font-medium', checked ? 'text-white' : 'text-white/55')}>
                          {GEN_TYPE_LABEL[type]}
                        </span>
                        <span className="block truncate text-[11.5px] text-white/45">
                          {TYPE_META[type].hint} · {GEN_DEFAULTS[type].points} mark{GEN_DEFAULTS[type].points === 1 ? '' : 's'} each
                        </span>
                      </span>
                    </label>
                    <label htmlFor={inputId} className="sr-only">
                      Number of {GEN_TYPE_LABEL[type]} questions
                    </label>
                    <Input
                      id={inputId}
                      type="text"
                      inputMode="numeric"
                      className="!h-9 w-[68px] shrink-0 !py-1.5 text-center num"
                      value={!checked ? '0' : form.auto ? String(blueprint[type]) : form.counts[type]}
                      onChange={(e) => setCount(type, e.target.value.trim())}
                      disabled={!checked || form.auto}
                      aria-describedby={form.auto ? 'gen-auto-note' : undefined}
                    />
                  </div>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[12.5px]">
              <span id="gen-auto-note" className="text-white/55">
                {form.auto ? 'Counts chosen automatically' : 'Your counts'}
              </span>
              <span className="num text-white/85">
                {totals.questions} questions · {totals.marks} marks · ~{totals.minutes} min
              </span>
            </div>
          </Panel>

          <Panel className="space-y-2 p-5">
            <Label htmlFor="gen-notes" hint={`${form.notes.length}/${GEN_LIMITS.notesChars}`}>
              Focus or instructions (optional)
            </Label>
            <TextArea
              id="gen-notes"
              rows={3}
              value={form.notes}
              onChange={(e) => update('notes', e.target.value.slice(0, GEN_LIMITS.notesChars))}
              placeholder="e.g. Chapter 6 of NCERT only; include two numerical problems; avoid the Calvin cycle"
            />
          </Panel>

          {error && (
            <p role="alert" className="rounded-xl border border-ember-500/30 bg-ember-500/[0.08] px-3.5 py-2.5 text-[13px] text-ember-200">
              {error}
            </p>
          )}

          <Button type="submit" variant="gold" size="lg" className="w-full" loading={generating} disabled={aiOn === false}>
            <Sparkles className="h-4 w-4" />
            {generating ? 'Writing questions…' : draft ? 'Generate a new paper' : 'Generate paper'}
          </Button>
          {generating && (
            <p className="text-center text-[12px] text-white/45" aria-live="polite">
              Each question type is written and checked separately. This usually takes 20–60 seconds.
            </p>
          )}
        </form>

        {/* ── preview ── */}
        <div className="min-w-0">
          {generating && !draft ? (
            <Panel className="p-6">
              <div className="flex items-center gap-3">
                <span className="grid h-10 w-10 place-items-center rounded-2xl bg-gold-400/[0.1] ring-1 ring-inset ring-gold-300/25">
                  <Sparkles className="h-5 w-5 animate-pulse text-gold-300" />
                </span>
                <div>
                  <p className="text-[15px] font-medium text-white">Writing your paper</p>
                  <p className="text-[13px] text-white/55">
                    {totals.questions} questions on {form.topic || 'your topic'} for {form.course || 'your class'}
                  </p>
                </div>
              </div>
              <div className="mt-6 space-y-3" aria-hidden="true">
                {Array.from({ length: 5 }, (_, i) => (
                  <div key={i} className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4">
                    <div className="h-3 w-24 animate-pulse rounded bg-white/[0.08]" />
                    <div className="mt-3 h-3 w-full animate-pulse rounded bg-white/[0.06]" />
                    <div className="mt-2 h-3 w-2/3 animate-pulse rounded bg-white/[0.06]" />
                  </div>
                ))}
              </div>
            </Panel>
          ) : !draft ? (
            <EmptyState
              icon={<GraduationCap className="h-5 w-5" />}
              title="Your paper appears here"
              body="Pick a topic, class, difficulty and question types, then generate. You review every question before anything is saved."
            />
          ) : (
            <DraftPreview
              draft={draft}
              title={title}
              onTitle={setTitle}
              marks={draftMarks}
              saving={saving}
              withKey={withKey}
              onWithKey={setWithKey}
              onSave={() => void save()}
              onPrint={print}
              onRegenerate={() => void generate()}
              regenerating={generating}
              onDiscard={discard}
              onRemove={removeQuestion}
            />
          )}
        </div>
      </div>
    </AdminShell>
  );
}

function DraftPreview({
  draft,
  title,
  onTitle,
  marks,
  saving,
  withKey,
  onWithKey,
  onSave,
  onPrint,
  onRegenerate,
  regenerating,
  onDiscard,
  onRemove
}: {
  draft: GeneratedPaperDraft;
  title: string;
  onTitle: (v: string) => void;
  marks: number;
  saving: boolean;
  withKey: boolean;
  onWithKey: (v: boolean) => void;
  onSave: () => void;
  onPrint: () => void;
  onRegenerate: () => void;
  regenerating: boolean;
  onDiscard: () => void;
  onRemove: (q: GeneratedQuestion) => void;
}) {
  const sections = GEN_TYPES.map((type) => ({ type, items: draft.questions.filter((q) => q.type === type) })).filter(
    (s) => s.items.length > 0
  );
  let number = 0;

  return (
    <div className="space-y-4">
      <Panel className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <Label htmlFor="gen-title">Paper title</Label>
            <Input
              id="gen-title"
              value={title}
              onChange={(e) => onTitle(e.target.value.slice(0, GEN_LIMITS.titleChars))}
              className="font-display text-[17px]"
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Badge tone="royal">{draft.questions.length} questions</Badge>
          <Badge tone="gold">{marks} marks</Badge>
          <Badge tone="neutral">{DIFFICULTY_LABEL[draft.difficulty]}</Badge>
          <Badge tone="neutral">{draft.course}</Badge>
          {draft.model && (
            <span className="ml-auto text-[11.5px] text-white/40">
              {draft.model} · {(draft.latencyMs / 1000).toFixed(0)}s
            </span>
          )}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="gold" size="sm" onClick={onSave} loading={saving} disabled={!draft.questions.length}>
            <Save className="h-3.5 w-3.5" /> Save to question bank
          </Button>
          <Button variant="secondary" size="sm" onClick={onPrint} disabled={!draft.questions.length}>
            <Printer className="h-3.5 w-3.5" /> Print / PDF
          </Button>
          <label className="flex cursor-pointer items-center gap-2 px-1 text-[12.5px] text-white/60">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 cursor-pointer accent-[#DFB873]"
              checked={withKey}
              onChange={(e) => onWithKey(e.target.checked)}
            />
            with answer key
          </label>
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="sm" onClick={onRegenerate} loading={regenerating}>
              <RotateCcw className="h-3.5 w-3.5" /> Regenerate
            </Button>
            <Button variant="ghost" size="sm" onClick={onDiscard} className="hover:text-ember-300">
              <X className="h-3.5 w-3.5" /> Discard
            </Button>
          </div>
        </div>
      </Panel>

      {draft.warnings.length > 0 && (
        <div role="status" className="rounded-2xl border border-amber-400/25 bg-amber-400/[0.06] p-4">
          <p className="flex items-center gap-2 text-[13px] font-medium text-amber-200">
            <TriangleAlert className="h-4 w-4" /> Notes on this draft
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-6 text-[12.5px] leading-relaxed text-amber-100/80">
            {draft.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {draft.questions.length === 0 && (
        <EmptyState icon={<Trash2 className="h-5 w-5" />} title="Every question was removed" body="Regenerate, or discard this draft." />
      )}

      {sections.map((section, si) => {
        const sectionMarks = section.items.reduce((sum, q) => sum + q.points, 0);
        return (
          <section key={section.type} aria-label={`Section ${String.fromCharCode(65 + si)}`}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 px-1">
              <p className="eyebrow">
                Section {String.fromCharCode(65 + si)} · {GEN_TYPE_LABEL[section.type]}
              </p>
              <span className="num text-[12px] text-white/45">
                {section.items.length} × {section.items[0].points} = {sectionMarks} marks
              </span>
            </div>
            <div className="space-y-2.5">
              {section.items.map((q) => {
                number += 1;
                return <DraftQuestion key={q.draftId} q={q} number={number} onRemove={() => onRemove(q)} />;
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function DraftQuestion({ q, number, onRemove }: { q: GeneratedQuestion; number: number; onRemove: () => void }) {
  return (
    <Panel className="group p-4">
      <div className="flex items-start gap-3">
        <span className="num mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-md bg-white/[0.06] text-[11.5px] text-white/60">
          {number}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <TypePill type={q.type} />
            <Badge tone={q.difficulty === 'hard' ? 'ember' : q.difficulty === 'easy' ? 'mint' : 'amber'}>{q.difficulty}</Badge>
            <span className="truncate text-[11.5px] text-white/45">{q.topic}</span>
            <span className="num ml-auto text-[11.5px] text-white/45">
              {q.points} mark{q.points === 1 ? '' : 's'}
            </span>
          </div>
          <p className="mt-2 whitespace-pre-wrap text-[14px] leading-relaxed text-white/90">{q.prompt}</p>

          {(q.type === 'mcq' || q.type === 'truefalse') && (
            <ol className="mt-2.5 grid gap-1.5 sm:grid-cols-2">
              {q.options.map((option, i) => {
                const correct = i === q.correctOptionIndex;
                return (
                  <li
                    key={i}
                    className={cx(
                      'flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[13px]',
                      correct ? 'border-mint-400/40 bg-mint-500/[0.08] text-mint-100' : 'border-white/[0.07] text-white/70'
                    )}
                  >
                    {q.type === 'mcq' && <span className="num font-semibold text-white/50">{String.fromCharCode(65 + i)}</span>}
                    <span className="min-w-0 flex-1">{option}</span>
                    {correct && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-mint-300" aria-label="correct answer" />}
                  </li>
                );
              })}
            </ol>
          )}

          {q.type === 'fill' && (
            <p className="mt-2 text-[12.5px] text-white/55">
              Answer:{' '}
              {q.acceptedAnswers.map((a, i) => (
                <span key={i} className="mr-1.5 inline-block rounded-md bg-mint-500/[0.1] px-1.5 py-0.5 text-mint-200">
                  {a}
                </span>
              ))}
            </p>
          )}

          {(q.type === 'short' || q.type === 'long') && (
            <details className="mt-2 rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2">
              <summary className="cursor-pointer text-[12.5px] text-white/60 hover:text-white/85">
                {q.type === 'short' ? 'Model answer' : `Marking points (${q.acceptedAnswers.length})`}
              </summary>
              {q.type === 'short' ? (
                <p className="mt-1.5 text-[13px] leading-relaxed text-white/75">{q.acceptedAnswers.join(' ')}</p>
              ) : (
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-white/75">
                  {q.acceptedAnswers.map((a, i) => (
                    <li key={i}>{a}</li>
                  ))}
                </ul>
              )}
            </details>
          )}

          {q.explanation && <p className="mt-2 text-[12px] italic leading-relaxed text-white/45">{q.explanation}</p>}
        </div>
        <button
          type="button"
          onClick={onRemove}
          className="focus-ring shrink-0 rounded-lg p-1.5 text-white/30 transition hover:bg-white/[0.06] hover:text-ember-300"
          aria-label={`Remove question ${number}`}
          title="Remove from this paper"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </Panel>
  );
}
