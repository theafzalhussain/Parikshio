/**
 * Browser verification of auto-submit at the buzzer.
 *
 * Drives a real student session: types an answer, never presses Submit, and
 * lets the timer run out. Checks that the answer reaches the server and is
 * marked, instead of being discarded — which is what used to happen.
 *
 * Run with:  node scripts/verify-auto-submit.mjs
 *            BASE_URL=http://localhost:3100 to point it elsewhere
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const ADMIN = { email: 'admin@axiom.edu', password: 'admin123' };
const STUDENT = { email: 'aarav@axiom.edu', password: 'student123' };
/** Long enough to type into, short enough to wait out. */
const TIMER_SECONDS = 14;

const results = [];
const check = (name, pass, extra = '') => {
  results.push({ name, pass: !!pass });
  console.log(`  ${pass ? 'ok  ' : 'FAIL'}  ${name}${extra ? `  — ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 250)}`);
  return json;
}

const admin = await call('/auth/login', { method: 'POST', body: ADMIN });
const created = { questionIds: [], examIds: [] };

/** A written question whose key the student will partly reproduce. */
const SPEC = {
  type: 'short',
  prompt: 'VERIFY AUTOSUBMIT Explain the function of an operating system.',
  topic: 'Verification',
  difficulty: 'easy',
  points: 5,
  timerSeconds: TIMER_SECONDS,
  acceptedAnswers: [
    'It manages the hardware and software resources of the computer and provides an interface between the user and the machine.'
  ],
  explanation: ''
};
const TYPED =
  'An operating system manages the hardware and software resources of the computer and provides an interface between the user';

let browser;
try {
  const { question } = await call('/questions', { method: 'POST', token: admin.token, body: SPEC });
  created.questionIds.push(question.id);
  const { exam } = await call('/exams', {
    method: 'POST',
    token: admin.token,
    body: { title: 'VERIFY auto-submit (browser)', subject: 'Verification', questionIds: [question.id] }
  });
  created.examIds.push(exam.id);

  browser = await chromium.launch();
  const context = await browser.newContext();
  // Sign the student in through the API and seed the session the app reads, so
  // the run tests the exam page rather than the login form.
  const student = await call('/auth/login', { method: 'POST', body: STUDENT });
  await context.addInitScript(
    ([token, user]) => {
      window.localStorage.setItem('axiom.token', token);
      window.localStorage.setItem('axiom.user', user);
    },
    [student.token, JSON.stringify(student.user)]
  );
  const page = await context.newPage();
  // Generous: a development server compiles each route on first request.
  page.setDefaultTimeout(60_000);
  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await page.goto(`${BASE}/student/exam/${exam.code}`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  // A development server compiles this route on first request, so wait for the
  // page to actually render something before pushing the question at it.
  for (let i = 0; i < 90; i++) {
    const text = await page.locator('body').innerText().catch(() => '');
    if (text.trim().length > 40) break;
    await sleep(1000);
  }
  const inRoom = !/\/login/.test(page.url());
  check('student is in the exam room', inRoom, page.url());
  await sleep(3000);
  await call(`/exams/${exam.id}/push`, {
    method: 'POST',
    token: admin.token,
    body: { questionId: question.id, timerSeconds: TIMER_SECONDS }
  });

  const answerBox = page.locator('textarea, input[type="text"]').first();
  try {
    await answerBox.waitFor({ state: 'visible', timeout: 60_000 });
  } catch {
    console.log('\n--- page text when the answer box did not appear ---');
    console.log((await page.locator('body').innerText()).slice(0, 1200));
    console.log('--- end ---\n');
    throw new Error('the pushed question never reached the student page');
  }
  check('the pushed question appeared with an answer box', await answerBox.isVisible());

  await answerBox.fill(TYPED);
  check('the answer was typed', (await answerBox.inputValue()).startsWith('An operating system manages'));

  const submitButton = page.getByRole('button', { name: /submit answer|save answer/i }).first();
  check('a Submit button is on screen but will not be pressed', await submitButton.isVisible());

  // Let the clock run all the way out without touching anything.
  console.log(`  …waiting ${TIMER_SECONDS}s for the timer to expire without submitting`);
  await sleep(TIMER_SECONDS * 1000 + 4_000);

  const timeUp = await page
    .getByText(/time ran out, so what you had written was submitted for you|time is up/i)
    .first()
    .isVisible()
    .catch(() => false);
  check('the student is told their answer was submitted for them', timeUp);

  const recorded = await page
    .getByText(/answer recorded|question closed/i)
    .first()
    .isVisible()
    .catch(() => false);
  check('and that the answer is recorded', recorded);

  // The real proof: the server has the answer, marked. Generous patience — a
  // long answer goes through a real Gemini call with thinking enabled.
  let row = null;
  for (let i = 0; i < 130; i++) {
    const detail = await call(`/exams/${exam.id}`, { token: admin.token });
    row = (detail.responses ?? []).find((r) => r.questionId === question.id) ?? null;
    if (row && row.grade !== 'pending') break;
    await sleep(1200);
  }

  check('the server received the answer that was never submitted by hand', !!row, row ? `id=${row.id}` : 'no response stored');
  check('it is recorded as an auto-submit', row?.autoSubmitted === true, `autoSubmitted=${row?.autoSubmitted}`);
  check(
    'the text the student had written is what was stored',
    row?.answer === TYPED,
    row ? `stored ${row.answer.length} chars of ${TYPED.length}` : ''
  );
  check(
    'it earned marks instead of scoring zero',
    row?.grade === 'correct' && row.awarded > 0,
    `grade=${row?.grade} awarded=${row?.awarded}/${question.points} by=${row?.gradedBy ?? '—'}`
  );
  check('no page errors during the run', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));
} finally {
  if (browser) await browser.close();
  console.log('\nCleaning up…');
  for (const id of created.examIds) {
    await call(`/exams/${id}`, { method: 'DELETE', token: admin.token }).catch(() => {});
  }
  if (created.questionIds.length) {
    await call('/questions/bulk-delete', { method: 'POST', token: admin.token, body: { ids: created.questionIds } }).catch(
      () => {}
    );
  }
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${'─'.repeat(64)}`);
if (failed.length === 0) {
  console.log(`All ${results.length} auto-submit checks passed.`);
  process.exit(0);
}
console.log(`${results.length - failed.length} passed, ${failed.length} FAILED:`);
failed.forEach((f) => console.log(`  · ${f.name}`));
process.exit(1);
