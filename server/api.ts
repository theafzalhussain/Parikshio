import { Router, type NextFunction, type RequestHandler, type Response as ExpressResponse } from 'express';
import multer from 'multer';
import type { Paper, PaperKind, Question, QuestionInput, QuestionType } from '../shared/types';
import { parseQuestionPaper } from './extract';
import { MAX_UPLOAD_BYTES, extractTextFromFile, kindForFile } from './files';
import { emitUser, ioInstance, userRoom } from './realtime';
import {
  activeWindow,
  analytics,
  buildExamPublic,
  cachedLeaderboard,
  closeSet,
  deleteExam,
  deliveredCount,
  endExam,
  getLeaderboard,
  lockQuestion,
  manualGrade,
  noteStudentJoin,
  openSetQuestion,
  pushQuestion,
  pushSet,
  refreshStudentViews,
  repushSetItem,
  sanitizeQuestion,
  setMonitor,
  skipSetQuestion,
  visibleQuestionParts,
  SET_MAX_ITEMS,
  type DeletedExamSummary
} from './engine';
import { DEFAULT_SETTINGS, examSettings, inOpenSet, resultSealed, studentsSeeLeaderboard } from './sessionRules';
import {
  aiGradingEnabled,
  gradingStatus,
  previewEvaluation,
  queueExamAiEvaluations,
  regradeQuestion,
  requestAiEvaluation,
  type BulkScope
} from './grading';
import { enqueueReview, undoable, writeKey } from './keyQueue';
import { needsKey, recoverKeys } from './keyRecovery';
import { GeminiError } from './gemini';
import { generateQuestionPaper } from './paperGenerator';
import { accuracyTrend, buildInsights } from './insights';
import { INSIGHT_RANGES } from '../shared/insights';
import {
  GEN_DIFFICULTIES,
  GEN_LIMITS,
  defaultPaperTitle,
  parseGenRequest,
  type GenDifficulty
} from '../shared/paperGen';
import {
  ClassroomError,
  classroomStatus,
  createClassroomAuthorizationUrl,
  discardClassroomAuthorization,
  disconnectClassroom,
  finishClassroomAuthorization,
  getClassroomCourse,
  listClassroomCourses,
  listClassroomRoster,
  publishExamResults
} from './googleClassroom';
import { answerKeyStatus, isSubjective } from '../shared/grade';
import {
  authenticate,
  burnPasswordCheck,
  hashPassword,
  hashPasswordAsync,
  issueSession,
  publicUser,
  requireRole,
  SUSPENDED_MESSAGE,
  userFromToken,
  verifyPasswordAsync,
  type AuthedRequest
} from './auth';
import { verifyFirebaseIdToken } from './firebase';
import { sendContactConfirmation, sendContactNotification, sendPasswordResetEmail, emailEnabled } from './email';
import { contactReference, shouldSendContactCopy } from './contactRules';
import { config, isProd } from './config';
import { questionTranslation, TranslateError } from './translate';
import {
  clientIp,
  clearLoginPenalties,
  createRateLimiter,
  createResetToken,
  forgotPasswordEmailLimiter,
  forgotPasswordLimiter,
  googleLimiter,
  hashToken,
  listAudit,
  loginEmailGuard,
  loginIpGuard,
  passwordProblem,
  penaliseLogin,
  recordAudit,
  registerLimiter,
  resetPasswordLimiter
} from './security';
import { db, examCode, store, uid, type ContactMessage, type PasswordReset, type StoredUser } from './store';
import { cleanOrg, orgProblem } from '../shared/org';
import {
  CONTACT_LIMITS,
  CONTACT_ROLES,
  contactTopicLabel,
  isContactRole,
  isContactTopic
} from '../shared/contact';
import { DEMO_ACCOUNT_EMAILS, isDemoAccountEmail } from './demoAccounts';
import { persist, unpersist, mongoReady } from './mongo';
import { ensureStudentCode, studentCodesFor } from './studentCode';
import { buildReveals } from './reveal';
import { cache, cacheKeys } from './cache';
import type { Exam, Response as ExamResponse } from '../shared/types';

/**
 * Express 4 ignores a promise rejected by a route handler: the request hangs
 * forever and the failure resurfaces as an unhandled rejection, which on
 * Node 15+ terminates the process — taking the in-memory store with it when
 * MongoDB is not configured. Wrapping an async handler forwards its failure to
 * the error middleware in `server/index.ts` instead.
 */
function asyncRoute(
  handler: (req: AuthedRequest, res: ExpressResponse, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    handler(req as AuthedRequest, res, next).catch(next);
  };
}

export const api = Router();

const QUESTION_TYPES: QuestionType[] = ['mcq', 'truefalse', 'fill', 'short', 'long'];

function asPersistable<T extends { id: string }>(doc: T) {
  return doc as unknown as { id: string } & Record<string, unknown>;
}

// ── Faculty ownership ─────────────────────────────────────────
/**
 * A faculty member's questions, papers and sessions (and the students' answers
 * inside them) belong to that faculty member alone. Parikshio is used by many
 * institutes at once, so one teacher must never read, change or delete another
 * teacher's work. Anything owned by someone else answers 404, the same as
 * something that does not exist, so ids cannot be probed.
 */
function isMine(req: AuthedRequest, ownerId: string | undefined): boolean {
  return !!ownerId && ownerId === req.user!.id;
}

function myExam(req: AuthedRequest, id: unknown = req.params.id): Exam | undefined {
  const exam = db.examById(String(id ?? ''));
  return exam && isMine(req, exam.adminId) ? exam : undefined;
}

function myQuestion(req: AuthedRequest, id: unknown): Question | undefined {
  const question = db.questionById(String(id ?? ''));
  return question && isMine(req, question.createdBy) ? question : undefined;
}

function myPaper(req: AuthedRequest, id: unknown): Paper | undefined {
  const paper = db.paperById(String(id ?? ''));
  return paper && isMine(req, paper.uploadedBy) ? paper : undefined;
}

/** A response is the faculty member's when it was given in one of their sessions. */
function myResponse(req: AuthedRequest, id: unknown): ExamResponse | undefined {
  const response = db.responseById(String(id ?? ''));
  if (!response) return undefined;
  return myExam(req, response.examId) ? response : undefined;
}

function myExams(req: AuthedRequest): Exam[] {
  return db.exams().filter((exam) => isMine(req, exam.adminId));
}

/** Every response grouped by session in one pass, instead of one full scan per session. */
function responsesByExamIds(examIds: Set<string>): Map<string, ExamResponse[]> {
  const grouped = new Map<string, ExamResponse[]>();
  for (const response of store.responses) {
    if (!examIds.has(response.examId)) continue;
    const list = grouped.get(response.examId);
    if (list) list.push(response);
    else grouped.set(response.examId, [response]);
  }
  return grouped;
}

/** Ends every live connection of an account (after its password changes). */
function disconnectSockets(userId: string): void {
  ioInstance()?.in(userRoom(userId)).disconnectSockets(true);
}

// ── Auth ───────────────────────────────────────────────────────
/**
 * Generic reply used for both "email not found" and "email sent" so the
 * endpoint can't be used to discover which addresses have accounts.
 */
const RESET_SENT_MESSAGE =
  'If that email has an account, a password reset link is on its way. Check your inbox and spam folder.';

function sanitiseName(value: unknown, fallback = 'User'): string {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  return name.slice(0, 80) || fallback;
}

function sanitiseEmail(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().slice(0, 160);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * The log-in page has a Student tab and a Faculty & admin tab. Each one only
 * opens its own kind of account: correct credentials on the wrong tab are
 * refused (no session is issued) with a pointer to the right tab.
 * Requests that do not say which tab (older clients, scripts) are not checked.
 */
type Portal = 'student' | 'faculty';
const portalFrom = (value: unknown): Portal | null => (value === 'student' || value === 'faculty' ? value : null);

function wrongPortal(user: StoredUser, portal: Portal | null): { error: string; code: string; portal: Portal } | null {
  if (!portal) return null;
  const belongs: Portal = user.role === 'admin' ? 'faculty' : 'student';
  if (belongs === portal) return null;
  return belongs === 'student'
    ? {
        error: 'This is a student account. Switch to the Student tab to log in.',
        code: 'auth/wrong-portal',
        portal: 'student'
      }
    : {
        error: 'This is a faculty account. Switch to the Faculty & admin tab to log in.',
        code: 'auth/wrong-portal',
        portal: 'faculty'
      };
}
const classroomLimiter = createRateLimiter({
  name: 'google-classroom',
  windowMs: 60_000,
  max: 20,
  keyFor: (req) => (req as AuthedRequest).user?.id ?? clientIp(req),
  message: 'Too many Google Classroom requests — wait a minute and try again.'
});

/** Could not reach Google at all (DNS, connection reset, timeout). */
function isNetworkFailure(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name ?? '';
  return name === 'TimeoutError' || name === 'AbortError' || (error instanceof TypeError && /fetch failed/i.test(error.message));
}

/** What a teacher is told when a Classroom call fails, and with which status. */
function classroomFailure(error: unknown): { status: number; error: string; code: string } | null {
  if (error instanceof ClassroomError) return { status: error.status, error: error.message, code: error.code };
  if (isNetworkFailure(error)) {
    return { status: 504, error: 'Google Classroom did not answer in time. Try again in a minute.', code: 'classroom/unreachable' };
  }
  return null;
}

/**
 * Classroom routes answer with the reason a call failed ("connect first",
 * "access expired — reconnect", "enable the Classroom API") instead of the
 * generic 500, which hid exactly the message the teacher needed.
 */
function classroomRoute(handler: (req: AuthedRequest, res: ExpressResponse) => Promise<unknown>): RequestHandler {
  return asyncRoute(async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      const failure = classroomFailure(error);
      if (!failure || res.headersSent) return next(error);
      if (failure.status >= 500) console.warn(`[classroom] ${req.method} ${req.path}: ${failure.error}`);
      res.status(failure.status).json({ error: failure.error, code: failure.code });
    }
  });
}

api.post('/auth/login', loginIpGuard, loginEmailGuard, asyncRoute(async (req, res) => {
  const email = sanitiseEmail(req.body?.email);
  const password = String(req.body?.password ?? '');
  const ip = clientIp(req);

  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
  if (password.length > 256) return res.status(400).json({ error: 'Incorrect email or password.' });

  const user = db.userByEmail(email);
  if (isProd && isDemoAccountEmail(email)) {
    penaliseLogin(ip, email);
    recordAudit({
      action: 'auth.login_failed',
      actorId: user?.id ?? null,
      actorName: email,
      detail: 'unavailable demo account',
      ip
    });
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }
  // An unknown email still costs a full password check, so the reply time
  // does not tell anyone which addresses have accounts.
  const passwordOk = user ? await verifyPasswordAsync(password, user.passwordHash) : (await burnPasswordCheck(password), false);
  if (!user || !passwordOk) {
    // Only wrong credentials advance the throttle — successful sign-ins are free,
    // so a classroom sharing one IP never locks itself out.
    penaliseLogin(ip, email);
    recordAudit({
      action: 'auth.login_failed',
      actorId: user?.id ?? null,
      actorName: email,
      detail: user ? 'wrong password' : 'unknown email',
      ip
    });
    // Nudge Google-only accounts towards the right button instead of a dead end.
    if (user && !user.passwordHash && user.googleId) {
      return res.status(401).json({
        error: 'This account uses Google sign-in. Use the "Continue with Google" button.',
        code: 'auth/use-google'
      });
    }
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }

  if (user.suspended) {
    recordAudit({ action: 'auth.login_failed', actorId: user.id, actorName: user.name, detail: 'account suspended', ip });
    return res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'auth/suspended' });
  }

  const misplaced = wrongPortal(user, portalFrom(req.body?.portal));
  if (misplaced) {
    // The password was right, so this does not count towards the lock-out.
    recordAudit({
      action: 'auth.login_wrong_portal',
      actorId: user.id,
      actorName: user.name,
      detail: `role=${user.role} tried the ${misplaced.portal === 'student' ? 'faculty' : 'student'} tab`,
      ip
    });
    return res.status(403).json(misplaced);
  }

  user.lastLoginAt = Date.now();
  persist('users', asPersistable(user));
  clearLoginPenalties(ip, email);
  recordAudit({
    action: 'auth.login',
    actorId: user.id,
    actorName: user.name,
    detail: `role=${user.role}`,
    ip
  });
  return res.json(issueSession(user));
}));

api.get('/auth/me', authenticate, (req: AuthedRequest, res) => {
  return res.json({ user: req.user });
});

/**
 * Demo credentials for the seeded accounts. These are real, working logins, so
 * the route exists only outside production — otherwise it would hand an admin
 * session to anyone who knows the URL.
 */
api.get('/auth/demo', (_req, res) => {
  if (isProd) return res.status(404).json({ error: 'Not found' });
  res.json({
    admin: { email: DEMO_ACCOUNT_EMAILS.admin, password: 'admin123' },
    student: { email: DEMO_ACCOUNT_EMAILS.aarav, password: 'student123' }
  });
});

/** Tells the client which optional auth providers are actually configured. */
api.get('/auth/providers', (_req, res) => {
  res.json({ google: config.firebase.enabled, password: true });
});

// ── Google Classroom ───────────────────────────────────────────
api.get('/classroom/status', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const user = db.userById(req.user!.id);
  if (!user) return res.status(401).json({ error: 'Faculty account is no longer available.' });
  res.json({ classroom: classroomStatus(user) });
});

api.post('/classroom/oauth/start', authenticate, requireRole('admin'), classroomLimiter, (req: AuthedRequest, res) => {
  const user = db.userById(req.user!.id);
  if (!user) return res.status(401).json({ error: 'Faculty account is no longer available.' });
  const examId = String(req.body?.examId ?? '');
  const exam = examId ? db.examById(examId) : undefined;
  if (examId && (!exam || exam.adminId !== user.id)) {
    return res.status(404).json({ error: 'Exam not found.' });
  }
  const returnTo = exam ? `/admin/exams/${encodeURIComponent(exam.id)}` : '/admin/exams';
  try {
    return res.json({ authorizationUrl: createClassroomAuthorizationUrl(user, returnTo) });
  } catch (error) {
    return res.status(503).json({ error: error instanceof Error ? error.message : 'Google Classroom is unavailable.' });
  }
});

api.get('/classroom/oauth/callback', asyncRoute(async (req: AuthedRequest, res) => {
  const state = String(req.query.state ?? '');
  const providerError = String(req.query.error ?? '');
  if (providerError) {
    const pending = discardClassroomAuthorization(state);
    const base = config.appBaseUrl || `http://localhost:${config.port}`;
    return res.redirect(`${base}${pending?.returnTo ?? '/admin/exams'}?classroom=denied`);
  }
  try {
    const pending = await finishClassroomAuthorization(state, String(req.query.code ?? ''));
    const base = config.appBaseUrl || `http://localhost:${config.port}`;
    return res.redirect(`${base}${pending.returnTo}?classroom=connected`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    console.warn('[classroom] OAuth callback failed:', reason);
    const base = config.appBaseUrl || `http://localhost:${config.port}`;
    // The reason is a short fixed code, never Google's raw text, so nothing can be injected into the page.
    const code = /expired|already used/i.test(reason)
      ? 'expired'
      : /refresh token/i.test(reason)
        ? 'no-refresh-token'
        : /redirect/i.test(reason)
          ? 'redirect'
          : 'failed';
    return res.redirect(`${base}/admin/exams?classroom=error&reason=${code}`);
  }
}));

api.post('/classroom/disconnect', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const user = db.userById(req.user!.id);
  if (!user) return res.status(401).json({ error: 'Faculty account is no longer available.' });
  disconnectClassroom(user);
  res.json({ classroom: classroomStatus(user) });
});

api.get('/classroom/courses', authenticate, requireRole('admin'), classroomLimiter, classroomRoute(async (req: AuthedRequest, res) => {
  const user = db.userById(req.user!.id);
  if (!user) return res.status(401).json({ error: 'Faculty account is no longer available.' });
  res.json({ courses: await listClassroomCourses(user) });
}));

api.post('/exams/:id/classroom/course', authenticate, requireRole('admin'), classroomLimiter, classroomRoute(async (req: AuthedRequest, res) => {
  const exam = db.examById(req.params.id);
  if (!exam || exam.adminId !== req.user!.id) return res.status(404).json({ error: 'Exam not found.' });
  if (exam.classroomCourseWorkId) {
    return res.status(409).json({ error: 'This exam already has a Classroom coursework item; keep the existing course link for safe retries.' });
  }
  const courseId = String(req.body?.courseId ?? '').trim().slice(0, 256);
  if (!courseId) return res.status(400).json({ error: 'Select a Google Classroom course.' });
  const user = db.userById(req.user!.id);
  if (!user) return res.status(401).json({ error: 'Faculty account is no longer available.' });
  const course = await getClassroomCourse(user, courseId);
  if (!course) return res.status(404).json({ error: 'That active course is not available to the connected teacher.' });
  exam.classroomCourseId = course.id;
  exam.classroomCourseName = course.section ? `${course.name} · ${course.section}` : course.name;
  exam.classroomPublishStatus = undefined;
  exam.classroomPublishError = undefined;
  exam.classroomPublishedAt = undefined;
  persist('exams', asPersistable(exam));
  res.json({ exam });
}));

api.post('/exams/:id/classroom/sync-roster', authenticate, requireRole('admin'), classroomLimiter, classroomRoute(async (req: AuthedRequest, res) => {
  const exam = db.examById(req.params.id);
  if (!exam || exam.adminId !== req.user!.id) return res.status(404).json({ error: 'Exam not found.' });
  if (!exam.classroomCourseId) return res.status(409).json({ error: 'Link a Google Classroom course to this exam first.' });
  const user = db.userById(req.user!.id);
  if (!user) return res.status(401).json({ error: 'Faculty account is no longer available.' });
  const roster = await listClassroomRoster(user, exam.classroomCourseId);
  const studentsByEmail = new Map(
    store.users.filter((student) => student.role === 'student').map((student) => [student.email.toLowerCase(), student])
  );
  const syncedRoster = roster.map((student) => ({
    ...student,
    studentId: studentsByEmail.get(student.email)?.id ?? null
  }));
  res.json({
    courseId: exam.classroomCourseId,
    courseName: exam.classroomCourseName,
    roster: syncedRoster,
    matchedCount: syncedRoster.filter((student) => student.studentId).length,
    unmatchedCount: syncedRoster.filter((student) => !student.studentId).length
  });
}));

api.post('/exams/:id/classroom/publish-results', authenticate, requireRole('admin'), classroomLimiter, asyncRoute(async (req: AuthedRequest, res) => {
  const exam = db.examById(req.params.id);
  if (!exam || exam.adminId !== req.user!.id) return res.status(404).json({ error: 'Exam not found.' });
  try {
    const result = await publishExamResults(exam);
    exam.classroomPublishStatus = 'published';
    exam.classroomPublishError = undefined;
    exam.classroomPublishedAt = result.publishedAt;
    persist('exams', asPersistable(exam));
    res.json({ classroom: result, exam });
  } catch (error) {
    const failure = classroomFailure(error);
    if (!failure) console.error('[classroom] publish failed:', error);
    const message = failure?.error ?? 'Could not publish Google Classroom results.';
    exam.classroomPublishStatus = 'failed';
    exam.classroomPublishError = message.slice(0, 500);
    persist('exams', asPersistable(exam));
    res.status(failure?.status ?? 502).json({ error: message, code: failure?.code ?? 'classroom/failed', classroom: { status: 'failed' } });
  }
}));

api.post('/auth/register', registerLimiter, asyncRoute(async (req, res) => {
  const name = sanitiseName(req.body?.name, '');
  const email = sanitiseEmail(req.body?.email);
  const password = String(req.body?.password ?? '');
  if (req.body?.role === 'admin') {
    return res.status(403).json({ error: 'Faculty accounts must be provisioned by an administrator.' });
  }
  const role = 'student' as const;
  const org = cleanOrg(req.body?.org);
  const ip = clientIp(req);

  if (!name) return res.status(400).json({ error: 'Full name is required' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  const orgIssue = orgProblem(org);
  if (orgIssue) return res.status(400).json({ error: orgIssue, code: 'auth/org-required' });
  if (isProd && isDemoAccountEmail(email)) {
    return res.status(409).json({ error: 'This email is not available for public registration.' });
  }
  const weak = passwordProblem(password);
  if (weak) return res.status(400).json({ error: weak });
  if (db.userByEmail(email)) {
    return res.status(409).json({ error: 'This email is already registered. Try logging in instead.' });
  }

  const passwordHash = await hashPasswordAsync(password);
  // Two sign-ups for the same address can race while the hash is computed.
  if (db.userByEmail(email)) {
    return res.status(409).json({ error: 'This email is already registered. Try logging in instead.' });
  }
  const user: StoredUser = {
    id: uid('stu_'),
    name,
    email,
    role,
    org,
    passwordHash,
    createdAt: Date.now(),
    emailVerified: false,
    tokenVersion: 0,
    lastLoginAt: Date.now()
  };
  // Assigned right before the push (no await in between), so two sign-ups cannot draw the same ID.
  ensureStudentCode(user);
  store.users.push(user);
  persist('users', asPersistable(user));
  recordAudit({
    action: 'auth.register',
    actorId: user.id,
    actorName: user.name,
    detail: `role=${role} org=${org} studentId=${user.studentCode ?? '-'}`,
    ip
  });
  res.status(201).json(issueSession(user));
}));

/**
 * Google sign-in.
 * The browser completes the Firebase popup flow and posts the resulting ID
 * token here; we verify it against Google's public certificates before trusting
 * any claim. First-time users are provisioned, returning users are linked.
 */
api.post('/auth/google', googleLimiter, asyncRoute(async (req, res) => {
  const ip = clientIp(req);
  if (req.body?.role === 'admin') {
    return res.status(403).json({ error: 'Faculty accounts must be provisioned by an administrator.' });
  }
  if (!config.firebase.enabled) {
    return res.status(503).json({
      error: 'Google sign-in is not configured on this server yet.',
      code: 'auth/google-disabled'
    });
  }

  const idToken = String(req.body?.idToken ?? '');
  const verified = await verifyFirebaseIdToken(idToken);
  if (!verified.ok) {
    recordAudit({ action: 'auth.google_failed', actorId: null, actorName: 'google', detail: verified.error, ip });
    return res.status(401).json({ error: verified.error });
  }

  const { googleId, email, name, picture, emailVerified } = verified.identity;

  if (isProd && isDemoAccountEmail(email)) {
    recordAudit({
      action: 'auth.google_failed',
      actorId: null,
      actorName: email,
      detail: 'unavailable demo account',
      ip
    });
    return res.status(403).json({ error: 'This account is not available.' });
  }

  let user = db.userByGoogleId(googleId) ?? db.userByEmail(email);
  let created = false;

  if (user?.suspended) {
    recordAudit({ action: 'auth.google_failed', actorId: user.id, actorName: email, detail: 'account suspended', ip });
    return res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'auth/suspended' });
  }

  if (user) {
    const misplaced = wrongPortal(user, portalFrom(req.body?.portal));
    if (misplaced) {
      recordAudit({
        action: 'auth.login_wrong_portal',
        actorId: user.id,
        actorName: user.name,
        detail: `google; role=${user.role} tried the ${misplaced.portal === 'student' ? 'faculty' : 'student'} tab`,
        ip
      });
      return res.status(403).json(misplaced);
    }
  }

  if (!user && req.body?.mode === 'signin') {
    // The faculty tab signs in only: a Google account with no Parikshio
    // account must not quietly become a new student account.
    recordAudit({ action: 'auth.google_failed', actorId: null, actorName: email, detail: 'no account (sign-in only)', ip });
    return res.status(404).json({
      error:
        'No Parikshio account uses this Google address. Faculty accounts are created on request — use “Request access” below, or log in with email.',
      code: 'auth/no-account'
    });
  }

  if (!user) {
    // A new account needs its institute / class, which only the sign-up page asks for.
    const newOrg = cleanOrg(req.body?.org);
    if (orgProblem(newOrg)) {
      recordAudit({ action: 'auth.google_failed', actorId: null, actorName: email, detail: 'no account and no institute', ip });
      return res.status(400).json({
        error:
          'No Parikshio account uses this Google address yet. Create a student account first: it asks for your institute, college, school or class.',
        code: 'auth/org-required'
      });
    }
    user = {
      id: uid('stu_'),
      name: sanitiseName(name, email.split('@')[0]),
      email,
      role: 'student',
      org: newOrg,
      // No password — this account signs in with Google only until it sets one.
      passwordHash: '',
      createdAt: Date.now(),
      googleId,
      avatarUrl: picture || undefined,
      emailVerified,
      tokenVersion: 0
    };
    ensureStudentCode(user);
    store.users.push(user);
    created = true;
  } else {
    // Link Google to an existing email/password account on first Google login.
    user.googleId ??= googleId;
    if (picture) user.avatarUrl = picture;
    if (emailVerified) user.emailVerified = true;
    // A student account from before Student IDs existed gets one now at the latest.
    ensureStudentCode(user);
  }

  user.lastLoginAt = Date.now();
  persist('users', asPersistable(user));
  recordAudit({
    action: created ? 'auth.google_register' : 'auth.google_login',
    actorId: user.id,
    actorName: user.name,
    detail: `role=${user.role}`,
    ip
  });

  res.status(created ? 201 : 200).json({ ...issueSession(user), created });
}));

/** Step 1 of password recovery — issues a single-use, 30-minute token. */
api.post('/auth/forgot-password', forgotPasswordLimiter, forgotPasswordEmailLimiter, asyncRoute(async (req, res) => {
  const email = sanitiseEmail(req.body?.email);
  const ip = clientIp(req);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });

  const user = db.userByEmail(email);
  if (!user || user.suspended) {
    recordAudit({
      action: 'auth.forgot_unknown',
      actorId: user?.id ?? null,
      actorName: email,
      detail: user ? 'account suspended' : 'no account',
      ip
    });
    return res.json({ ok: true, message: RESET_SENT_MESSAGE });
  }

  // Invalidate any outstanding tokens so only the newest link works.
  store.passwordResets
    .filter((r) => r.userId === user.id && !r.usedAt)
    .forEach((r) => {
      r.usedAt = Date.now();
      persist('passwordResets', asPersistable(r));
    });

  const { token, tokenHash } = createResetToken();
  const record: PasswordReset = {
    id: uid('prs_'),
    userId: user.id,
    tokenHash,
    expiresAt: Date.now() + config.passwordResetTtlMs,
    requestedIp: ip,
    createdAt: Date.now()
  };
  store.passwordResets.push(record);
  persist('passwordResets', asPersistable(record));
  recordAudit({
    action: 'auth.forgot_requested',
    actorId: user.id,
    actorName: user.name,
    detail: 'reset link issued',
    ip
  });

  const link = `/reset-password?token=${token}&email=${encodeURIComponent(user.email)}`;

  const resetUrl = `${config.appBaseUrl || `${req.protocol}://${req.get('host') ?? `localhost:${config.port}`}`}${link}`;

  // Deliver the link by email when Brevo is configured (dev or prod).
  if (emailEnabled()) {
    const result = await sendPasswordResetEmail(user.email, user.name, resetUrl);
    if (result.ok) {
      recordAudit({
        action: 'auth.forgot_email_sent',
        actorId: user.id,
        actorName: user.name,
        detail: 'reset link emailed via brevo',
        ip
      });
    } else {
      // Never fail the request (that would reveal account existence / block the
      // user); log the reason so a misconfigured key is diagnosable.
      console.warn(`[email] password-reset send failed for ${user.email}: ${result.error}`);
      recordAudit({
        action: 'auth.forgot_email_failed',
        actorId: user.id,
        actorName: user.name,
        detail: `brevo send failed: ${result.error ?? 'unknown'}`,
        ip
      });
    }
  }

  // Without an email transport configured, surface the link in dev so the flow
  // stays usable end-to-end; in production it is never returned.
  if (!isProd && !emailEnabled()) {
    console.log(`\n  🔑 Password reset link for ${user.email}:\n     ${resetUrl}\n`);
    return res.json({ ok: true, message: RESET_SENT_MESSAGE, devLink: link });
  }
  return res.json({ ok: true, message: RESET_SENT_MESSAGE });
}));

/** Step 2 — consumes the token and sets the new password. */
api.post('/auth/reset-password', resetPasswordLimiter, asyncRoute(async (req, res) => {
  const token = String(req.body?.token ?? '');
  const password = String(req.body?.password ?? '');
  const ip = clientIp(req);

  if (!token) return res.status(400).json({ error: 'Reset token is missing' });
  const weak = passwordProblem(password);
  if (weak) return res.status(400).json({ error: weak });

  const record = db.resetByTokenHash(hashToken(token));
  if (!record || record.usedAt || record.expiresAt < Date.now()) {
    recordAudit({
      action: 'auth.reset_failed',
      actorId: record?.userId ?? null,
      actorName: 'reset',
      detail: !record ? 'unknown token' : record.usedAt ? 'token already used' : 'token expired',
      ip
    });
    return res.status(400).json({
      error: 'This reset link is invalid or has expired. Request a new one.',
      code: 'auth/reset-invalid'
    });
  }

  const user = db.userById(record.userId);
  if (!user) return res.status(400).json({ error: 'That account no longer exists' });
  if (user.suspended) return res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'auth/suspended' });

  user.passwordHash = await hashPasswordAsync(password);
  // Bump the session generation so every existing JWT for this user dies.
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  // Opening the emailed link proves the person controls this address.
  user.emailVerified = true;
  user.lastLoginAt = Date.now();
  record.usedAt = Date.now();
  persist('users', asPersistable(user));
  persist('passwordResets', asPersistable(record));
  // Open live connections were authorised by the old password too.
  disconnectSockets(user.id);
  recordAudit({
    action: 'auth.reset_completed',
    actorId: user.id,
    actorName: user.name,
    detail: 'password changed via reset link; all sessions revoked',
    ip
  });

  res.json({ ok: true, ...issueSession(user) });
}));

/** Signed-in password change. Requires the current password unless none is set. */
api.post('/auth/change-password', authenticate, asyncRoute(async (req: AuthedRequest, res) => {
  const user = db.userById(req.user!.id);
  if (!user) return res.status(404).json({ error: 'Account not found' });

  const currentPassword = String(req.body?.currentPassword ?? '');
  const nextPassword = String(req.body?.password ?? '');
  const ip = clientIp(req);

  // Google-only accounts have no password yet, so they can set one directly.
  if (user.passwordHash && !(await verifyPasswordAsync(currentPassword, user.passwordHash))) {
    recordAudit({
      action: 'auth.change_password_failed',
      actorId: user.id,
      actorName: user.name,
      detail: 'current password incorrect',
      ip
    });
    return res.status(401).json({ error: 'Your current password is incorrect' });
  }
  const weak = passwordProblem(nextPassword);
  if (weak) return res.status(400).json({ error: weak });

  user.passwordHash = await hashPasswordAsync(nextPassword);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  persist('users', asPersistable(user));
  // Other devices' live connections were opened with the old session.
  disconnectSockets(user.id);
  recordAudit({
    action: 'auth.change_password',
    actorId: user.id,
    actorName: user.name,
    detail: 'password changed; other sessions revoked',
    ip
  });
  res.json({ ok: true, ...issueSession(user) });
}));

/** Security trail of the signed-in faculty member's own actions. */
api.get('/admin/audit', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  // `Number('abc')` is NaN, and `slice(-NaN)` returns the whole buffer — so the
  // 500-entry cap has to be applied to a known-finite number.
  const requested = Number(req.query.limit ?? 100);
  const limit = Number.isFinite(requested) ? Math.min(500, Math.max(1, Math.trunc(requested))) : 100;
  // The full log holds every user's email and IP address; faculty see only their own entries.
  const entries = listAudit(2000).filter((entry) => entry.actorId === req.user!.id).slice(0, limit);
  res.json({ entries });
});

// ── Admin: overview ────────────────────────────────────────────
api.get('/admin/overview', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  // Everything here is the signed-in faculty member's own work.
  const questions = store.questions.filter((q) => isMine(req, q.createdBy));
  const exams = myExams(req);
  const byExam = responsesByExamIds(new Set(exams.map((exam) => exam.id)));
  const responses = [...byExam.values()].flat();
  const examById = new Map(exams.map((exam) => [exam.id, exam]));
  const byType = QUESTION_TYPES.map((type) => ({
    type,
    count: questions.filter((q) => q.type === type).length
  }));
  let gradedCount = 0;
  let correctCount = 0;
  let pendingReviews = 0;
  let aiGraded = 0;
  const studentIds = new Set<string>();
  for (const r of responses) {
    studentIds.add(r.studentId);
    if (r.grade === 'pending') pendingReviews++;
    else gradedCount++;
    if (r.grade === 'correct') correctCount++;
    if (r.gradedBy === 'ai') aiGraded++;
  }
  const accuracy = gradedCount ? Math.round((correctCount / gradedCount) * 100) : 0;

  const rows = exams.map((exam) => {
    const rowsForExam = byExam.get(exam.id) ?? [];
    const participants = new Set(rowsForExam.map((r) => r.studentId)).size;
    const avgScore = participants
      ? Number((rowsForExam.reduce((a, b) => a + b.awarded, 0) / participants).toFixed(1))
      : 0;
    return {
      ...exam,
      participation: participants,
      avgScore,
      pushedCount: deliveredCount(exam)
    };
  });

  const recentActivity = [...responses]
    .sort((a, b) => b.submittedAt - a.submittedAt)
    .slice(0, 8)
    .map((r) => {
      const exam = examById.get(r.examId);
      return {
        id: r.id,
        studentName: r.studentName,
        grade: r.grade,
        awarded: r.awarded,
        latencyMs: r.latencyMs,
        examTitle: exam?.title ?? 'Exam',
        submittedAt: r.submittedAt
      };
    });

  const fastest = responses
    .filter((r) => r.grade === 'correct')
    .sort((a, b) => a.latencyMs - b.latencyMs)
    .slice(0, 5)
    .map((r) => ({ studentName: r.studentName, latencyMs: r.latencyMs, examId: r.examId }));

  res.json({
    stats: {
      questions: questions.length,
      exams: exams.length,
      liveExams: exams.filter((e) => e.status === 'live').length,
      // Students who have answered in this faculty member's sessions.
      students: studentIds.size,
      responses: responses.length,
      accuracy,
      pendingReviews,
      aiGraded
    },
    grading: gradingStatus(),
    byType,
    // Real per-session accuracy for the grading-health sparkline.
    accuracyTrend: accuracyTrend(exams, byExam),
    exams: rows,
    recentActivity,
    fastest,
    infra: {
      mongo: mongoReady() ? 'connected' : 'ephemeral (set MONGODB_URI)',
      redis: cache.stats()
    }
  });
}));

// ── Admin: advanced analytics ─────────────────────────────────
/**
 * Trends, learning gaps and predictive risk across the signed-in faculty
 * member's own sessions. `days` = 30 | 90 | 365 | all (default 90);
 * `subject` narrows it to one of their subjects.
 */
api.get('/admin/insights', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const rawDays = String(req.query.days ?? '90');
  const rangeDays =
    rawDays === 'all' ? null : (INSIGHT_RANGES as readonly number[]).includes(Number(rawDays)) ? Number(rawDays) : 90;
  const exams = myExams(req);
  const requested = typeof req.query.subject === 'string' ? req.query.subject.slice(0, 200).trim() : '';
  const subject = requested && exams.some((exam) => exam.subject.trim() === requested) ? requested : null;
  const examIds = new Set(exams.map((exam) => exam.id));
  const responses = store.responses.filter((r) => examIds.has(r.examId));
  const used = new Set(responses.map((r) => r.questionId));
  const questions = new Map(store.questions.filter((q) => used.has(q.id)).map((q) => [q.id, q]));
  const studentIds = new Set(responses.map((r) => r.studentId));
  const studentCodes = new Map(
    store.users
      .filter((u) => studentIds.has(u.id) && u.studentCode)
      .map((u) => [u.id, u.studentCode as string])
  );
  res.json({
    insights: buildInsights({ exams, questions, responses, studentCodes, now: Date.now(), rangeDays, subject })
  });
});

// ── Admin: question bank ──────────────────────────────────────
api.get('/questions', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 200) : undefined);
  const rows = db
    .questions({
      type: text(req.query.type),
      search: text(req.query.q),
      topic: text(req.query.topic),
      paper: text(req.query.paper)
    })
    .filter((q) => isMine(req, q.createdBy));
  res.json({ questions: rows });
});

/** Integer coercion that refuses NaN/Infinity instead of silently propagating it. */
function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

/** Marks come in quarter steps (¼, ½, ¾ mark questions are common), never NaN. */
function halfOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && Number.isInteger(Math.round(n * 1e6) / 1e6 * 4) ? n : null;
}

const MAX_PROMPT_CHARS = 10_000;
const MAX_OPTIONS = 26;
const MAX_ACCEPTED = 50;
const MAX_ANSWER_CHARS = 1_000;
const MAX_POINTS = 1_000;
const MIN_TIMER_SECONDS = 5;
const MAX_TIMER_SECONDS = 3_600;
const MAX_MIN_ANSWER_WORDS = 2_000;

/**
 * `allowMissingKey` lets an edit that does not touch the answer key (timer,
 * points, topic…) go through on a question imported without one. The key
 * stays missing instead of the edit being refused, or a True/False key being
 * silently set to "True".
 */
function validateQuestion(input: Partial<QuestionInput>, options: { allowMissingKey?: boolean } = {}): string | null {
  const allowMissingKey = options.allowMissingKey === true;
  if (!input.prompt || !String(input.prompt).trim()) return 'Question prompt is required';
  if (String(input.prompt).length > MAX_PROMPT_CHARS)
    return `Question prompt must be under ${MAX_PROMPT_CHARS} characters`;
  if (!input.type || !QUESTION_TYPES.includes(input.type)) return 'Invalid question type';

  if (input.type === 'mcq') {
    const options = (input.options ?? []).filter((o) => String(o).trim());
    if (options.length < 2) return 'Multiple choice needs at least 2 options';
    if (options.length > MAX_OPTIONS) return `Multiple choice allows at most ${MAX_OPTIONS} options`;
    if (options.some((o) => String(o).length > MAX_ANSWER_CHARS))
      return `Each option must be under ${MAX_ANSWER_CHARS} characters`;
    const keyMissing = input.correctOptionIndex === null || input.correctOptionIndex === undefined;
    if (keyMissing && !allowMissingKey) return 'Select the correct option';
    // A non-integer or out-of-range index leaves the question with no reachable
    // correct answer, so every student would silently score zero.
    if (!keyMissing) {
      const idx = intOrNull(input.correctOptionIndex);
      if (idx === null || idx < 0 || idx >= options.length) return 'Correct option is out of range';
    }
  }

  if (input.type === 'truefalse') {
    const keyMissing = input.correctOptionIndex === null || input.correctOptionIndex === undefined;
    if (!(keyMissing && allowMissingKey)) {
      const idx = intOrNull(input.correctOptionIndex ?? 0);
      if (idx === null || (idx !== 0 && idx !== 1)) return 'Pick either True or False as the answer';
    }
  }

  if (['fill', 'short', 'long'].includes(input.type)) {
    const accepted = (input.acceptedAnswers ?? []).filter((a) => String(a).trim());
    // Unkeyed blanks wait for a teacher or an approved key.
    if (input.type === 'short' && accepted.length === 0 && !aiGradingEnabled() && !allowMissingKey)
      return 'Add at least one accepted answer (or enable AI grading with GEMINI_API_KEY)';
    if (accepted.length > MAX_ACCEPTED) return `At most ${MAX_ACCEPTED} accepted answers`;
    if (accepted.some((a) => String(a).length > MAX_ANSWER_CHARS))
      return `Each accepted answer must be under ${MAX_ANSWER_CHARS} characters`;
  }

  const points = halfOrNull(input.points);
  if (points === null || points <= 0) return 'Points must be greater than zero, in steps of 0.25 (e.g. 0.75, 1, 2.5)';
  if (points > MAX_POINTS) return `Points must be ${MAX_POINTS} or fewer`;

  // Optional word floor for full marks on short / long answers (empty = automatic).
  if (isSubjective(input.type) && input.minAnswerWords !== undefined && input.minAnswerWords !== null && String(input.minAnswerWords) !== '') {
    const words = intOrNull(input.minAnswerWords);
    if (words === null || words < 0 || words > MAX_MIN_ANSWER_WORDS)
      return `Minimum words must be a whole number from 0 to ${MAX_MIN_ANSWER_WORDS}`;
  }

  const timer = intOrNull(input.timerSeconds);
  if (timer === null || timer < MIN_TIMER_SECONDS)
    return `Timer must be a whole number of at least ${MIN_TIMER_SECONDS} seconds`;
  if (timer > MAX_TIMER_SECONDS) return `Timer must be ${MAX_TIMER_SECONDS} seconds or fewer`;

  return null;
}

/**
 * Drops blank option slots and moves the answer key with them.
 *
 * Without the remap, saving a question whose second option was left empty
 * shifted every later option up one place while `correctOptionIndex` stayed
 * put — so the question bank highlighted one option and grading accepted a
 * different one. The edit form seeds empty slots, so this happens on an
 * ordinary edit, not just a malformed import.
 */
export function compactOptions(
  options: readonly unknown[] | undefined,
  correctOptionIndex: number | null | undefined
): { options: string[]; correctOptionIndex: number | null } {
  const kept: { text: string; from: number }[] = [];
  (options ?? []).forEach((option, i) => {
    const text = String(option ?? '').trim();
    if (text) kept.push({ text, from: i });
  });
  if (correctOptionIndex === null || correctOptionIndex === undefined || !Number.isInteger(Number(correctOptionIndex))) {
    return { options: kept.map((o) => o.text), correctOptionIndex: null };
  }
  const moved = kept.findIndex((o) => o.from === Number(correctOptionIndex));
  return { options: kept.map((o) => o.text), correctOptionIndex: moved < 0 ? null : moved };
}

/**
 * Builds the stored shape from already-validated input. Both create and update
 * go through this, so a `PATCH` can never write a field the validator did not see.
 */
function questionFieldsFrom(input: QuestionInput, options: { allowMissingKey?: boolean } = {}) {
  const keyMissing = input.correctOptionIndex === null || input.correctOptionIndex === undefined;
  const mcq = input.type === 'mcq' ? compactOptions(input.options, input.correctOptionIndex) : null;
  return {
    type: input.type,
    prompt: String(input.prompt).trim(),
    topic: String(input.topic ?? 'General').trim().slice(0, 80) || 'General',
    difficulty: (['easy', 'medium', 'hard'] as const).includes(input.difficulty) ? input.difficulty : 'medium',
    options: input.type === 'truefalse' ? ['True', 'False'] : mcq ? mcq.options : [],
    correctOptionIndex:
      input.type === 'mcq'
        ? keyMissing && options.allowMissingKey
          ? null
          : mcq!.correctOptionIndex
        : input.type === 'truefalse'
          ? keyMissing && options.allowMissingKey
            ? null
            : Number(input.correctOptionIndex ?? 0)
          : null,
    acceptedAnswers:
      input.type === 'mcq' || input.type === 'truefalse'
        ? []
        : (input.acceptedAnswers ?? []).map((a) => String(a).trim()).filter(Boolean),
    points: Number(input.points),
    timerSeconds: Number(input.timerSeconds),
    explanation: String(input.explanation ?? '').slice(0, MAX_PROMPT_CHARS),
    // `undefined` (removed from the stored document) means "derive it from the marks".
    minAnswerWords:
      isSubjective(input.type) &&
      input.minAnswerWords !== undefined &&
      input.minAnswerWords !== null &&
      String(input.minAnswerWords) !== ''
        ? Number(input.minAnswerWords)
        : undefined
  };
}

/**
 * An edit keeps a missing answer key missing when the question has none yet
 * and the edit does not set one (it only changes the timer, points, topic…).
 */
function keepsMissingKey(question: Question, body: unknown): boolean {
  const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const touchesKey = ['type', 'options', 'correctOptionIndex', 'acceptedAnswers'].some((k) => k in fields);
  return !touchesKey && answerKeyStatus(question, aiGradingEnabled()) === 'missing';
}

api.post('/questions', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const input = req.body as QuestionInput;
  const error = validateQuestion(input);
  if (error) return res.status(400).json({ error });

  const question: Question = {
    id: uid('q_'),
    ...questionFieldsFrom(input),
    createdBy: req.user!.id,
    createdAt: Date.now()
  };
  store.questions.push(question);
  persist('questions', asPersistable(question));
  res.status(201).json({ question });
});

/** The parts of a question that decide how an answer is marked. */
function keySignature(q: Question): string {
  return JSON.stringify([q.type, q.options, q.correctOptionIndex, q.acceptedAnswers, q.points, q.minAnswerWords ?? null]);
}

api.patch('/questions/:id', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const question = myQuestion(req, req.params.id);
  if (!question) return res.status(404).json({ error: 'Question not found' });
  if (req.body?.onlyIfUnkeyed === true && (!needsKey(question) ||
    req.body.expectedPrompt !== question.prompt || req.body.expectedType !== question.type ||
    JSON.stringify(req.body.expectedOptions) !== JSON.stringify(question.options)))
    return res.status(409).json({error:'Question or key changed. Refresh to review it again.'});
  // Merge first, then validate *and write* the same object — otherwise a partial
  // body such as `{points: 5}` validates against the merged question but writes
  // `undefined` over the prompt, options and answer key.
  const merged = { ...question, ...(req.body as QuestionInput) } as QuestionInput;
  const keyRule = { allowMissingKey: keepsMissingKey(question, req.body) };
  const error = validateQuestion(merged, keyRule);
  if (error) return res.status(400).json({ error });
  const before = keySignature(question);
  if (question.points !== Number(merged.points)) question.marksSource = 'teacher';
  if (question.type !== merged.type || question.prompt !== merged.prompt ||
      JSON.stringify(question.options)!==JSON.stringify(merged.options) ||
      question.correctOptionIndex!==merged.correctOptionIndex ||
      JSON.stringify(question.acceptedAnswers)!==JSON.stringify(merged.acceptedAnswers)) question.keyReview=undefined;
  Object.assign(question, questionFieldsFrom(merged, keyRule));
  persist('questions', asPersistable(question));
  // Answers recorded before this edit were marked against the old key. Nothing
  // used to revisit them, so correcting a key in the bank left the sessions
  // that used it still calling correct answers wrong.
  const regraded = keySignature(question) === before ? 0 : regradeQuestion(question).changed;
  res.json({ question, regraded });
});

api.delete('/questions/:id', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  if (!myQuestion(req, req.params.id)) return res.status(404).json({ error: 'Question not found' });
  const idx = store.questions.findIndex((q) => q.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Question not found' });
  const inUse = store.exams.some((e) => e.questionIds.includes(req.params.id));
  if (inUse) return res.status(409).json({ error: 'Question is attached to an exam — detach it first' });
  store.questions.splice(idx, 1);
  unpersist('questions', req.params.id);
  res.json({ ok: true });
});

const BULK_LIMIT = 500;

/** A de-duplicated, bounded list of ids from a request body, or null when it is not one. */
function idList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return [...new Set(value.map((id) => String(id)).filter(Boolean))].slice(0, BULK_LIMIT);
}

/**
 * Deletes many questions at once. Questions that are attached to a session are
 * left alone (deleting them would orphan its responses) and reported back, so
 * one blocked row never cancels the rest.
 */
api.post('/questions/bulk-delete', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const ids = idList(req.body?.ids);
  if (!ids || ids.length === 0) return res.status(400).json({ error: 'Select at least one question' });
  const deleted: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const id of ids) {
    const idx = myQuestion(req, id) ? store.questions.findIndex((q) => q.id === id) : -1;
    if (idx === -1) {
      skipped.push({ id, reason: 'not found' });
      continue;
    }
    if (store.exams.some((e) => e.questionIds.includes(id))) {
      skipped.push({ id, reason: 'attached to a session' });
      continue;
    }
    store.questions.splice(idx, 1);
    unpersist('questions', id);
    deleted.push(id);
  }
  recordAudit({
    action: 'questions.bulk_delete',
    actorId: req.user!.id,
    actorName: req.user!.name,
    detail: `${deleted.length} deleted, ${skipped.length} kept`,
    ip: clientIp(req)
  });
  res.json({ ok: true, deleted, skipped });
});

/**
 * Applies the same timer / points / difficulty / topic to many questions. Each
 * merged question goes through the normal validator, so a bulk edit can never
 * produce a question the single-question form would have refused.
 */
api.post('/questions/bulk-update', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const ids = idList(req.body?.ids);
  if (!ids || ids.length === 0) return res.status(400).json({ error: 'Select at least one question' });
  const raw = (req.body?.patch ?? {}) as Record<string, unknown>;
  const patch: Partial<QuestionInput> = {};
  if (raw.timerSeconds !== undefined && raw.timerSeconds !== '') patch.timerSeconds = Number(raw.timerSeconds);
  if (raw.points !== undefined && raw.points !== '') patch.points = Number(raw.points);
  if (raw.difficulty !== undefined && raw.difficulty !== '') {
    if (!['easy', 'medium', 'hard'].includes(String(raw.difficulty))) {
      return res.status(400).json({ error: 'Difficulty must be easy, medium or hard' });
    }
    patch.difficulty = String(raw.difficulty) as QuestionInput['difficulty'];
  }
  if (typeof raw.topic === 'string' && raw.topic.trim()) patch.topic = raw.topic.trim().slice(0, 80);
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'Choose at least one field to change' });

  const updated: Question[] = [];
  const failed: { id: string; error: string }[] = [];
  let regraded = 0;
  for (const id of ids) {
    const question = myQuestion(req, id);
    if (!question) {
      failed.push({ id, error: 'Question not found' });
      continue;
    }
    const merged = { ...question, ...patch } as QuestionInput;
    const keyRule = { allowMissingKey: keepsMissingKey(question, patch) };
    const error = validateQuestion(merged, keyRule);
    if (error) {
      failed.push({ id, error });
      continue;
    }
    const before = keySignature(question);
    if (question.points !== Number(merged.points)) question.marksSource = 'teacher';
  if (question.type !== merged.type || question.prompt !== merged.prompt ||
      JSON.stringify(question.options)!==JSON.stringify(merged.options) ||
      question.correctOptionIndex!==merged.correctOptionIndex ||
      JSON.stringify(question.acceptedAnswers)!==JSON.stringify(merged.acceptedAnswers)) question.keyReview=undefined;
  Object.assign(question, questionFieldsFrom(merged, keyRule));
    persist('questions', asPersistable(question));
    // A bulk change of marks changes what every recorded answer is worth, so
    // the answers already given are re-marked against the new value.
    if (keySignature(question) !== before) regraded += regradeQuestion(question).changed;
    updated.push(question);
  }
  res.json({ ok: true, updated, failed, regraded });
});


// ── Admin: question papers (upload → extract → import) ───────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 }
});

interface ImportArgs {
  reviewMode?: unknown;
  fileName: string;
  kind: PaperKind;
  text: string;
  sizeBytes: number;
  name?: string;
  subject?: string;
  user: { id: string; name: string };
  ocrUsed: boolean;
  extractionWarnings: string[];
  durationMs: number;
}

const MAX_TEXT_CHARS = 400_000;

function importPaper(args: ImportArgs):
  | { ok: true; paper: Paper; questions: Question[] }
  | { ok: false; status: number; error: string; warnings: string[]; previewText: string } {
  const text = args.text.slice(0, MAX_TEXT_CHARS);
  // The parser runs a pile of regexes over arbitrary uploaded text. A throw here
  // used to escape as an unhandled rejection; a malformed paper deserves a 422,
  // not a dead request.
  let parsed: ReturnType<typeof parseQuestionPaper>;
  try {
    parsed = parseQuestionPaper(text);
  } catch (err) {
    return {
      ok: false,
      status: 422,
      error: `Could not parse this paper: ${(err as Error).message.slice(0, 160)}`,
      warnings: args.extractionWarnings,
      previewText: text.slice(0, 1500)
    };
  }
  const warnings = [...args.extractionWarnings, ...parsed.warnings];

  if (parsed.questions.length === 0) {
    return {
      ok: false,
      status: 422,
      error:
        'No questions could be detected in this file. Check that questions start with a number (1., 2) or Q1) — you can also paste the text and fix it first.',
      warnings,
      previewText: text.slice(0, 1500)
    };
  }

  const paperId = uid('pap_');
  const paperName =
    (args.name && args.name.trim()) ||
    parsed.meta.title ||
    args.fileName.replace(/\.[a-z0-9]+$/i, '') ||
    'Untitled paper';

  const questions: Question[] = parsed.questions.map((q, index) => {
    // The import path writes whatever the regex parser produced, bypassing the
    // validator the authoring form uses. A blank option slot or an index the
    // parser could not match would leave a question whose highlighted answer in
    // the bank is not the one grading accepts, so the key is normalised here.
    const objective = q.type === 'mcq';
    const { options, correctOptionIndex } = objective
      ? compactOptions(q.options, q.correctOptionIndex)
      : { options: q.type === 'truefalse' ? ['True', 'False'] : [], correctOptionIndex: q.correctOptionIndex };
    return {
      id: uid('q_'),
      type: q.type,
      prompt: q.prompt,
      topic: args.subject?.trim() || parsed.meta.title || 'Imported paper',
      difficulty: q.points >= 8 ? 'hard' : q.points >= 4 ? 'medium' : 'easy',
      options,
      correctOptionIndex,
      acceptedAnswers: q.acceptedAnswers,
      points: q.points,
      timerSeconds: q.timerSeconds,
      explanation: q.explanation,
      ...(isSubjective(q.type) ? { minAnswerWords: q.minAnswerWords } : {}),
      createdBy: args.user.id,
      createdAt: Date.now(),
      sourcePaperId: paperId,
      sourcePaperName: paperName,
      marksSource: q.marksSource,
      keyConflict:q.notes.some(note=>/Conflicting|more than one entry|could not be matched|is not True or False/i.test(note)),
      sourceIndex: q.number || index + 1
    };
  });

  store.questions.push(...questions);
  questions.forEach((question) => persist('questions', asPersistable(question)));

  const paper: Paper = {
    id: paperId,
    name: paperName,
    fileName: args.fileName,
    kind: args.kind,
    sizeBytes: args.sizeBytes,
    uploadedBy: args.user.id,
    uploadedByName: args.user.name,
    uploadedAt: Date.now(),
    meta: parsed.meta,
    stats: parsed.stats,
    warnings,
    previewText: text.slice(0, 4000),
    textLength: text.length,
    ocrUsed: args.ocrUsed,
    questionIds: questions.map((q) => q.id)
  };
  store.papers.push(paper);
  persist('papers', asPersistable(paper));
  if(config.gemini.enabled && (args.reviewMode==='smart' || args.reviewMode==='suggest'))
    enqueueReview(questions,args.reviewMode);
  // Only the uploader hears about their own import.
  emitUser(args.user.id, 'paper:imported', {
    paperId: paper.id,
    name: paper.name,
    questions: questions.length
  });

  return { ok: true, paper, questions };
}

api.post(
  '/papers/upload',
  authenticate,
  requireRole('admin'),
  (req: AuthedRequest, res, next) => {
    upload.single('file')(req, res, (err: unknown) => {
      if (err) {
        const message =
          (err as { code?: string }).code === 'LIMIT_FILE_SIZE'
            ? 'File is larger than 20 MB. Split the paper into smaller files.'
            : 'Upload failed. Try again with a PDF, DOCX, PPTX, image or text file.';
        return res.status(413).json({ error: message });
      }
      next();
    });
  },
  asyncRoute(async (req: AuthedRequest, res) => {
    const file = (req as AuthedRequest & { file?: Express.Multer.File }).file;
    if (!file) return res.status(400).json({ error: 'No file received' });
    const kind = kindForFile(file.originalname, file.mimetype);
    if (!kind) {
      return res.status(415).json({
        error: 'Unsupported file. Upload a PDF, DOCX, PPTX, image (PNG/JPG) or plain text file.'
      });
    }

    let extraction;
    try {
      extraction = await extractTextFromFile(file.buffer, file.originalname, file.mimetype);
    } catch (err) {
      return res.status(422).json({
        error: `Could not read this file: ${(err as Error).message.slice(0, 160)}`
      });
    }

    const result = importPaper({
    reviewMode:req.body?.reviewMode,
      fileName: file.originalname,
      kind,
      text: extraction.text,
      sizeBytes: file.size,
      name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      subject: typeof req.body?.subject === 'string' ? req.body.subject : undefined,
      user: { id: req.user!.id, name: req.user!.name },
      ocrUsed: extraction.ocrUsed,
      extractionWarnings: extraction.warnings,
      durationMs: extraction.durationMs
    });

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error, warnings: result.warnings, previewText: result.previewText });
    }
    return res.status(201).json({
      paper: result.paper,
      questions: result.questions,
      extraction: { pages: extraction.pages ?? null, ocrUsed: extraction.ocrUsed, durationMs: extraction.durationMs }
    });
  })
);

api.post('/papers/text', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const { name, text, subject } = req.body ?? {};
  if (!text || String(text).trim().length < 20) {
    return res.status(400).json({ error: 'Paste at least a few questions to import.' });
  }
  const result = importPaper({
    reviewMode:req.body?.reviewMode,
    fileName: `${(name || 'Pasted paper').toString().slice(0, 60)}.txt`,
    kind: 'text',
    text: String(text),
    sizeBytes: Buffer.byteLength(String(text), 'utf8'),
    name: name ? String(name) : undefined,
    subject: subject ? String(subject) : undefined,
    user: { id: req.user!.id, name: req.user!.name },
    ocrUsed: false,
    extractionWarnings: [],
    durationMs: 0
  });
  if (!result.ok) return res.status(result.status).json({ error: result.error, warnings: result.warnings });
  return res.status(201).json({ paper: result.paper, questions: result.questions });
});

api.get('/papers', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  // Counted from the questions that still exist: deleting questions from the
  // bank does not shrink `paper.questionIds`, so the list used to keep showing
  // the original number while the paper itself showed none.
  const remaining = new Map<string, number>();
  for (const question of store.questions) {
    if (question.sourcePaperId) remaining.set(question.sourcePaperId, (remaining.get(question.sourcePaperId) ?? 0) + 1);
  }
  res.json({
    papers: db
      .papers()
      .filter((paper) => isMine(req, paper.uploadedBy))
      .map((paper) => ({
        ...paper,
        questionCount: remaining.get(paper.id) ?? 0,
        examTitle: paper.examId ? db.examById(paper.examId)?.title ?? null : null
      }))
  });
});

api.get('/papers/:id', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const paper = myPaper(req, req.params.id);
  if (!paper) return res.status(404).json({ error: 'Paper not found' });
  const questions = db.questionsByPaper(paper.id);
  res.json({
    paper: { ...paper, questionCount: questions.length },
    questions,
    exam: paper.examId ? myExam(req, paper.examId) ?? null : null
  });
});

api.delete('/papers/:id', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  if (!myPaper(req, req.params.id)) return res.status(404).json({ error: 'Paper not found' });
  const idx = store.papers.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Paper not found' });
  const paper = store.papers[idx];
  const inUse = store.exams.some((exam) => exam.questionIds.some((id) => paper.questionIds.includes(id)));
  if (inUse) {
    return res
      .status(409)
      .json({ error: 'A session already uses questions from this paper. End or detach that session first.' });
  }
  store.questions = store.questions.filter((q) => q.sourcePaperId !== paper.id);
  paper.questionIds.forEach((id) => unpersist('questions', id));
  store.papers.splice(idx, 1);
  unpersist('papers', paper.id);
  res.json({ ok: true });
});

api.post('/papers/:id/exam', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const paper = myPaper(req, req.params.id);
  if (!paper) return res.status(404).json({ error: 'Paper not found' });
  const questions = db.questionsByPaper(paper.id);
  if (!questions.length) return res.status(400).json({ error: 'This paper has no questions to publish' });

  const existing = paper.examId ? myExam(req, paper.examId) : null;
  if (existing) return res.json({ exam: existing, created: false });

  const exam: Exam = {
    id: uid('exm_'),
    code: examCode(),
    title: String(req.body?.title ?? paper.name).replace(/\s+/g, ' ').trim().slice(0, 120) || paper.name,
    subject: String(req.body?.subject ?? paper.meta.title ?? 'Imported paper').replace(/\s+/g, ' ').trim().slice(0, 120),
    adminId: req.user!.id,
    adminName: req.user!.name,
    status: 'draft',
    questionIds: questions.map((q) => q.id),
    createdAt: Date.now(),
    current: null
  };
  store.exams.push(exam);
  persist('exams', asPersistable(exam));
  paper.examId = exam.id;
  persist('papers', asPersistable(paper));
  res.status(201).json({ exam, created: true });
});

// ── Admin: AI question paper generator ───────────────────────
/**
 * Writing a paper costs several Gemini requests (one per format), so it is
 * throttled per faculty account, separately from AI grading.
 */
const paperGenLimiter = createRateLimiter({
  name: 'ai-paper-generate',
  windowMs: 10 * 60_000,
  max: 12,
  keyFor: (req) => (req as AuthedRequest).user?.id ?? clientIp(req),
  message: 'Too many papers generated in a short time — wait a few minutes and try again.'
});

const keyLimiter = createRateLimiter({
  name:'review-keys', windowMs: 60_000, max: 12,
  keyFor: req => (req as AuthedRequest).user?.id ?? clientIp(req),
  message:'Please wait a minute before reviewing more answers.'
});
api.post('/questions/key-review', authenticate, requireRole('admin'), keyLimiter, (req:AuthedRequest,res)=>{
  const {ids,action}=req.body??{};
  if(!Array.isArray(ids)||!ids.length||ids.length>1000||new Set(ids).size!==ids.length ||
    !['smart','suggest','approve','undo','retry'].includes(action)) return res.status(400).json({error:'Choose 1 to 1000 questions and a review action.'});
  const selected=ids.map(id=>myQuestion(req,id));
  if(selected.some(q=>!q)) return res.status(404).json({error:'Question not found.'});
  const rows=selected as Question[];
  if(action==='smart'||action==='suggest'||action==='retry'){
    const ready=rows.filter(q=>needsKey(q)&&q.keyReview?.status!=='queued' && (action!=='retry'||q.keyReview?.status==='failed'));
    if(action==='retry'){
      for(const mode of ['smart','suggest'] as const)
        enqueueReview(ready.filter(q=>q.keyReview?.status==='failed' && q.keyReview.mode===mode),mode);
    } else enqueueReview(ready,action);
    return res.json({count:ready.length});
  }
  let count=0;
  for(const q of rows){
    const state=q.keyReview;
    if(!state || state.answer!==req.body?.expected?.[q.id]) continue;
    if(action==='undo' && undoable(q)){
      writeKey(q,'',{...state,status:'verified',mode:'suggest'});
      count++;
    } else if(action==='approve' && needsKey(q) && state.status==='verified' && state.answer){
      writeKey(q,state.answer);
      count++;
    }
  }
  res.json({count});
});

api.post('/questions/recover-keys', authenticate, requireRole('admin'), keyLimiter,
  asyncRoute(async (req: AuthedRequest,res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 12 || new Set(ids).size !== ids.length)
      return res.status(400).json({error:'Select between 1 and 12 different questions.'});
    const rows = ids.map(id => myQuestion(req,id));
    if (rows.some(q => !q)) return res.status(404).json({error:'Question not found.'});
    const eligible = (rows as Question[]).filter(needsKey);
    try {
      return res.json(await recoverKeys(eligible, store.papers.filter(p=>isMine(req,p.uploadedBy))));
    } catch (err) {
      return res.status(geminiFailureStatus(err)).json({error:err instanceof GeminiError ? err.message : 'Unable to prepare answers. Try again or use Edit.'});
    }
  }));

const GENERATED_SAVE_LIMIT = 100;

function geminiFailureStatus(err: unknown): number {
  if (!(err instanceof GeminiError)) return 502;
  return err.kind === 'config' || err.kind === 'quota' || err.kind === 'busy' ? 503 : 502;
}

/**
 * Drafts a question paper with the AI. Nothing is stored: the teacher reviews
 * the draft, removes what they do not want, and saves it with the route below.
 */
api.post(
  '/papers/generate',
  authenticate,
  requireRole('admin'),
  paperGenLimiter,
  asyncRoute(async (req: AuthedRequest, res) => {
    if (!config.gemini.enabled) {
      return res.status(503).json({ error: 'The AI generator is not configured on this server (set GEMINI_API_KEY).' });
    }
    const parsed = parseGenRequest(req.body);
    if ('error' in parsed) return res.status(400).json({ error: parsed.error });
    try {
      const draft = await generateQuestionPaper(parsed.request, parsed.blueprint);
      recordAudit({
        action: 'papers.ai_generate',
        actorId: req.user!.id,
        actorName: req.user!.name,
        detail: `${draft.questions.length} questions · ${parsed.request.topic.slice(0, 60)} · ${parsed.request.course.slice(0, 40)}`,
        ip: clientIp(req)
      });
      return res.json({ draft });
    } catch (err) {
      return res.status(geminiFailureStatus(err)).json({ error: `Could not generate the paper: ${(err as Error).message}` });
    }
  })
);

/** Only the fields a question-bank question is made of, so nothing else rides along. */
function questionInputFrom(row: unknown): QuestionInput {
  const r = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
  return {
    type: r.type as QuestionType,
    prompt: typeof r.prompt === 'string' ? r.prompt : '',
    topic: typeof r.topic === 'string' ? r.topic : '',
    difficulty: r.difficulty as QuestionInput['difficulty'],
    options: Array.isArray(r.options) ? r.options.map((o) => String(o ?? '')) : [],
    correctOptionIndex:
      r.correctOptionIndex === null || r.correctOptionIndex === undefined ? null : (r.correctOptionIndex as number),
    acceptedAnswers: Array.isArray(r.acceptedAnswers) ? r.acceptedAnswers.map((a) => String(a ?? '')) : [],
    points: r.points as number,
    timerSeconds: r.timerSeconds as number,
    explanation: typeof r.explanation === 'string' ? r.explanation : '',
    ...(r.minAnswerWords !== undefined && r.minAnswerWords !== null && r.minAnswerWords !== ''
      ? { minAnswerWords: r.minAnswerWords as number }
      : {})
  };
}

/** Plain-text copy of a generated paper, kept on the paper like an upload's extracted text. */
function generatedPaperText(title: string, questions: Question[]): string {
  const lines = [title, ''];
  questions.forEach((q, i) => {
    lines.push(`${i + 1}. ${q.prompt} [${q.points} mark${q.points === 1 ? '' : 's'}]`);
    q.options.forEach((option, j) => lines.push(`   (${String.fromCharCode(97 + j)}) ${option}`));
  });
  return lines.join('\n');
}

/**
 * Saves a reviewed draft as a paper. Every question goes through the same
 * validator as the question bank form, so a draft edited in the browser can
 * never store a question the form would refuse. The paper then opens in the
 * paper workbench like an uploaded one (timers, push, edit, publish session).
 */
api.post('/papers/generate/save', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(body.questions) ? body.questions : null;
  if (!rows || rows.length === 0) return res.status(400).json({ error: 'Keep at least one question to save the paper.' });
  if (rows.length > GENERATED_SAVE_LIMIT) {
    return res.status(400).json({ error: `A paper can hold at most ${GENERATED_SAVE_LIMIT} questions.` });
  }
  const text = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const topic = text(body.topic, GEN_LIMITS.topicChars) || 'AI generated';
  const course = text(body.course, GEN_LIMITS.courseChars);
  const difficulty = GEN_DIFFICULTIES.includes(body.difficulty as GenDifficulty) ? (body.difficulty as GenDifficulty) : 'mixed';
  const title = text(body.title, GEN_LIMITS.titleChars) || defaultPaperTitle(topic, course);
  const model = text(body.model, 120);

  const fields: ReturnType<typeof questionFieldsFrom>[] = [];
  for (let i = 0; i < rows.length; i++) {
    const input = questionInputFrom(rows[i]);
    const error = validateQuestion(input);
    if (error) return res.status(400).json({ error: `Question ${i + 1}: ${error}` });
    fields.push(questionFieldsFrom(input));
  }

  const now = Date.now();
  const paperId = uid('pap_');
  const questions: Question[] = fields.map((f, i) => ({
    id: uid('q_'),
    ...f,
    createdBy: req.user!.id,
    createdAt: now,
    sourcePaperId: paperId,
    sourcePaperName: title,
    sourceIndex: i + 1
  }));
  const totalMarks = questions.reduce((sum, q) => sum + q.points, 0);
  const minutes = Math.round(questions.reduce((sum, q) => sum + q.timerSeconds, 0) / 60);
  const fullText = generatedPaperText(title, questions);

  const paper: Paper = {
    id: paperId,
    name: title,
    fileName: `AI generated · ${topic}${course ? ` · ${course}` : ''}`.slice(0, 200),
    kind: 'ai',
    sizeBytes: Buffer.byteLength(fullText, 'utf8'),
    uploadedBy: req.user!.id,
    uploadedByName: req.user!.name,
    uploadedAt: now,
    meta: { title, timeLimit: minutes > 0 ? `${minutes} min` : null, maxMarks: String(totalMarks) },
    stats: {
      detected: questions.length,
      withOptions: questions.filter((q) => q.options.length > 0).length,
      withAnswers: questions.filter((q) => answerKeyStatus(q, aiGradingEnabled()) === 'ready').length,
      averageConfidence: 1,
      totalMarks,
      marksFromPaper: questions.length
    },
    warnings: [],
    previewText: fullText.slice(0, 4000),
    textLength: fullText.length,
    ocrUsed: false,
    questionIds: questions.map((q) => q.id),
    generator: { topic, course, difficulty, model }
  };

  store.questions.push(...questions);
  questions.forEach((question) => persist('questions', asPersistable(question)));
  store.papers.push(paper);
  persist('papers', asPersistable(paper));
  emitUser(req.user!.id, 'paper:imported', { paperId: paper.id, name: paper.name, questions: questions.length });
  recordAudit({
    action: 'papers.ai_save',
    actorId: req.user!.id,
    actorName: req.user!.name,
    detail: `${paper.id} · ${questions.length} questions`,
    ip: clientIp(req)
  });
  return res.status(201).json({ paper, questions });
});

// ── Admin: exams ──────────────────────────────────────────────
api.get('/exams', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const exams = myExams(req);
  const byExam = responsesByExamIds(new Set(exams.map((exam) => exam.id)));
  res.json({
    exams: exams.map((exam) => {
      const rows = byExam.get(exam.id) ?? [];
      const participation = new Set(rows.map((r) => r.studentId)).size;
      return {
        ...exam,
        participation,
        responseCount: rows.length,
        settings: examSettings(exam),
        // The list cards show this; it used to be missing, so every card read blank.
        avgScore: participation ? Number((rows.reduce((a, b) => a + b.awarded, 0) / participation).toFixed(1)) : 0,
        pushedCount: deliveredCount(exam)
      };
    })
  });
});

/**
 * Deleting a session removes its answers, set timers and analytics for good;
 * the questions stay in the bank. Students still in the room are sent back to
 * their lobby. The list and the control room both confirm first.
 */
function removeExams(ids: string[], req: AuthedRequest) {
  const deleted: DeletedExamSummary[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const exam = myExam(req, id);
    if (!exam) {
      missing.push(id);
      continue;
    }
    deleted.push(deleteExam(exam));
  }
  if (deleted.length) {
    recordAudit({
      action: 'exams.delete',
      actorId: req.user!.id,
      actorName: req.user!.name,
      detail: deleted.map((d) => `${d.code} (${d.responses} answers)`).join(', ').slice(0, 480),
      ip: clientIp(req)
    });
  }
  return { deleted, missing };
}

api.post('/exams/bulk-delete', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const ids = idList(req.body?.ids);
  if (!ids || ids.length === 0) return res.status(400).json({ error: 'Select at least one session' });
  if (ids.length > 200) return res.status(400).json({ error: 'Delete at most 200 sessions at a time' });
  const result = removeExams(ids, req);
  if (!result.deleted.length) return res.status(404).json({ error: 'Those sessions no longer exist', ...result });
  res.json({ ok: true, ...result });
});

api.delete('/exams/:id', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const result = removeExams([req.params.id], req);
  if (!result.deleted.length) return res.status(404).json({ error: 'Exam not found' });
  res.json({ ok: true, deleted: result.deleted[0] });
});

api.post('/exams', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const { title, subject, questionIds } = req.body ?? {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'Exam title is required' });
  // Only the faculty member's own questions can go into their session.
  const ids: string[] = (idList(questionIds) ?? []).filter((id) => !!myQuestion(req, id));
  if (ids.length === 0) return res.status(400).json({ error: 'Select at least one question' });

  const exam: Exam = {
    id: uid('exm_'),
    code: examCode(),
    title: String(title).replace(/\s+/g, ' ').trim().slice(0, 120),
    subject: String(subject ?? 'General').replace(/\s+/g, ' ').trim().slice(0, 120) || 'General',
    adminId: req.user!.id,
    adminName: req.user!.name,
    status: 'draft',
    questionIds: ids,
    createdAt: Date.now(),
    current: null,
    set: null,
    settings: {
      ...DEFAULT_SETTINGS,
      setDefaults: { ...DEFAULT_SETTINGS.setDefaults }
    }
  };
  store.exams.push(exam);
  persist('exams', asPersistable(exam));
  res.status(201).json({ exam });
});

/**
 * Session settings and naming. Every field is optional; only what is sent
 * changes, and booleans must really be booleans.
 */
api.patch('/exams/:id', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const body = (req.body ?? {}) as Record<string, unknown>;

  if (body.title !== undefined) {
    const title = String(body.title).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!title) return res.status(400).json({ error: 'Session title cannot be empty' });
    exam.title = title;
  }
  if (body.subject !== undefined) {
    exam.subject = String(body.subject).replace(/\s+/g, ' ').trim().slice(0, 120) || 'General';
  }

  const incoming = (body.settings ?? {}) as Record<string, unknown>;
  const settings = examSettings(exam);
  const flag = (value: unknown, current: boolean) => (typeof value === 'boolean' ? value : current);
  const defaults = (incoming.setDefaults ?? {}) as Record<string, unknown>;
  exam.settings = {
    showLeaderboard: flag(incoming.showLeaderboard, settings.showLeaderboard),
    revealAnswersAfterEnd: flag(incoming.revealAnswersAfterEnd, settings.revealAnswersAfterEnd),
    setDefaults: {
      revealPrompts: flag(defaults.revealPrompts, settings.setDefaults.revealPrompts),
      autoAdvance: flag(defaults.autoAdvance, settings.setDefaults.autoAdvance),
      allowSkip: flag(defaults.allowSkip, settings.setDefaults.allowSkip)
    }
  };

  persist('exams', asPersistable(exam));
  await cache.delPrefix(cacheKeys.examPrefix(exam.id));
  // Students in the room pick up the new title and leaderboard visibility.
  await refreshStudentViews(exam);
  res.json({ ok: true, exam, settings: exam.settings });
}));

api.get('/exams/:id', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const all = store.responses
    .filter((r) => r.examId === exam.id)
    .sort((a, b) => b.submittedAt - a.submittedAt);
  // Latest 40 for the live feed, plus anything still awaiting a grade so older
  // reviews and failed AI evaluations never fall off the control room.
  const recent = all.slice(0, 40);
  const recentIds = new Set(recent.map((r) => r.id));
  const outstanding = all.filter(
    (r) => !recentIds.has(r.id) && (r.grade === 'pending' || r.ai?.status === 'failed' || r.ai?.needsReview)
  );
  const questionById = new Map(store.questions.filter((q) => exam.questionIds.includes(q.id)).map((q) => [q.id, q]));
  // Student IDs of everyone in the room, answered or not (answers from before IDs existed included).
  const studentCodes = studentCodesFor([
    ...(exam.joinedBy ?? []),
    ...all.map((r) => r.studentId),
    ...store.attempts.filter((a) => a.examId === exam.id).map((a) => a.studentId)
  ]);
  res.json({
    exam,
    counts: { responses: all.length, students: new Set(all.map((r) => r.studentId)).size },
    questions: exam.questionIds.map((id) => questionById.get(id)).filter(Boolean),
    active: activeWindow(exam),
    set: setMonitor(exam),
    settings: examSettings(exam),
    leaderboard: getLeaderboard(exam.id),
    grading: gradingStatus(),
    studentCodes,
    responses: [...recent, ...outstanding].map((r) => {
      const question = questionById.get(r.questionId) ?? db.questionById(r.questionId);
      return {
        ...r,
        ...(r.studentCode || studentCodes[r.studentId] ? { studentCode: r.studentCode ?? studentCodes[r.studentId] } : {}),
        questionPrompt: question?.prompt ?? '',
        questionType: question?.type ?? 'mcq',
        maxPoints: question?.points ?? 0
      };
    })
  });
});

api.post('/exams/:id/push', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const { questionId, timerSeconds } = req.body ?? {};
  // A non-numeric override would reach the engine as NaN, which makes `endsAt`
  // NaN and the question never times out.
  let override: number | undefined;
  if (timerSeconds !== undefined && timerSeconds !== null && timerSeconds !== '') {
    const seconds = intOrNull(timerSeconds);
    if (seconds === null || seconds < MIN_TIMER_SECONDS || seconds > MAX_TIMER_SECONDS) {
      return res
        .status(400)
        .json({ error: `Timer must be a whole number between ${MIN_TIMER_SECONDS} and ${MAX_TIMER_SECONDS} seconds` });
    }
    override = seconds;
  }
  const result = await pushQuestion(exam, String(questionId), override);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true, exam, active: activeWindow(exam) });
}));

api.post('/exams/:id/questions', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  if (exam.status === 'ended') return res.status(409).json({ error: 'This session has ended' });
  // Accepts one id (`questionId`) or many (`questionIds`) — the bank's bulk
  // "add to session" sends a list.
  const ids = idList(req.body?.questionIds) ?? [String(req.body?.questionId ?? '')];
  const missing = ids.filter((id) => !myQuestion(req, id));
  if (ids.length === 0 || missing.length === ids.length) return res.status(404).json({ error: 'Question not found' });
  let added = 0;
  for (const id of ids) {
    if (missing.includes(id) || exam.questionIds.includes(id)) continue;
    exam.questionIds.push(id);
    added++;
  }
  if (added) {
    persist('exams', exam as unknown as { id: string } & Record<string, unknown>);
    void cache.delPrefix(cacheKeys.examPrefix(exam.id));
  }
  res.json({ ok: true, added: ids.length === 1 ? added === 1 : added, exam });
});

/**
 * Detaches questions from a session's paper. A question that already has
 * answers in this session, is on screen right now, or is part of the open set
 * stays — removing it would orphan responses or pull it from under students.
 */
api.post('/exams/:id/questions/remove', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const ids = idList(req.body?.questionIds);
  if (!ids || ids.length === 0) return res.status(400).json({ error: 'Select at least one question' });
  const removed: string[] = [];
  const kept: { id: string; reason: string }[] = [];
  for (const id of ids) {
    if (!exam.questionIds.includes(id)) continue;
    if (db.responsesByExamQuestion(exam.id, id).length) {
      kept.push({ id, reason: 'already answered in this session' });
    } else if (exam.current?.questionId === id && !exam.current.locked) {
      kept.push({ id, reason: 'live on screen right now' });
    } else if (inOpenSet(exam, id)) {
      kept.push({ id, reason: 'part of the open set' });
    } else {
      removed.push(id);
    }
  }
  if (removed.length) {
    exam.questionIds = exam.questionIds.filter((id) => !removed.includes(id));
    persist('exams', asPersistable(exam));
    await cache.delPrefix(cacheKeys.examPrefix(exam.id));
  }
  res.json({ ok: true, removed, kept, exam });
}));

/**
 * Bulk push: several questions at once as a self-paced set. Each entry carries
 * its own timer (the dialog sends the same number for all when the admin picks
 * one shared timer). Students see the list and start each timer themselves.
 */
api.post('/exams/:id/push-set', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(body.items) || body.items.length === 0) {
    return res.status(400).json({ error: 'Pick at least one question to push' });
  }
  if (body.items.length > SET_MAX_ITEMS) {
    return res.status(400).json({ error: `A set can hold at most ${SET_MAX_ITEMS} questions` });
  }
  const entries: { questionId: string; timerSeconds?: number }[] = [];
  for (const raw of body.items as Record<string, unknown>[]) {
    const questionId = String(raw?.questionId ?? '');
    if (!questionId) return res.status(400).json({ error: 'Every item needs a questionId' });
    // Only this faculty member's questions (or ones already in the session) can
    // be pushed. Any other id would copy another teacher's question, answer key
    // included, into this session's control room.
    if (!myQuestion(req, questionId) && !exam.questionIds.includes(questionId)) {
      return res.status(404).json({ error: 'Question not found' });
    }
    let timerSeconds: number | undefined;
    if (raw.timerSeconds !== undefined && raw.timerSeconds !== null && raw.timerSeconds !== '') {
      const seconds = intOrNull(raw.timerSeconds);
      if (seconds === null || seconds < MIN_TIMER_SECONDS || seconds > MAX_TIMER_SECONDS) {
        return res
          .status(400)
          .json({ error: `Timers must be whole numbers between ${MIN_TIMER_SECONDS} and ${MAX_TIMER_SECONDS} seconds` });
      }
      timerSeconds = seconds;
    }
    entries.push({ questionId, timerSeconds });
  }
  const defaults = examSettings(exam).setDefaults;
  const pick = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);
  const result = await pushSet(exam, entries, {
    revealPrompts: pick(body.revealPrompts, defaults.revealPrompts),
    autoAdvance: pick(body.autoAdvance, defaults.autoAdvance),
    allowSkip: pick(body.allowSkip, defaults.allowSkip)
  });
  if (!result.ok) return res.status(400).json({ error: result.error });
  recordAudit({
    action: 'exam.push_set',
    actorId: req.user!.id,
    actorName: req.user!.name,
    detail: `${exam.code}: ${entries.length} questions`,
    ip: clientIp(req)
  });
  res.json({ ok: true, exam, set: setMonitor(exam) });
}));

api.post('/exams/:id/set/close', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const result = await closeSet(exam);
  if (!result.ok) return res.status(409).json({ error: result.error });
  res.json({ ok: true, set: setMonitor(exam) });
}));

api.post('/exams/:id/set/repush', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const questionId = String(req.body?.questionId ?? '');
  let timerSeconds: number | undefined;
  const rawTimer = req.body?.timerSeconds;
  if (rawTimer !== undefined && rawTimer !== null && rawTimer !== '') {
    const seconds = intOrNull(rawTimer);
    if (seconds === null || seconds < MIN_TIMER_SECONDS || seconds > MAX_TIMER_SECONDS) {
      return res
        .status(400)
        .json({ error: `Timer must be a whole number between ${MIN_TIMER_SECONDS} and ${MAX_TIMER_SECONDS} seconds` });
    }
    timerSeconds = seconds;
  }
  const result = await repushSetItem(exam, questionId, timerSeconds);
  if (!result.ok) return res.status(409).json({ error: result.error });
  res.json({ ok: true, reopened: result.reopened, set: setMonitor(exam) });
}));

api.post('/exams/:id/lock', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  lockQuestion(exam);
  res.json({ ok: true, active: activeWindow(exam) });
});

api.post('/exams/:id/end', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  endExam(exam);
  let classroom: Awaited<ReturnType<typeof publishExamResults>> | { status: 'failed'; error: string } | undefined;
  if (exam.classroomCourseId && exam.adminId === req.user!.id) {
    try {
      classroom = await publishExamResults(exam);
      exam.classroomPublishStatus = 'published';
      exam.classroomPublishError = undefined;
      exam.classroomPublishedAt = classroom.publishedAt;
    } catch (error) {
      const failure = classroomFailure(error);
      if (!failure) console.error('[classroom] publish on end failed:', error);
      const message = failure?.error ?? 'Could not publish Google Classroom results.';
      classroom = { status: 'failed', error: message };
      exam.classroomPublishStatus = 'failed';
      exam.classroomPublishError = message.slice(0, 500);
    }
    persist('exams', asPersistable(exam));
  }
  res.json({ ok: true, exam, ...(classroom ? { classroom } : {}) });
}));

api.get('/exams/:id/analytics', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  const key = cacheKeys.analytics(exam.id);
  const cached = await cache.get(key);
  const data = cached ?? analytics(exam.id);
  if (!cached && data) await cache.set(key, data, 6);
  res.json({ analytics: data, cached: !!cached });
}));

api.get('/exams/:id/leaderboard', authenticate, requireRole('admin'), asyncRoute(async (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  res.json({ leaderboard: getLeaderboard(exam.id) });
}));

api.post('/responses/:id/grade', authenticate, requireRole('admin'), (req: AuthedRequest, res) => {
  const response = myResponse(req, req.params.id);
  if (!response) return res.status(404).json({ error: 'Response not found' });
  // Garbage here used to become NaN and poison every leaderboard total; the
  // upper bound is the question's own worth, not an arbitrary 999.
  const awarded = Number(req.body?.awarded ?? 0);
  if (!Number.isFinite(awarded) || awarded < 0) {
    return res.status(400).json({ error: 'Awarded points must be zero or more' });
  }
  const maxPoints = db.questionById(response.questionId)?.points ?? 0;
  if (maxPoints > 0 && awarded > maxPoints) {
    return res.status(400).json({ error: `This question is worth at most ${maxPoints} points` });
  }
  const updated = manualGrade(response, awarded);
  res.json({ response: updated });
});

// ── Admin: dual-mode grading (answer key + AI evaluation) ─────
/**
 * AI calls cost money and quota, so even admins are throttled per account.
 * Keyed by user id (these routes are authenticated) rather than IP, so faculty
 * sharing an institute network do not throttle each other.
 */
const aiActionLimiter = createRateLimiter({
  name: 'ai-grading',
  windowMs: 60_000,
  max: 40,
  keyFor: (req) => (req as AuthedRequest).user?.id ?? clientIp(req),
  message: 'Too many AI grading requests — wait a minute and try again.'
});
const aiBulkLimiter = createRateLimiter({
  name: 'ai-grading-bulk',
  windowMs: 60_000,
  max: 6,
  keyFor: (req) => (req as AuthedRequest).user?.id ?? clientIp(req),
  message: 'Bulk AI grading was requested too often — wait a minute and try again.'
});

/** Which engine grades which format, and the live state of the AI queue. */
api.get('/grading/status', authenticate, requireRole('admin'), (_req: AuthedRequest, res) => {
  res.json({ grading: gradingStatus() });
});

/**
 * AI Evaluation API — dry run. Scores an answer for an existing short/long
 * question (`questionId`) or an unsaved draft (`question`) without storing
 * anything. Lets faculty test a rubric before the session goes live.
 */
api.post(
  '/grading/evaluate',
  authenticate,
  requireRole('admin'),
  aiActionLimiter,
  asyncRoute(async (req: AuthedRequest, res) => {
    if (!aiGradingEnabled()) {
      return res.status(503).json({ error: 'AI grading is not configured on this server (set GEMINI_API_KEY).' });
    }
    const answer = String(req.body?.answer ?? '');
    if (!answer.trim()) return res.status(400).json({ error: 'Provide a student answer to evaluate' });
    if (answer.length > 20_000) return res.status(400).json({ error: 'Answer must be under 20,000 characters' });

    let question: Question | undefined;
    if (req.body?.questionId) {
      question = myQuestion(req, req.body.questionId);
      if (!question) return res.status(404).json({ error: 'Question not found' });
    } else if (req.body?.question && typeof req.body.question === 'object') {
      const draft = req.body.question as Partial<QuestionInput>;
      const points = halfOrNull(draft.points);
      if (!draft.prompt || !String(draft.prompt).trim()) return res.status(400).json({ error: 'Question prompt is required' });
      if (draft.type !== 'short' && draft.type !== 'long') return res.status(400).json({ error: 'Draft type must be short or long' });
      if (points === null || points <= 0 || points > MAX_POINTS) return res.status(400).json({ error: 'Points must be positive, in steps of 0.25' });
      const minWords = intOrNull(draft.minAnswerWords);
      question = {
        id: 'draft',
        type: draft.type,
        prompt: String(draft.prompt).slice(0, MAX_PROMPT_CHARS),
        topic: String(draft.topic ?? 'General'),
        difficulty: 'medium',
        options: [],
        correctOptionIndex: null,
        acceptedAnswers: (Array.isArray(draft.acceptedAnswers) ? draft.acceptedAnswers : [])
          .map((a) => String(a).trim().slice(0, MAX_ANSWER_CHARS))
          .filter(Boolean)
          .slice(0, MAX_ACCEPTED),
        points,
        timerSeconds: 60,
        explanation: String(draft.explanation ?? '').slice(0, MAX_ANSWER_CHARS),
        ...(minWords !== null && minWords >= 0 && minWords <= MAX_MIN_ANSWER_WORDS ? { minAnswerWords: minWords } : {}),
        createdBy: req.user!.id,
        createdAt: Date.now()
      };
    } else {
      return res.status(400).json({ error: 'Send either questionId or a draft question' });
    }

    if (!isSubjective(question.type)) {
      return res.status(400).json({
        error: 'AI evaluation is for short and long answers. MCQ, True/False and Fill in the blank are graded by the answer key.'
      });
    }

    try {
      const evaluation = await previewEvaluation(question, answer);
      return res.json({ evaluation });
    } catch (err) {
      const status = err instanceof GeminiError && (err.kind === 'config' || err.kind === 'quota') ? 503 : 502;
      return res.status(status).json({ error: `AI evaluation failed: ${(err as Error).message}` });
    }
  })
);

/** (Re-)run AI evaluation for one stored response. The result arrives over the socket. */
api.post('/responses/:id/ai-grade', authenticate, requireRole('admin'), aiActionLimiter, (req: AuthedRequest, res) => {
  const response = myResponse(req, req.params.id);
  if (!response) return res.status(404).json({ error: 'Response not found' });
  const result = requestAiEvaluation(response);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  recordAudit({
    action: 'grading.ai_requested',
    actorId: req.user!.id,
    actorName: req.user!.name,
    detail: `response=${response.id} exam=${response.examId}`,
    ip: clientIp(req)
  });
  res.status(202).json({ response: result.response, queued: result.queued });
});

/** Queue AI evaluation for every pending (or every non-manual) subjective response in a session. */
api.post('/exams/:id/ai-grade', authenticate, requireRole('admin'), aiBulkLimiter, (req: AuthedRequest, res) => {
  const exam = myExam(req);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  if (!aiGradingEnabled()) {
    return res.status(503).json({ error: 'AI grading is not configured on this server (set GEMINI_API_KEY).' });
  }
  const scope: BulkScope = req.body?.scope === 'all' ? 'all' : 'pending';
  const result = queueExamAiEvaluations(exam, scope);
  recordAudit({
    action: 'grading.ai_bulk_requested',
    actorId: req.user!.id,
    actorName: req.user!.name,
    detail: `exam=${exam.id} scope=${scope} queued=${result.queued}`,
    ip: clientIp(req)
  });
  res.status(202).json({ ...result, scope, grading: gradingStatus() });
});

// ── Student ───────────────────────────────────────────────────
/**
 * Exam codes are the key to a session, so guessing them must be slow. A real
 * student types a code a few times at most; 30 tries a minute stops anyone
 * from walking the code space.
 */
const joinLimiter = createRateLimiter({
  name: 'student-join',
  windowMs: 60_000,
  max: 30,
  keyFor: (req) => (req as AuthedRequest).user?.id ?? clientIp(req),
  message: 'Too many exam codes tried. Wait a minute and check the code with your teacher.'
});

/**
 * The lobby lists only sessions this student has opened with a code (or has
 * answered in), never every session on the platform. Parikshio serves many
 * institutes; one school's students must not see another's exams.
 */
api.get('/student/exams', authenticate, requireRole('student'), (req: AuthedRequest, res) => {
  const me = req.user!.id;
  const touched = new Set<string>();
  for (const r of store.responses) if (r.studentId === me) touched.add(r.examId);
  for (const a of store.attempts) if (a.studentId === me) touched.add(a.examId);
  const exams = db
    .exams()
    .filter((e) => e.status !== 'draft' && (touched.has(e.id) || e.joinedBy?.includes(me)))
    .map((e) => ({
      id: e.id,
      code: e.code,
      title: e.title,
      subject: e.subject,
      status: e.status,
      totalQuestions: e.questionIds.length,
      adminName: e.adminName,
      endedAt: e.endedAt,
      // Lets the lobby say "4 questions — answer in any order" before joining.
      openSet: e.set && !e.set.closed ? { size: e.set.items.length } : null
    }));
  res.json({ exams });
});

api.post('/student/join', authenticate, requireRole('student'), joinLimiter, (req: AuthedRequest, res) => {
  const code = String(req.body?.code ?? '').trim().slice(0, 16);
  const exam = db.examByCode(code);
  if (!exam) return res.status(404).json({ error: 'No exam found with that code' });
  if (exam.status === 'draft') return res.status(409).json({ error: 'This exam has not started yet' });
  noteStudentJoin(exam, req.user!.id);
  res.json({ exam: buildExamPublic(exam, req.user!.id) });
});

api.get('/student/exams/:id', authenticate, requireRole('student'), (req: AuthedRequest, res) => {
  const exam = db.examById(req.params.id);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });
  res.json({
    exam: buildExamPublic(exam, req.user!.id),
    leaderboard: studentsSeeLeaderboard(exam) ? getLeaderboard(exam.id) : []
  });
});

api.get('/student/exams/by-code/:code', authenticate, requireRole('student'), joinLimiter, (req: AuthedRequest, res) => {
  const exam = db.examByCode(String(req.params.code ?? '').slice(0, 16));
  if (!exam) return res.status(404).json({ error: 'No exam found with that code' });
  if (exam.status !== 'draft') noteStudentJoin(exam, req.user!.id);
  res.json({ exam: buildExamPublic(exam, req.user!.id) });
});

/** Starts this student's own timer on one question of the open set. */
api.post('/student/sets/open', authenticate, requireRole('student'), (req: AuthedRequest, res) => {
  const exam = db.examById(String(req.body?.examId ?? ''));
  if (!exam) return res.status(404).json({ error: 'Exam not found', code: 'exam-missing' });
  const result = openSetQuestion(exam, req.user!, String(req.body?.questionId ?? ''));
  if (!result.ok) return res.status(result.code).json({ error: result.error, code: result.reason });
  res.json({ exam: buildExamPublic(exam, req.user!.id) });
});

/** Gives up on the question that is open (only when the set allows skipping). */
api.post('/student/sets/skip', authenticate, requireRole('student'), (req: AuthedRequest, res) => {
  const exam = db.examById(String(req.body?.examId ?? ''));
  if (!exam) return res.status(404).json({ error: 'Exam not found', code: 'exam-missing' });
  const result = skipSetQuestion(exam, req.user!, String(req.body?.questionId ?? ''));
  if (!result.ok) return res.status(result.code).json({ error: result.error, code: result.reason });
  res.json({ exam: buildExamPublic(exam, req.user!.id) });
});

/**
 * Translates a question the student can already see into Hindi (DeepL, cached
 * per question). Only the parts already visible are returned: in a self-paced
 * list the options stay hidden until that student starts the question.
 */
const translateLimiter = createRateLimiter({
  name: 'student-translate',
  windowMs: 60_000,
  max: 60,
  keyFor: (req) => (req as AuthedRequest).user?.id ?? clientIp(req),
  message: 'Too many translation requests. Wait a minute and try again.'
});

api.post('/student/translate', authenticate, requireRole('student'), translateLimiter, asyncRoute(async (req: AuthedRequest, res) => {
  if (!config.deepl.enabled) {
    return res.status(503).json({ error: 'Hindi translation is not available on this server.', code: 'translation-off' });
  }
  const lang = String(req.body?.lang ?? 'hi');
  if (lang !== 'hi') return res.status(400).json({ error: 'Only Hindi is supported', code: 'bad-lang' });
  const exam = db.examById(String(req.body?.examId ?? ''));
  if (!exam) return res.status(404).json({ error: 'Exam not found', code: 'exam-missing' });
  const questionId = String(req.body?.questionId ?? '');
  const parts = visibleQuestionParts(exam, req.user!.id, questionId);
  const question = parts ? db.questionById(questionId) : undefined;
  // One answer for "does not exist" and "not yours to read yet", so ids cannot be probed.
  if (!parts || !question) return res.status(404).json({ error: 'This question is not open for you', code: 'not-visible' });

  try {
    const translation = await questionTranslation(question, 'hi');
    return res.json({
      translation: {
        questionId,
        lang: 'hi',
        prompt: translation.prompt,
        options: parts.options && (question.type === 'mcq' || question.type === 'truefalse') ? translation.options : null
      }
    });
  } catch (err) {
    const kind = err instanceof TranslateError ? err.kind : 'unavailable';
    console.warn(`[translate] question ${questionId}: ${(err as Error).message}`);
    const status = kind === 'busy' ? 429 : kind === 'config' || kind === 'quota' ? 503 : 502;
    return res.status(status).json({
      error:
        kind === 'quota'
          ? 'Hindi translation has reached its monthly limit. The question is shown in English.'
          : 'Hindi translation is unavailable right now. The question is shown in English.',
      code: `translation-${kind}`
    });
  }
}));

/**
 * The answer to one closed question of this session, for a student who lost
 * marks on it (or never answered). Used by the closed self-paced set list; the
 * live question's answer already travels in the exam view. Only questions whose
 * answers were released (a lock, or a closed set) and that are not open for
 * anyone again qualify, and only for students who are part of the session.
 */
const revealLimiter = createRateLimiter({
  name: 'student-reveal',
  windowMs: 60_000,
  max: 120,
  keyFor: (req) => (req as AuthedRequest).user?.id ?? clientIp(req),
  message: 'Too many requests. Wait a minute and try again.'
});

api.post('/student/reveal', authenticate, requireRole('student'), revealLimiter, (req: AuthedRequest, res) => {
  const exam = db.examById(String(req.body?.examId ?? ''));
  const questionId = String(req.body?.questionId ?? '');
  const me = req.user!.id;
  const member =
    !!exam &&
    (exam.joinedBy?.includes(me) ||
      db.responsesByExam(exam.id).some((r) => r.studentId === me) ||
      store.attempts.some((a) => a.examId === exam.id && a.studentId === me));
  // One answer for "no such session", "not yours" and "not released", so nothing can be probed.
  if (!exam || exam.status !== 'live' || !member || !exam.answersShown?.includes(questionId) || resultSealed(exam, questionId)) {
    return res.status(404).json({ error: 'This answer is not available', code: 'not-available' });
  }
  const [reveal] = buildReveals(exam, me, [questionId]);
  res.json({ reveal: reveal ?? null });
});

api.post('/student/answers', authenticate, requireRole('student'), asyncRoute(async (req: AuthedRequest, res) => {
  const { examId, questionId, answer, offline, auto } = req.body ?? {};
  const exam = db.examById(String(examId));
  if (!exam) return res.status(404).json({ error: 'Exam not found', code: 'exam-missing' });
  const { submitAnswer } = await import('./engine');
  const result = submitAnswer(exam, req.user!, {
    questionId: String(questionId),
    answer: String(answer ?? ''),
    offline: offline === true,
    pushedAt: req.body?.pushedAt,
    // The device ran out of time and sent what the student had written. It only
    // widens the deadline grace — the answer is graded exactly like any other.
    auto: auto === true
  });
  // The reason code lets the device decide whether to retry or drop the record,
  // instead of pattern-matching the human-readable message.
  if (!result.ok) return res.status(result.code).json({ error: result.error, code: result.reason });
  // AI evaluation internals (feedback that may paraphrase the model answer) are
  // staff-only; the student gets a receipt, not the marking.
  const { ai: _ai, gradedBy: _gradedBy, gradedAt: _gradedAt, answerTranslation: _translation, ...receipt } = result.response;
  // Results stay sealed while classmates can still answer the same question —
  // a live push until it locks, a set until it closes. A replayed answer for a
  // question that has since closed may show its score.
  const sealed = resultSealed(exam, result.response.questionId);
  res.json({
    response: {
      ...receipt,
      grade: sealed ? 'pending' : result.response.grade,
      awarded: sealed ? 0 : result.response.awarded
    },
    leaderboard: studentsSeeLeaderboard(exam) ? getLeaderboard(exam.id) : [],
    exam: buildExamPublic(exam, req.user!.id)
  });
}));

api.get('/student/history', authenticate, requireRole('student'), asyncRoute(async (req: AuthedRequest, res) => {
  const rows = db.responsesByStudent(req.user!.id);
  const grouped = new Map<string, typeof rows>();
  rows.forEach((r) => {
    const list = grouped.get(r.examId) ?? [];
    list.push(r);
    grouped.set(r.examId, list);
  });
  const pointsOf = new Map(store.questions.map((q) => [q.id, q.points]));
  // The lobby polls this every few seconds for every student: leaderboards come
  // from the shared short-lived cache instead of being re-ranked per request.
  const history = await Promise.all([...grouped.entries()].map(async ([examId, list]) => {
    const exam = db.examById(examId);
    // A grade that is still sealed for the class must not leak through the lobby.
    const visible = list.filter((r) => !exam || !resultSealed(exam, r.questionId));
    const points = visible.reduce((a, b) => a + b.awarded, 0);
    const maxPoints = list.reduce((a, b) => a + (pointsOf.get(b.questionId) ?? 0), 0);
    const showRank = !exam || studentsSeeLeaderboard(exam);
    const board = showRank ? await cachedLeaderboard(examId) : [];
    const me = board.find((b) => b.studentId === req.user!.id);
    return {
      examId,
      title: exam?.title ?? 'Exam',
      subject: exam?.subject ?? '',
      status: exam?.status ?? 'ended',
      code: exam?.code ?? '',
      answered: list.length,
      correct: visible.filter((r) => r.grade === 'correct').length,
      points,
      maxPoints,
      rank: me?.rank ?? null,
      cohort: board.length,
      avgLatencyMs: list.length ? Math.round(list.reduce((a, b) => a + b.latencyMs, 0) / list.length) : 0,
      lastAt: list.reduce((acc, r) => Math.max(acc, r.submittedAt), 0)
    };
  }));
  res.json({ history: history.sort((a, b) => b.lastAt - a.lastAt) });
}));

/**
 * Personal strengths: accuracy by question format and by topic, plus the
 * longest run of correct answers. Sealed grades are left out until they open.
 */
api.get('/student/insights', authenticate, requireRole('student'), (req: AuthedRequest, res) => {
  const rows = db
    .responsesByStudent(req.user!.id)
    .filter((r) => {
      const exam = db.examById(r.examId);
      return !exam || !resultSealed(exam, r.questionId);
    })
    .sort((a, b) => a.submittedAt - b.submittedAt);
  const graded = rows.filter((r) => r.grade !== 'pending');
  const summarise = (list: typeof graded) => {
    const correct = list.filter((r) => r.grade === 'correct').length;
    return { answered: list.length, correct, accuracy: list.length ? Math.round((correct / list.length) * 100) : 0 };
  };

  const questionOf = new Map(store.questions.map((q) => [q.id, q]));
  const byType = QUESTION_TYPES.map((type) => ({
    type,
    ...summarise(graded.filter((r) => questionOf.get(r.questionId)?.type === type))
  })).filter((row) => row.answered > 0);

  const topics = new Map<string, typeof graded>();
  graded.forEach((r) => {
    const topic = questionOf.get(r.questionId)?.topic || 'General';
    const list = topics.get(topic);
    if (list) list.push(r);
    else topics.set(topic, [r]);
  });
  const byTopic = [...topics.entries()]
    .map(([topic, list]) => ({ topic, ...summarise(list) }))
    .sort((a, b) => b.answered - a.answered)
    .slice(0, 8);

  let bestStreak = 0;
  let run = 0;
  graded.forEach((r) => {
    run = r.grade === 'correct' ? run + 1 : 0;
    bestStreak = Math.max(bestStreak, run);
  });

  res.json({
    insights: {
      totals: {
        ...summarise(graded),
        pending: rows.length - graded.length,
        points: graded.reduce((a, b) => a + b.awarded, 0),
        avgLatencyMs: rows.length ? Math.round(rows.reduce((a, b) => a + b.latencyMs, 0) / rows.length) : 0
      },
      byType,
      byTopic,
      bestStreak
    }
  });
});

// ── Contact / feedback ────────────────────────────────────────
/**
 * Generous enough for a classroom sharing one public IP, tight enough that the
 * form cannot be used to flood the team inbox.
 */
const contactIpLimiter = createRateLimiter({
  name: 'contact:ip',
  windowMs: 15 * 60_000,
  max: 10,
  message: 'Several messages have been sent from this network just now. Please wait a few minutes and try again.'
});
const contactEmailLimiter = createRateLimiter({
  name: 'contact:email',
  windowMs: 15 * 60_000,
  max: 3,
  keyFor: (req) => sanitiseEmail((req.body as { email?: unknown } | undefined)?.email) || null,
  message: 'You have sent a few messages already. Please wait a few minutes before sending another.'
});
const CONTACT_KEEP_IN_MEMORY = 500;

api.post('/contact', contactIpLimiter, contactEmailLimiter, asyncRoute(async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const ip = clientIp(req);

  // Honeypot: a field people never see. Bots fill it; they get a success
  // response and nothing is stored or sent.
  if (typeof body.website === 'string' && body.website.trim()) {
    recordAudit({ action: 'contact.spam_dropped', actorId: null, actorName: 'honeypot', detail: 'hidden field filled', ip });
    return res.status(201).json({ ok: true });
  }

  const name = sanitiseName(body.name, '').slice(0, CONTACT_LIMITS.name);
  const email = sanitiseEmail(body.email);
  const org = cleanOrg(body.org);
  const message = String(body.message ?? '')
    .replace(/\r\n?/g, '\n')
    // Strip control characters other than newlines and tabs.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();

  if (!isContactTopic(body.topic)) return res.status(400).json({ error: 'Choose what your message is about' });
  const topic = body.topic;
  const role = isContactRole(body.role) ? body.role : 'other';
  if (name.length < 2) return res.status(400).json({ error: 'Please tell us your name' });
  if (!EMAIL_RE.test(email) || email.length > CONTACT_LIMITS.email) {
    return res.status(400).json({ error: 'Enter a valid email address so we can reply' });
  }
  const contactOrgIssue = orgProblem(org);
  if (contactOrgIssue) return res.status(400).json({ error: contactOrgIssue });
  if (message.length < CONTACT_LIMITS.messageMin) {
    return res.status(400).json({ error: `Please write at least ${CONTACT_LIMITS.messageMin} characters` });
  }
  if (message.length > CONTACT_LIMITS.messageMax) {
    return res.status(400).json({ error: `Please keep your message under ${CONTACT_LIMITS.messageMax} characters` });
  }
  const ratingValue = intOrNull(body.rating);
  const rating = topic === 'feedback' && ratingValue !== null && ratingValue >= 1 && ratingValue <= 5 ? ratingValue : null;

  // Signing in is optional; when a valid session is present it is noted so the
  // team can tell which account wrote in.
  const header = req.headers.authorization ?? '';
  const sender = header.startsWith('Bearer ') ? userFromToken(header.slice(7)) : null;

  const entry: ContactMessage = {
    id: uid('msg_'),
    topic,
    role,
    name,
    email,
    org,
    message,
    rating,
    userId: sender?.id ?? null,
    userRole: sender?.role ?? null,
    createdAt: Date.now(),
    delivered: false,
    confirmationSent: false
  };
  const reference = contactReference(entry.id);
  const roleLabel = CONTACT_ROLES.find((r) => r.key === role)?.label ?? 'Other';
  const sendCopy = shouldSendContactCopy(store.contactMessages, email, entry.createdAt);

  const [team, copy] = await Promise.all([
    sendContactNotification({
      to: config.contact.inbox,
      reference,
      topic,
      topicLabel: contactTopicLabel(topic),
      roleLabel,
      name,
      email,
      org,
      message,
      rating,
      signedInAs: sender ? `${sender.name} (${sender.role === 'admin' ? 'faculty' : 'student'}, ${sender.email})` : null,
      receivedAt: entry.createdAt
    }),
    sendCopy
      ? sendContactConfirmation({
          to: email,
          replyTo: config.contact.inbox,
          reference,
          topic,
          topicLabel: contactTopicLabel(topic),
          roleLabel,
          name,
          org,
          message,
          rating,
          receivedAt: entry.createdAt
        })
      : Promise.resolve({ ok: false, error: 'daily confirmation limit for this address' })
  ]);
  entry.delivered = team.ok;
  entry.confirmationSent = copy.ok;
  if (emailEnabled()) {
    // Stored either way; the log lines make a broken mail setup diagnosable.
    if (!team.ok) console.warn(`[contact] team notification failed: ${team.error}`);
    if (!copy.ok && sendCopy) console.warn(`[contact] confirmation to sender failed: ${copy.error}`);
  }

  store.contactMessages.push(entry);
  if (store.contactMessages.length > CONTACT_KEEP_IN_MEMORY) {
    store.contactMessages.splice(0, store.contactMessages.length - CONTACT_KEEP_IN_MEMORY);
  }
  persist('contactMessages', asPersistable(entry));
  recordAudit({
    action: 'contact.received',
    actorId: sender?.id ?? null,
    actorName: name,
    detail: `topic=${topic} delivered=${team.ok} confirmation=${copy.ok}`,
    ip
  });

  res.status(201).json({ ok: true, id: entry.id, reference, confirmationSent: copy.ok });
}));

// ── Infra / health ────────────────────────────────────────────
api.get('/health', (_req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    questions: store.questions.length,
    exams: store.exams.length,
    responses: store.responses.length,
    mongo: mongoReady() ? 'connected' : 'ephemeral',
    redis: cache.stats()
  });
});

export { sanitizeQuestion };
