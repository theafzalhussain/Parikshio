import mongoose, { Schema } from 'mongoose';
import { config, isProd } from './config';
import type { RequestHandler } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { store, type ContactMessage, type ContactStatus, type OwnerCredential, type OwnerSession } from './store';
import { hydrateAudit, setAuditSink, type AuditEntry } from './security';

/**
 * MongoDB persistence mirror.
 * The in-memory store stays the hot read path (O(1) reads, zero query latency
 * during a live exam); every mutation is written through to MongoDB, and on
 * boot the collections are hydrated back into memory.
 *
 * Set MONGODB_URI to enable. Without it the server runs in "ephemeral engine"
 * mode — identical behaviour, no durability.
 */
const permissive = new Schema({ _id: String } as never, { strict: false, versionKey: false, timestamps: false });

const Models = {
  users: mongoose.models.AxiomUser ?? mongoose.model('AxiomUser', permissive, 'users'),
  questions: mongoose.models.AxiomQuestion ?? mongoose.model('AxiomQuestion', permissive, 'questions'),
  exams: mongoose.models.AxiomExam ?? mongoose.model('AxiomExam', permissive, 'exams'),
  responses: mongoose.models.AxiomResponse ?? mongoose.model('AxiomResponse', permissive, 'responses'),
  attempts: mongoose.models.AxiomAttempt ?? mongoose.model('AxiomAttempt', permissive, 'attempts'),
  papers: mongoose.models.AxiomPaper ?? mongoose.model('AxiomPaper', permissive, 'papers'),
  passwordResets:
    mongoose.models.AxiomPasswordReset ??
    mongoose.model('AxiomPasswordReset', permissive, 'password_resets'),
  contactMessages:
    mongoose.models.AxiomContactMessage ??
    mongoose.model('AxiomContactMessage', permissive, 'contact_messages'),
  auditLogs:
    mongoose.models.AxiomAuditLog ?? mongoose.model('AxiomAuditLog', permissive, 'audit_logs'),
  ownerSessions:
    mongoose.models.AxiomOwnerSession ?? mongoose.model('AxiomOwnerSession', permissive, 'owner_sessions'),
  ownerCredentials:
    mongoose.models.AxiomOwnerCredential ??
    mongoose.model('AxiomOwnerCredential', permissive, 'owner_credentials')
};

let ready = false;

export function mongoReady(): boolean {
  return ready && mongoose.connection.readyState === 1;
}

export async function initMongo(): Promise<boolean> {
  if (!config.mongoUri) {
    if (isProd) throw new Error('MONGODB_URI is required for production. Refusing temporary storage.');
    return false;
  }
  try {
    await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 10000, writeConcern: { w: "majority", j: true, wtimeoutMS: 8000 } });
    ready = true;
    const [users, questions, exams, responses, attempts, papers, passwordResets, auditLogs, ownerSessions, ownerCredentials] = await Promise.all([
      Models.users.find().lean(),
      Models.questions.find().lean(),
      Models.exams.find().lean(),
      Models.responses.find().lean(),
      Models.attempts.find().lean(),
      Models.papers.find().lean(),
      Models.passwordResets.find().lean(),
      Models.auditLogs.find().sort({ at: -1 }).limit(2000).lean(),
      Models.ownerSessions.find().lean(),
      Models.ownerCredentials.find().lean()
    ]);
    const clean = <T>(rows: Record<string, unknown>[]): T[] =>
      rows.map(({ _id, ...rest }) => ({ id: String(_id), ...rest }) as T);

    if (users.length) store.users = clean(users);
    if (questions.length) store.questions = clean(questions);
    if (exams.length) store.exams = clean(exams);
    if (responses.length) store.responses = clean(responses);
    if (attempts.length) store.attempts = clean(attempts);
    if (papers.length) store.papers = clean(papers);
    if (passwordResets.length) store.passwordResets = clean(passwordResets);
    if (auditLogs.length) {
      const entries = clean<AuditEntry>(auditLogs).sort((a, b) => a.at - b.at);
      store.auditLogs = entries;
      hydrateAudit(entries);
    }

    // Expired reset tokens are useless — drop them on boot.
    const now = Date.now();
    const stale = store.passwordResets.filter((r) => r.expiresAt < now || r.usedAt);
    if (stale.length) {
      store.passwordResets = store.passwordResets.filter((r) => r.expiresAt >= now && !r.usedAt);
      stale.forEach((r) => unpersist('passwordResets', r.id));
    }

    // The owner's saved password (a bcrypt hash) comes back exactly as it was set.
    store.ownerCredentials = clean<OwnerCredential>(ownerCredentials);

    // Owner sign-ins survive a restart until they expire or are signed out.
    const sessions = clean<OwnerSession>(ownerSessions);
    store.ownerSessions = sessions.filter((s) => s.expiresAt > now && !s.revokedAt);
    sessions.filter((s) => s.expiresAt <= now || s.revokedAt).forEach((s) => unpersist('ownerSessions', s.id));
    return true;
  } catch (err) {
    ready = false;
    await mongoose.disconnect().catch(() => undefined);
    throw new Error('MongoDB connection or hydration failed. Check MONGODB_URI and database access.');
  }
}

// Serialize each document independently. A deletion cannot overtake a pending upsert.
const writes = new Map<string, Promise<void>>();
const failed = new Set<string>();
const tracked = new AsyncLocalStorage<Promise<void>[]>();
export function storageReady(): boolean {
  return !config.mongoUri ? !isProd : mongoReady() && failed.size === 0;
}

function enqueue(key: string, write: () => Promise<unknown>): void {
  const previous = writes.get(key) ?? Promise.resolve();
  const operation = previous.then(async () => {
    let wait = 500;
    for (;;) {
      try {
        await write();
        failed.delete(key);
        return;
      } catch {
        if (!failed.has(key)) console.error('[mongo] write failed, pausing API until recovery');
        failed.add(key);
        await new Promise(resolve => setTimeout(resolve, wait));
        wait = Math.min(15000, wait * 2);
      }
    }
  });
  writes.set(key, operation);
  tracked.getStore()?.push(operation);
  void operation.then(() => { if (writes.get(key) === operation) writes.delete(key); });
}

export async function drainWrites(): Promise<void> {
  await Promise.all([...writes.values()]);
}

// Wait only for writes initiated by this request. A timed-out receipt stays in
// the student's outbox. A repeat of that answer must wait for the original write.
export const storageGuard: RequestHandler = (req, res, next) => {
  if (!config.mongoUri && !isProd) return next();
  const unavailable = () => res.status(503).json({ error: 'Database unavailable. Retry shortly.', code: 'storage/unavailable' });
  if (!storageReady()) { unavailable(); return; }
  const pending: Promise<void>[] = [];
  const send = res.json.bind(res);
  res.json = body => {
    const answer = req.path === '/student/answers';
    if (answer && body?.code === 'duplicate') pending.push(...writes.values());
    if (!pending.length) return send(body);
    let done = false;
    const timeout = setTimeout(() => {
      done = true;
      if (!res.destroyed) sendAfterFailure();
    }, 12000);
    function sendAfterFailure() {
      res.status(503);
      send({ error: 'Storage confirmation delayed. Retry shortly.', code: 'storage/pending' });
    }
    void Promise.all(pending.splice(0)).then(() => {
      clearTimeout(timeout);
      if (!done && !res.destroyed) send(body);
    });
    return res;
  };
  res.on('close', () => { pending.length = 0; });
  tracked.run(pending, next);
};

export function persist(collection: keyof typeof Models, doc: { id: string } & Record<string, unknown>): void {
  if (!ready) return;
  const { id, update } = toUpdate(structuredClone(doc));
  if (!update) return;
  enqueue(collection + ':' + id, () => Models[collection].updateOne({ _id: id }, update, { upsert: true }).exec());
}

function toUpdate(doc: { id: string } & Record<string, unknown>): { id: string; update: Record<string, unknown> | null } {
  const { id, ...rest } = doc;
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (value === undefined) $unset[key] = '';
    else $set[key] = value;
  }
  const update: Record<string, unknown> = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  return { id, update: Object.keys(update).length ? update : null };
}

export function unpersist(collection: keyof typeof Models, id: string): void {
  if (!ready) return;
  enqueue(collection + ':' + id, () => Models[collection].deleteOne({ _id: id }).exec());
}

// ── Contact messages for the owner console ────────────────────
/**
 * Only the newest few contact messages are kept in memory (the form needs them
 * for its daily limit), so the owner console reads and writes them in MongoDB
 * directly, and falls back to memory when there is no database.
 */
export interface ContactQuery {
  topic?: string;
  status?: ContactStatus;
  search?: string;
  /** Faculty access requests nobody has decided on yet. */
  facultyPending?: boolean;
  facultyDecision?: 'approved' | 'declined';
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function contactFilter(q: ContactQuery): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (q.topic) filter.topic = q.topic;
  // A message nobody has triaged has no status field at all.
  if (q.status === 'new') filter.status = { $in: [null, 'new'] };
  else if (q.status) filter.status = q.status;
  if (q.facultyPending) {
    filter.topic = 'faculty';
    filter.facultyDecision = { $exists: false };
    if (!q.status) filter.status = { $ne: 'archived' };
  }
  if (q.facultyDecision) filter.facultyDecision = q.facultyDecision;
  if (q.search) {
    const re = new RegExp(escapeRegex(q.search), 'i');
    filter.$or = [{ name: re }, { email: re }, { org: re }, { message: re }];
  }
  return filter;
}

/** Same rules as `contactFilter`, for the in-memory fallback. */
export function contactMatches(m: ContactMessage, q: ContactQuery): boolean {
  const status = m.status ?? 'new';
  if (q.facultyPending && (m.topic !== 'faculty' || m.facultyDecision || (!q.status && status === 'archived'))) return false;
  if (q.facultyDecision && m.facultyDecision !== q.facultyDecision) return false;
  if (q.topic && m.topic !== q.topic) return false;
  if (q.status && status !== q.status) return false;
  if (q.search) {
    const s = q.search.toLowerCase();
    if (![m.name, m.email, m.org, m.message].some((v) => (v ?? '').toLowerCase().includes(s))) return false;
  }
  return true;
}

const asContact = (row: Record<string, unknown>): ContactMessage => {
  const { _id, ...rest } = row;
  return { id: String(_id), ...rest } as unknown as ContactMessage;
};

export async function queryContactMessages(
  q: ContactQuery,
  skip: number,
  limit: number
): Promise<{ items: ContactMessage[]; total: number }> {
  if (!ready) {
    const rows = store.contactMessages.filter((m) => contactMatches(m, q)).sort((a, b) => b.createdAt - a.createdAt);
    return { items: rows.slice(skip, skip + limit), total: rows.length };
  }
  const filter = contactFilter(q);
  const [rows, total] = await Promise.all([
    Models.contactMessages.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Models.contactMessages.countDocuments(filter)
  ]);
  return { items: (rows as Record<string, unknown>[]).map(asContact), total };
}

export async function countContactMessages(q: ContactQuery): Promise<number> {
  if (!ready) return store.contactMessages.filter((m) => contactMatches(m, q)).length;
  return Models.contactMessages.countDocuments(contactFilter(q));
}

export async function findContactMessage(id: string): Promise<ContactMessage | null> {
  if (!ready) return store.contactMessages.find((m) => m.id === id) ?? null;
  const row = await Models.contactMessages.findOne({ _id: id }).lean();
  return row ? asContact(row as Record<string, unknown>) : null;
}

/** Awaited write, so the console can tell the owner when saving failed. */
export async function saveContactMessage(message: ContactMessage): Promise<void> {
  const inMemory = store.contactMessages.find((m) => m.id === message.id);
  if (inMemory) Object.assign(inMemory, message);
  if (!ready) return;
  const { id, update } = toUpdate(message as unknown as { id: string } & Record<string, unknown>);
  if (update) await Models.contactMessages.updateOne({ _id: id }, update, { upsert: true });
}

export async function deleteContactMessage(id: string): Promise<void> {
  store.contactMessages = store.contactMessages.filter((m) => m.id !== id);
  if (!ready) return;
  await Models.contactMessages.deleteOne({ _id: id });
}

/**
 * Every audit entry recorded anywhere in the app is mirrored to MongoDB.
 * Registered here (rather than inside security.ts) to keep that module free of
 * database imports.
 */
setAuditSink((entry: AuditEntry) => {
  store.auditLogs.push(entry);
  if (store.auditLogs.length > 2000) store.auditLogs.splice(0, store.auditLogs.length - 2000);
  persist('auditLogs', entry as unknown as { id: string } & Record<string, unknown>);
});
