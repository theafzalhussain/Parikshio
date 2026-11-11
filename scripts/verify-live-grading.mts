/**
 * End-to-end verification of live-session grading, against a running server.
 *
 * Proves the property the reported bug violated: an answer that matches what
 * the question bank shows as the correct answer is graded correct during a live
 * session, in every question format. Also covers the AI floor, auto-submit at
 * the buzzer, the re-grade that runs when a key is corrected, and the refusal
 * to push a question nothing can mark.
 *
 * Run with:  npx tsx scripts/verify-live-grading.ts    (server must be on :3000)
 *            BASE_URL=http://localhost:3100 to point it elsewhere
 *
 * Everything it creates is removed again at the end, including on failure.
 */

import { gradeAnswer } from '../shared/grade';
import type { Question, Response } from '../shared/types';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const ADMIN = { email: 'admin@axiom.edu', password: 'admin123' };
const STUDENTS = [
  { email: 'aarav@axiom.edu', password: 'student123' },
  { email: 'diya@axiom.edu', password: 'student123' },
  { email: 'kabir@axiom.edu', password: 'student123' },
  { email: 'ananya@axiom.edu', password: 'student123' },
  { email: 'vihaan@axiom.edu', password: 'student123' }
];

const results: { name: string; pass: boolean }[] = [];
const check = (name: string, pass: unknown, extra = '') => {
  results.push({ name, pass: !!pass });
  console.log(`  ${pass ? 'ok  ' : 'FAIL'}  ${name}${extra ? `  — ${extra}` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(
  path: string,
  { method = 'GET', body, token, expect }: { method?: string; body?: unknown; token?: string; expect?: number } = {}
): Promise<any> {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (expect !== undefined) {
    if (res.status !== expect) throw new Error(`${method} ${path} → expected ${expect}, got ${res.status}: ${text.slice(0, 200)}`);
    return json;
  }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return json;
}

/**
 * Waits for a response row to reach a settled grade. Generous: a long answer
 * goes through a real Gemini call with thinking enabled, which varies from a
 * few seconds to well over a minute.
 */
async function settledResponse(examId: string, questionId: string, token: string, attempts = 130): Promise<Response | null> {
  let row: Response | null = null;
  for (let i = 0; i < attempts; i++) {
    const detail = await call(`/exams/${examId}`, { token });
    row = (detail.responses ?? []).find((r: Response) => r.questionId === questionId) ?? null;
    if (row && row.grade !== 'pending') return row;
    await sleep(1200);
  }
  return row;
}

/* ── fixtures ───────────────────────────────────────────────── */

/** The two long questions from the reported session, with their bank keys. */
const FIXTURES = [
  {
    label: 'LONG · multi-part with mark annotations',
    question: {
      type: 'long',
      prompt: 'VERIFY Explain primary and secondary memory. Name one magnetic, one optical and one flash storage device.',
      topic: 'Verification',
      difficulty: 'easy',
      points: 3,
      timerSeconds: 30,
      acceptedAnswers: [
        'Primary: RAM and ROM, used directly by the CPU, fast (1 mark). Secondary: permanent storage for files (HDD, DVD, pen drive) (1 mark). Magnetic: HDD or floppy disk; optical: CD, DVD or Blu-ray; flash: pen drive or memory card (1 mark for all three).'
      ],
      explanation: ''
    },
    // What a student who knows the answer actually writes.
    goodAnswer:
      'Primary memory is RAM and ROM which the CPU uses directly and it is very fast. ' +
      'Secondary memory is permanent storage for files such as HDD, DVD and pen drive. ' +
      'Magnetic storage is the HDD, optical storage is a CD or DVD, and flash storage is a pen drive.',
    expectFullMarks: true
  },
  {
    label: 'LONG · "any six" list key',
    question: {
      type: 'long',
      prompt: 'VERIFY Explain any six keyboard shortcuts of Windows or Chrome and what they do.',
      topic: 'Verification',
      difficulty: 'easy',
      points: 3,
      timerSeconds: 30,
      acceptedAnswers: [
        'Any six, 0.5 mark each, e.g. Ctrl + S save, Win + D show desktop, Win + L lock, Alt + Tab switch apps, Alt + F4 close window, Ctrl + Shift + T reopen closed tab, Ctrl + Shift + Esc Task Manager.'
      ],
      explanation: ''
    },
    goodAnswer:
      'Ctrl + S is used to save. Win + D shows the desktop. Win + L locks the computer. ' +
      'Alt + Tab switches between apps. Alt + F4 closes the window. Ctrl + Shift + T reopens a closed tab.',
    expectFullMarks: true
  },
  {
    label: 'T/F · correct option chosen',
    question: {
      type: 'truefalse',
      prompt: 'VERIFY Win + L locks the computer.',
      topic: 'Verification',
      difficulty: 'easy',
      points: 0.25,
      timerSeconds: 20,
      correctOptionIndex: 0,
      options: ['True', 'False'],
      acceptedAnswers: [],
      explanation: ''
    },
    goodAnswer: '0',
    expectFullMarks: true
  },
  {
    label: 'MCQ · correct option chosen',
    question: {
      type: 'mcq',
      prompt: 'VERIFY Which key combination performs a hard refresh in Chrome?',
      topic: 'Verification',
      difficulty: 'easy',
      points: 1,
      timerSeconds: 20,
      options: ['Ctrl + R', 'Ctrl + Shift + R', 'F2', 'Alt + F4'],
      correctOptionIndex: 1,
      acceptedAnswers: [],
      explanation: ''
    },
    goodAnswer: '1',
    expectFullMarks: true
  },
  {
    label: 'SHORT · brief but complete answer',
    question: {
      type: 'short',
      prompt: 'VERIFY Explain the function of an operating system.',
      topic: 'Verification',
      difficulty: 'easy',
      points: 5,
      timerSeconds: 30,
      acceptedAnswers: [
        'It manages the hardware and software resources of the computer and provides an interface between the user and the machine.'
      ],
      explanation: ''
    },
    goodAnswer:
      'An operating system manages the hardware and software resources of the computer and provides an interface between the user and the machine.',
    expectFullMarks: true
  },
  {
    label: 'FILL · key phrase inside a sentence',
    question: {
      type: 'fill',
      prompt: 'VERIFY The brain of the computer is the ______.',
      topic: 'Verification',
      difficulty: 'easy',
      points: 1,
      timerSeconds: 20,
      acceptedAnswers: ['CPU', 'Central Processing Unit'],
      explanation: ''
    },
    goodAnswer: 'the cpu',
    expectFullMarks: true
  }
];

const created = { questionIds: [] as string[], examIds: [] as string[] };

async function cleanup(token: string) {
  for (const id of created.examIds) {
    try {
      await call(`/exams/${id}`, { method: 'DELETE', token });
    } catch (err) {
      console.log(`  (cleanup) exam ${id}: ${err.message.slice(0, 80)}`);
    }
  }
  if (created.questionIds.length) {
    try {
      await call('/questions/bulk-delete', { method: 'POST', token, body: { ids: created.questionIds } });
    } catch (err) {
      console.log(`  (cleanup) questions: ${err.message.slice(0, 80)}`);
    }
  }
}

/* ── run ────────────────────────────────────────────────────── */

const admin = await call('/auth/login', { method: 'POST', body: ADMIN });
const students = [];
for (const creds of STUDENTS) {
  try {
    students.push(await call('/auth/login', { method: 'POST', body: creds }));
  } catch {
    /* a seed account that does not exist on this install */
  }
}
if (students.length === 0) {
  console.error('No student accounts could sign in — is the development seed loaded?');
  process.exit(1);
}
console.log(`Signed in: admin + ${students.length} student(s)\n`);

try {
  /* 1 ── every format: the bank's answer is graded correct in a live session */
  console.log('A live session grades the answer the question bank shows as correct');

  for (const fixture of FIXTURES) {
    const { question } = await call('/questions', { method: 'POST', token: admin.token, body: fixture.question });
    created.questionIds.push(question.id);

    const { exam } = await call('/exams', {
      method: 'POST',
      token: admin.token,
      body: { title: `VERIFY ${fixture.label}`, subject: 'Verification', questionIds: [question.id] }
    });
    created.examIds.push(exam.id);

    await call(`/exams/${exam.id}/push`, {
      method: 'POST',
      token: admin.token,
      body: { questionId: question.id, timerSeconds: 15 }
    });

    const student = students[0];
    await call('/student/answers', {
      method: 'POST',
      token: student.token,
      body: { examId: exam.id, questionId: question.id, answer: fixture.goodAnswer }
    });

    // Close the question so the grade unseals, then wait for the AI pass that
    // short and long answers go through.
    await call(`/exams/${exam.id}/lock`, { method: 'POST', token: admin.token });
    const row = await settledResponse(exam.id, question.id, admin.token);

    const awarded = row?.awarded ?? 0;
    const full = awarded >= question.points;
    check(
      `${fixture.label}: graded correct`,
      row?.grade === 'correct',
      `grade=${row?.grade} awarded=${awarded}/${question.points} by=${row?.gradedBy ?? '—'}`
    );
    if (fixture.expectFullMarks) {
      check(`${fixture.label}: full marks`, full, `awarded=${awarded}/${question.points} by=${row?.gradedBy ?? '—'}`);
    }
  }

  /* 1b ── the AI runs on a partial answer, and cannot score below the key */
  console.log('\nThe AI evaluator can raise a partial answer but never below the key');
  {
    const spec = FIXTURES[0];
    const { question } = (await call('/questions', {
      method: 'POST',
      token: admin.token,
      body: { ...spec.question, prompt: 'VERIFY PARTIAL Explain primary and secondary memory. Name one magnetic, one optical and one flash storage device.' }
    })) as { question: Question };
    created.questionIds.push(question.id);
    const { exam } = await call('/exams', {
      method: 'POST',
      token: admin.token,
      body: { title: 'VERIFY ai floor', subject: 'Verification', questionIds: [question.id] }
    });
    created.examIds.push(exam.id);
    await call(`/exams/${exam.id}/push`, {
      method: 'POST',
      token: admin.token,
      body: { questionId: question.id, timerSeconds: 30 }
    });

    // Two of the three parts answered: the key gives partial credit, so the AI
    // is asked for a judgement rather than the key settling it.
    const partial =
      'Primary memory is RAM and ROM which the CPU uses directly and it is very fast. ' +
      'Secondary memory is permanent storage for files such as HDD, DVD and pen drive.';
    const floor = gradeAnswer(question, partial);
    check(
      'the key alone awards partial credit for this answer',
      floor.grade === 'correct' && floor.awarded > 0 && floor.awarded < question.points,
      `key floor = ${floor.awarded}/${question.points}`
    );

    await call('/student/answers', {
      method: 'POST',
      token: students[0].token,
      body: { examId: exam.id, questionId: question.id, answer: partial }
    });
    await call(`/exams/${exam.id}/lock`, { method: 'POST', token: admin.token });
    const row = await settledResponse(exam.id, question.id, admin.token);

    check(
      'the answer is graded, not left pending',
      row?.grade === 'correct',
      `grade=${row?.grade} awarded=${row?.awarded}/${question.points} by=${row?.gradedBy ?? '—'}`
    );
    check(
      'and its score never falls below what the key awards',
      (row?.awarded ?? 0) >= floor.awarded,
      `awarded=${row?.awarded} floor=${floor.awarded} by=${row?.gradedBy ?? '—'}`
    );
    check(
      'an incomplete answer still does not take full marks',
      (row?.awarded ?? 0) < question.points,
      `awarded=${row?.awarded}/${question.points}`
    );
  }

  /* 2 ── auto-submit at the buzzer */
  console.log('\nAn answer still being written when the timer ends is submitted automatically');
  {
    const { question } = await call('/questions', {
      method: 'POST',
      token: admin.token,
      body: { ...FIXTURES[4].question, prompt: 'VERIFY AUTOSUBMIT Explain the function of an operating system.', timerSeconds: 6 }
    });
    created.questionIds.push(question.id);
    const { exam } = await call('/exams', {
      method: 'POST',
      token: admin.token,
      body: { title: 'VERIFY auto-submit', subject: 'Verification', questionIds: [question.id] }
    });
    created.examIds.push(exam.id);
    const pushed = await call(`/exams/${exam.id}/push`, {
      method: 'POST',
      token: admin.token,
      body: { questionId: question.id, timerSeconds: 6 }
    });
    const endsAt = pushed.active.endsAt;

    // A plain submit after the deadline is refused — the window really is shut.
    await sleep(Math.max(0, endsAt - Date.now()) + 1800);
    const refused = await call('/student/answers', {
      method: 'POST',
      token: students[0].token,
      expect: 409,
      body: { examId: exam.id, questionId: question.id, answer: 'too late by hand' }
    });
    check('a manual submit after the deadline is refused', refused.code === 'expired', `code=${refused.code}`);

    // The same moment, flagged as an auto-submit, is inside the wider grace.
    const accepted = await call('/student/answers', {
      method: 'POST',
      token: students[1]?.token ?? students[0].token,
      body: {
        examId: exam.id,
        questionId: question.id,
        answer: FIXTURES[4].goodAnswer,
        auto: true
      }
    });
    check('an auto-submit at the buzzer is accepted', !!accepted.response?.id, `id=${accepted.response?.id ?? 'none'}`);

    await call(`/exams/${exam.id}/lock`, { method: 'POST', token: admin.token });
    let auto: Response | null = null;
    for (let i = 0; i < 130; i++) {
      const detail = await call(`/exams/${exam.id}`, { token: admin.token });
      auto = (detail.responses ?? []).find((r: Response) => r.questionId === question.id && r.autoSubmitted) ?? null;
      if (auto && auto.grade !== 'pending') break;
      await sleep(1200);
    }
    check('the auto-submitted answer is marked as such', !!auto?.autoSubmitted);
    check(
      'and is graded on its merits, not zeroed',
      auto?.grade === 'correct' && auto.awarded > 0,
      `grade=${auto?.grade} awarded=${auto?.awarded}/${question.points}`
    );
  }

  /* 3 ── correcting a key re-marks answers already recorded */
  console.log('\nCorrecting an answer key re-marks the answers already given');
  {
    const { question } = await call('/questions', {
      method: 'POST',
      token: admin.token,
      body: {
        type: 'mcq',
        prompt: 'VERIFY REGRADE Which of these is an operating system?',
        topic: 'Verification',
        difficulty: 'easy',
        points: 1,
        timerSeconds: 20,
        options: ['Microsoft Word', 'Linux', 'Google Chrome', 'Adobe Reader'],
        // Deliberately the wrong key, as a mis-extracted paper would import it.
        correctOptionIndex: 0,
        acceptedAnswers: [],
        explanation: ''
      }
    });
    created.questionIds.push(question.id);
    const { exam } = await call('/exams', {
      method: 'POST',
      token: admin.token,
      body: { title: 'VERIFY regrade', subject: 'Verification', questionIds: [question.id] }
    });
    created.examIds.push(exam.id);
    await call(`/exams/${exam.id}/push`, {
      method: 'POST',
      token: admin.token,
      body: { questionId: question.id, timerSeconds: 30 }
    });

    // The student picks Linux — right answer, wrong key.
    await call('/student/answers', {
      method: 'POST',
      token: students[0].token,
      body: { examId: exam.id, questionId: question.id, answer: '1' }
    });
    await call(`/exams/${exam.id}/lock`, { method: 'POST', token: admin.token });
    const before = (await call(`/exams/${exam.id}`, { token: admin.token })).responses.find(
      (r: Response) => r.questionId === question.id
    );
    check('with the wrong key in place the answer is marked incorrect', before?.grade === 'incorrect', `grade=${before?.grade}`);

    // The teacher fixes the key in the question bank.
    const patched = await call(`/questions/${question.id}`, {
      method: 'PATCH',
      token: admin.token,
      body: { correctOptionIndex: 1 }
    });
    check('the edit reports what it re-marked', patched.regraded === 1, `regraded=${patched.regraded}`);

    const after = (await call(`/exams/${exam.id}`, { token: admin.token })).responses.find(
      (r) => r.questionId === question.id
    );
    check(
      'the answer already recorded is now correct',
      after?.grade === 'correct' && after.awarded === 1,
      `grade=${after?.grade} awarded=${after?.awarded}`
    );
  }

  /* 4 ── a question nothing can mark is not allowed into a session */
  console.log('\nA question with no answer key cannot be pushed');
  {
    // The realistic source of an unkeyed question: a pasted paper whose answer
    // key the parser could not find. The authoring API refuses to remove a key,
    // so this is the only way such a question exists.
    const paper = await call('/papers/text', {
      method: 'POST',
      token: admin.token,
      body: {
        name: 'VERIFY unkeyed paper',
        subject: 'Verification',
        text: [
          'Question Paper (Verification) Subject Computer Fundamentals',
          '',
          '1. Which of these is a spreadsheet program? [1]',
          '   (a) Excel',
          '   (b) Paint',
          '   (c) Notepad',
          '   (d) Chrome',
          '',
          '2. Which of these is a web browser? [1]',
          '   (a) Excel',
          '   (b) Paint',
          '   (c) Notepad',
          '   (d) Chrome'
        ].join('\n')
      }
    });
    const imported = paper.questions ?? [];
    created.questionIds.push(...imported.map((q) => q.id));
    const unkeyed = imported.find((q) => q.correctOptionIndex === null || q.correctOptionIndex === undefined);
    check(
      'a paper with no answer key imports questions with no key',
      !!unkeyed,
      `imported ${imported.length}, keys=${imported.map((q) => q.correctOptionIndex).join(',')}`
    );

    if (unkeyed) {
      const { exam } = await call('/exams', {
        method: 'POST',
        token: admin.token,
        body: { title: 'VERIFY no key', subject: 'Verification', questionIds: [unkeyed.id] }
      });
      created.examIds.push(exam.id);
      const refused = await call(`/exams/${exam.id}/push`, {
        method: 'POST',
        token: admin.token,
        expect: 400,
        body: { questionId: unkeyed.id, timerSeconds: 20 }
      });
      check(
        'pushing it is refused with a message that says how to fix it',
        /answer|option/i.test(refused.error ?? ''),
        refused.error
      );

      // And once the teacher sets the key, the same push goes through.
      await call(`/questions/${unkeyed.id}`, {
        method: 'PATCH',
        token: admin.token,
        body: { correctOptionIndex: 0 }
      });
      const allowed = await call(`/exams/${exam.id}/push`, {
        method: 'POST',
        token: admin.token,
        body: { questionId: unkeyed.id, timerSeconds: 20 }
      });
      check('setting the key unblocks the push', allowed.ok === true);
      await call(`/exams/${exam.id}/lock`, { method: 'POST', token: admin.token });
    }
  }

  /* 5 ── a whole class answering the same question */
  console.log('\nA class answering together is marked consistently');
  {
    const { question } = await call('/questions', { method: 'POST', token: admin.token, body: FIXTURES[3].question });
    created.questionIds.push(question.id);
    const { exam } = await call('/exams', {
      method: 'POST',
      token: admin.token,
      body: { title: 'VERIFY class', subject: 'Verification', questionIds: [question.id] }
    });
    created.examIds.push(exam.id);
    await call(`/exams/${exam.id}/push`, {
      method: 'POST',
      token: admin.token,
      body: { questionId: question.id, timerSeconds: 30 }
    });

    // Everyone sends the correct option, in a different shape each time.
    const shapes = ['1', 'B', '(b)', 'Ctrl + Shift + R', 'b) Ctrl + Shift + R'];
    await Promise.all(
      students.map((student, i) =>
        call('/student/answers', {
          method: 'POST',
          token: student.token,
          body: { examId: exam.id, questionId: question.id, answer: shapes[i % shapes.length] }
        }).catch((err) => console.log(`    (student ${i}) ${err.message.slice(0, 90)}`))
      )
    );
    await call(`/exams/${exam.id}/lock`, { method: 'POST', token: admin.token });
    const rows = (await call(`/exams/${exam.id}`, { token: admin.token })).responses.filter(
      (r) => r.questionId === question.id
    );
    check(
      `all ${rows.length} answers to the same correct option are graded correct`,
      rows.length > 0 && rows.every((r) => r.grade === 'correct' && r.awarded === question.points),
      rows.map((r) => `${r.studentName}=${r.grade}/${r.awarded}`).join(' ')
    );
  }
} finally {
  console.log('\nCleaning up…');
  await cleanup(admin.token);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${'─'.repeat(64)}`);
if (failed.length === 0) {
  console.log(`All ${results.length} live-grading checks passed.`);
  process.exit(0);
}
console.log(`${results.length - failed.length} passed, ${failed.length} FAILED:`);
failed.forEach((f) => console.log(`  · ${f.name}`));
process.exit(1);
