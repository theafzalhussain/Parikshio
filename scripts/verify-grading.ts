/**
 * Grading accuracy check.
 *
 * Asserts the one property the whole grading pipeline has to have: an answer
 * that matches what the question bank shows as the correct answer is never
 * marked wrong, in any question format, however it is phrased or delivered.
 *
 * Run with:  npx tsx scripts/verify-grading.ts
 *
 * Pure functions only — no server, no database, no Gemini calls. Every case
 * below is the key-grading path that now runs on every submission and acts as
 * the floor the AI evaluator cannot score below.
 */

import {
  countWords,
  gradeAnswer,
  gradeAnswerDetailed,
  matchAnswerKey,
  requiredAnswerWords,
  resolveOptionIndex,
  substanceCap
} from '../shared/grade';
import { keyPointsOf } from '../shared/answerKey';
import type { Question, QuestionType } from '../shared/types';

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

function q(partial: Partial<Question> & { type: QuestionType; prompt: string; points: number }): Question {
  return {
    id: 'q_test',
    topic: 'Computer Fundamentals',
    difficulty: 'easy',
    options: [],
    correctOptionIndex: null,
    acceptedAnswers: [],
    timerSeconds: 60,
    explanation: '',
    createdBy: 'u_test',
    createdAt: 0,
    ...partial
  } as Question;
}

/* ───────────────────────────────────────────────────────────────
   The two long questions from the reported session, with the keys
   exactly as the question bank displays them.
   ─────────────────────────────────────────────────────────────── */

const memoryQuestion = q({
  type: 'long',
  points: 3,
  prompt: 'Explain primary and secondary memory. Name one magnetic, one optical and one flash storage device.',
  acceptedAnswers: [
    'Primary: RAM and ROM, used directly by the CPU, fast (1 mark). Secondary: permanent storage for files (HDD, DVD, pen drive) (1 mark). Magnetic: HDD or floppy disk; optical: CD, DVD or Blu-ray; flash: pen drive or memory card (1 mark for all three).'
  ]
});

const shortcutQuestion = q({
  type: 'long',
  points: 3,
  prompt: 'Explain any six keyboard shortcuts of Windows or Chrome and what they do.',
  acceptedAnswers: [
    'Any six, 0.5 mark each, e.g. Ctrl + S save, Win + D show desktop, Win + L lock, Alt + Tab switch apps, Alt + F4 close window, Ctrl + Shift + T reopen closed tab, Ctrl + Shift + Esc Task Manager.'
  ]
});

group('Key points are split the way the examiner wrote them');
{
  const points = keyPointsOf(memoryQuestion);
  check(
    'a three-mark key splits into one point per thing it asks for',
    points.length >= 3,
    `got ${points.length}: ${JSON.stringify(points)}`
  );
  check(
    'mark annotations are stripped from the key text',
    !points.join(' ').toLowerCase().includes('mark'),
    points.join(' | ')
  );

  const shortcuts = keyPointsOf(shortcutQuestion);
  check(
    'a comma-separated list key splits into its items',
    shortcuts.length >= 6,
    `got ${shortcuts.length}`
  );
}

group('"Name one …" in the prompt does not shrink what the key requires');
{
  // "Name one magnetic … device" is one of several things this question wants,
  // not "any one key point will do". Reading it as a choice let a half-finished
  // answer take full marks.
  const halfDone = 'Primary memory is RAM and ROM and the CPU uses it directly because it is fast.';
  const result = gradeAnswerDetailed(memoryQuestion, halfDone);
  check(
    'answering only the first part cannot score full marks',
    result.awarded < memoryQuestion.points,
    `awarded=${result.awarded} coverage=${result.match.coverage.toFixed(2)} required=${result.match.required}`
  );
  check(
    'every key point is required when the question lists no choice',
    result.match.required === result.match.points.length,
    `required=${result.match.required} of ${result.match.points.length}`
  );
}

group('A correct answer in the student\'s own words keeps its marks');
{
  const inOwnWords =
    'Primary memory is RAM and ROM, which the CPU uses directly and is very fast. ' +
    'Secondary memory keeps files permanently, for example hard disk, DVD and pen drive. ' +
    'Magnetic storage is the hard disk, optical storage is a CD, and flash storage is a pen drive.';
  const result = gradeAnswerDetailed(memoryQuestion, inOwnWords);
  // The key match is a floor, not the final verdict. Word overlap shows the
  // answer is about the right material; only the AI evaluator can tell a
  // correct explanation from an inverted one, so it awards the rest. What must
  // never happen is this answer being called wrong, which is what the live
  // session used to do.
  check(
    'a paraphrased long answer covering every key point is graded correct',
    result.grade === 'correct' && result.awarded > 0,
    `grade=${result.grade} floor=${result.awarded}`
  );
  check(
    'and the key records that it covered essentially every point',
    result.match.coverage >= 0.9,
    `coverage=${result.match.coverage.toFixed(2)}`
  );

  const verbatim = gradeAnswer(memoryQuestion, memoryQuestion.acceptedAnswers[0]);
  check(
    'the model answer shown in the question bank scores full marks',
    verbatim.grade === 'correct' && verbatim.awarded === 3,
    `grade=${verbatim.grade} awarded=${verbatim.awarded}`
  );
}

group('Alternatives in the key are satisfied by any one of them');
{
  const magnetic = q({
    type: 'short',
    points: 1,
    prompt: 'Name one magnetic storage device.',
    acceptedAnswers: ['HDD or floppy disk or magnetic tape']
  });
  for (const answer of ['A floppy disk.', 'magnetic tape', 'HDD']) {
    check(`"${answer}" satisfies an either/or key`, gradeAnswer(magnetic, answer).grade === 'correct');
  }
  check('something else does not', gradeAnswer(magnetic, 'a pen drive').awarded === 0);
}

group('"Any six" is honoured — six of seven listed items is complete');
{
  const sixOfSeven =
    'Ctrl + S saves the file. Win + D shows the desktop. Win + L locks the computer. ' +
    'Alt + Tab switches between apps. Alt + F4 closes the window. ' +
    'Ctrl + Shift + T reopens the last closed tab.';
  const result = gradeAnswerDetailed(shortcutQuestion, sixOfSeven);
  check(
    'six shortcuts satisfy an "any six" question',
    result.grade === 'correct' && result.match.coverage >= 1,
    `coverage=${result.match.coverage.toFixed(2)} required=${result.match.required} floor=${result.awarded}`
  );
  check('the requested count overrides the number of key points', result.match.required === 6, `required=${result.match.required}`);
}

group('An incomplete answer earns partial marks, not zero and not full');
{
  const halfDone = 'Primary memory is RAM and ROM and the CPU uses it directly because it is fast.';
  const result = gradeAnswerDetailed(memoryQuestion, halfDone);
  check(
    'one part of a multi-part answer earns partial credit',
    result.grade === 'correct' && result.awarded > 0 && result.awarded < 3,
    `awarded=${result.awarded} coverage=${result.match.coverage.toFixed(2)}`
  );

  const wrong = gradeAnswer(memoryQuestion, 'The monitor shows pictures and the printer prints documents on paper.');
  check(
    'an answer about something else earns nothing',
    wrong.awarded === 0,
    `awarded=${wrong.awarded}`
  );

  const keywordStuffing = gradeAnswerDetailed(memoryQuestion, 'RAM ROM CPU HDD DVD CD pen drive');
  check(
    'a bare keyword list cannot take full marks',
    keywordStuffing.awarded < 3,
    `awarded=${keywordStuffing.awarded} coverage=${keywordStuffing.match.coverage.toFixed(2)}`
  );
}

group('The word floor never exceeds the examiner\'s own model answer');
{
  // A 5-mark short question whose printed key is a single line. The old rule
  // asked for 5 + 10 * 4 = 45 words, so a student reproducing that key exactly
  // was capped below full marks.
  const shortFiveMark = q({
    type: 'short',
    points: 5,
    prompt: 'Explain the function of an operating system.',
    acceptedAnswers: ['It manages hardware and software resources and provides an interface between the user and the computer.']
  });
  const keyWords = countWords(shortFiveMark.acceptedAnswers[0]);
  const floor = requiredAnswerWords(shortFiveMark);
  check(
    'the floor is clamped to the key length',
    floor <= keyWords,
    `floor=${floor} keyWords=${keyWords}`
  );

  const asKeyed = gradeAnswer(shortFiveMark, shortFiveMark.acceptedAnswers[0]);
  check(
    'writing the key itself scores full marks on a 5-mark short question',
    asKeyed.grade === 'correct' && asKeyed.awarded === 5,
    `awarded=${asKeyed.awarded} of 5`
  );

  const { cap } = substanceCap(shortFiveMark, shortFiveMark.acceptedAnswers[0]);
  check('the length cap does not apply to a complete answer', cap === 5, `cap=${cap}`);
}

group('MCQ and True/False: the chosen option survives any formatting');
{
  const mcq = q({
    type: 'mcq',
    points: 1,
    prompt: 'Which key combination performs a hard refresh in Chrome?',
    options: ['Ctrl + R', 'Ctrl + Shift + R', 'F2', 'Alt + F4'],
    correctOptionIndex: 1
  });

  for (const [label, answer] of [
    ['the option index, as the app sends it', '1'],
    ['the option letter', 'B'],
    ['a decorated letter', '(b)'],
    ['the option text itself', 'Ctrl + Shift + R'],
    ['a letter and the text together', 'B - Ctrl + Shift + R']
  ] as [string, string][]) {
    const result = gradeAnswer(mcq, answer);
    check(`correct MCQ answer accepted via ${label}`, result.grade === 'correct' && result.awarded === 1, `answer=${answer!}`);
  }

  check('a wrong option is still wrong', gradeAnswer(mcq, '2').grade === 'incorrect');
  check('an unmatchable answer is wrong, not crediting', gradeAnswer(mcq, 'maybe the second one').grade === 'incorrect');

  const tf = q({
    type: 'truefalse',
    points: 0.25,
    prompt: 'Win + L locks the computer.',
    options: ['True', 'False'],
    correctOptionIndex: 0
  });
  for (const answer of ['0', 'A', 'True', 'true', 'TRUE', 'yes', 'सही']) {
    check(`True/False accepts "${answer}" as True`, gradeAnswer(tf, answer).grade === 'correct');
  }
  for (const answer of ['1', 'B', 'False', 'no']) {
    check(`True/False reads "${answer}" as False`, gradeAnswer(tf, answer).grade === 'incorrect');
  }
  check('an out-of-range index is not silently correct', gradeAnswer(tf, '7').grade === 'incorrect');
  check(
    'resolveOptionIndex returns null when nothing matches',
    resolveOptionIndex(tf, 'not sure at all') === null
  );
}

group('A question with no answer key is never silently wrong');
{
  const unkeyed = q({
    type: 'mcq',
    points: 1,
    prompt: 'Which of these is an operating system?',
    options: ['Windows', 'Word', 'Excel', 'Chrome'],
    correctOptionIndex: null
  });
  check(
    'an MCQ with no key leaves the answer pending instead of zeroing the class',
    gradeAnswer(unkeyed, '0').grade === 'pending'
  );

  const unkeyedLong = q({ type: 'long', points: 5, prompt: 'Describe the boot process.', acceptedAnswers: [] });
  check('a long answer with no key is pending', gradeAnswer(unkeyedLong, 'The BIOS loads first.').grade === 'pending');
}

group('Typos, case and punctuation do not lose marks');
{
  const fill = q({
    type: 'fill',
    points: 1,
    prompt: 'The brain of the computer is the ______.',
    acceptedAnswers: ['CPU', 'Central Processing Unit']
  });
  for (const answer of ['cpu', 'CPU.', '  Cpu  ', 'central processing unit', 'The CPU']) {
    check(`fill-in-the-blank accepts "${answer.trim()}"`, gradeAnswer(fill, answer).grade === 'correct');
  }
  check('an unrelated fill answer is wrong', gradeAnswer(fill, 'the monitor').grade === 'incorrect');

  const typo = gradeAnswerDetailed(
    memoryQuestion,
    'Primary memry is RAM and ROM used direcly by the CPU and is fast. ' +
      'Secondry memory stores files permanantly such as HDD, DVD and pen drive. ' +
      'Magnetic is HDD, optical is CD and flash is a pen drive.'
  );
  check(
    'spelling slips through a correct long answer do not lose the key match',
    typo.grade === 'correct' && typo.match.coverage >= 1,
    `coverage=${typo.match.coverage.toFixed(2)} floor=${typo.awarded}`
  );
}

group('A one-word key still accepts a one-word answer');
{
  // The examiner's key being a single term means the term *is* the answer. The
  // length guard that stops keyword-stuffing on an essay key must not apply.
  const term = q({
    type: 'short',
    points: 2,
    prompt: 'Name the process by which plants make their own food.',
    acceptedAnswers: ['Photosynthesis']
  });
  check('the bare term earns full marks', gradeAnswer(term, 'Photosynthesis').awarded === 2, `awarded=${gradeAnswer(term, 'Photosynthesis').awarded}`);
  check(
    'and so does the term inside a sentence',
    gradeAnswer(term, 'It is called photosynthesis, which happens in the leaves.').awarded === 2
  );
  check('a different process does not', gradeAnswer(term, 'Respiration').awarded === 0);
}

group('An empty or whitespace answer scores zero without crashing');
{
  check('empty string', gradeAnswer(memoryQuestion, '').awarded === 0);
  check('whitespace only', gradeAnswer(memoryQuestion, '   \n  ').awarded === 0);
  check('no match object leaks', matchAnswerKey(memoryQuestion, '').coverage === 0);
}

group('Scores stay inside the question\'s value');
{
  const cases: [Question, string][] = [
    [memoryQuestion, memoryQuestion.acceptedAnswers[0]],
    [shortcutQuestion, shortcutQuestion.acceptedAnswers[0]],
    [memoryQuestion, 'RAM'],
    [shortcutQuestion, 'Ctrl + S saves']
  ];
  let allInRange = true;
  for (const [question, answer] of cases) {
    const { awarded } = gradeAnswer(question, answer);
    if (!Number.isFinite(awarded) || awarded < 0 || awarded > question.points) allInRange = false;
  }
  check('every award is finite and within 0..points', allInRange);

  const nanPoints = q({ type: 'long', points: Number.NaN, prompt: 'Broken record.', acceptedAnswers: ['anything'] });
  const nanResult = gradeAnswer(nanPoints, 'anything');
  check('a question stored with NaN points cannot poison a total', Number.isFinite(nanResult.awarded), `awarded=${nanResult.awarded}`);
}

/* ─────────────────────────────────────────────────────────────── */

console.log(`\n${'─'.repeat(60)}`);
if (failures.length === 0) {
  console.log(`All ${passed} grading checks passed.`);
  process.exit(0);
}
console.log(`${passed} passed, ${failures.length} FAILED:`);
failures.forEach((f) => console.log(`  · ${f}`));
process.exit(1);
