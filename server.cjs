#!/usr/bin/env node
/* GREAT GENIUS GROUP - CBT Examination Portal backend.
 * Node.js (built-in modules only) + SQLite. Serves the SPA and a JSON API.
 * All marking, timing and admin authentication happen server-side. */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const REQUIRED_COUNTS = { english: 60, physics: 40, biology: 40, chemistry: 40 };
const SUBJECT_ORDER = ['english', 'physics', 'biology', 'chemistry'];
const SAVE_GRACE_MS = 15000; // answers accepted briefly after expiry (auto-submit race)

/* ------------------------------------------------------------------ data dir */
function resolveDataDir() {
  const candidates = [
    process.env.DATA_DIR,
    '/data',
    path.join(__dirname, 'data'),
    path.join(os.tmpdir(), 'ggg-cbt-data'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); return dir; }
    catch (_) { /* try next */ }
  }
  throw new Error('No writable data directory found');
}
const DATA_DIR = resolveDataDir();
const DB_PATH = path.join(DATA_DIR, 'ggg_cbt.db');

/* ------------------------------------------------------------------ database */
let db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, gmail TEXT NOT NULL UNIQUE,
  exam_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'registered'
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL UNIQUE,
  started_at INTEGER, duration_min INTEGER NOT NULL, expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'registered', qids TEXT NOT NULL DEFAULT '[]', ip TEXT
);
CREATE TABLE IF NOT EXISTS responses (
  session_id TEXT NOT NULL, qid TEXT NOT NULL, answer TEXT NOT NULL,
  answered_at INTEGER NOT NULL, PRIMARY KEY (session_id, qid)
);
CREATE TABLE IF NOT EXISTS results (
  id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL UNIQUE,
  english INTEGER NOT NULL, physics INTEGER NOT NULL, biology INTEGER NOT NULL, chemistry INTEGER NOT NULL,
  total INTEGER NOT NULL, percentage REAL NOT NULL, correct INTEGER NOT NULL,
  wrong INTEGER NOT NULL, unanswered INTEGER NOT NULL, time_used_sec INTEGER NOT NULL,
  submitted_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY, subject TEXT NOT NULL, topic TEXT NOT NULL, passage TEXT,
  q TEXT NOT NULL, opt_a TEXT NOT NULL, opt_b TEXT NOT NULL, opt_c TEXT NOT NULL, opt_d TEXT NOT NULL,
  answer INTEGER NOT NULL, explanation TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, custom INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS admin_tokens (token TEXT PRIMARY KEY, created_at INTEGER, expires_at INTEGER);
`);

/* ------------------------------------------------------------------ helpers */
const now = () => Date.now();
const rid = (bytes = 12) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function genExamId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let s = ''; for (const b of bytes) s += alphabet[b % alphabet.length];
  return `GGG-${new Date().getFullYear()}-${s}`;
}
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function json(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { throw new Error('Invalid JSON'); }
}
const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/* ------------------------------------------------------------------ settings */
const DEFAULT_INSTRUCTIONS = [
  'Enter your correct full name and Gmail address before you begin.',
  'Ensure your internet connection is stable throughout the examination.',
  'You have 2 hours and 30 minutes to complete the examination.',
  'The examination contains exactly 180 questions.',
  'All questions have four answer options: A, B, C and D.',
  'Select only one answer per question.',
  'You can move between questions and change your answers before final submission.',
  'Check the navigation panel for unanswered questions before you submit.',
  'The examination will be submitted automatically when the timer reaches zero.',
  'Do not refresh or close the examination page unnecessarily; your progress is saved automatically.',
  'Do not involve yourself in any form of examination malpractice.',
  'Your result will be displayed after successful submission.',
].join('\n');

const DEFAULT_SETTINGS = {
  exam_title: 'GREAT GENIUS GROUP CBT EXAMINATION',
  school_name: 'GREAT GENIUS GROUP',
  tagline: 'Excellence Through Knowledge',
  exam_date: '',
  duration_min: '150',
  exam_open: '1',
  results_visible: '1',
  allow_review: '1',
  allow_explanations: '0',
  instructions: DEFAULT_INSTRUCTIONS,
};

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) s[r.key] = r.value;
  return s;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(String(key), String(value));
}
function seedSettings() {
  const existing = new Set(db.prepare('SELECT key FROM settings').all().map((r) => r.key));
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) if (!existing.has(k)) setSetting(k, v);
  if (!existing.has('admin_code_hash')) setAdminCode(process.env.ADMIN_INIT_CODE || 'ADMIN123');
}
function setAdminCode(code) {
  const salt = crypto.randomBytes(16).toString('hex');
  setSetting('admin_code_salt', salt);
  setSetting('admin_code_hash', sha256(salt + ':' + String(code)));
}
function seedQuestions() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM questions').get().n;
  if (n > 0) return;
  const bank = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
  const ins = db.prepare(`INSERT OR REPLACE INTO questions
    (id, subject, topic, passage, q, opt_a, opt_b, opt_c, opt_d, answer, explanation, active, custom)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`);
  for (const q of bank) {
    ins.run(q.id, q.subject, q.topic, q.passage || null, q.q,
      q.options[0], q.options[1], q.options[2], q.options[3], q.answer, q.explanation);
  }
  console.log(`Seeded ${bank.length} questions into the database.`);
}
seedSettings();
seedQuestions();

/* ------------------------------------------------------------- question sets */
function activeQuestions(subject) {
  return db.prepare('SELECT * FROM questions WHERE subject = ? AND active = 1 ORDER BY id').all(subject);
}
function buildQuestionSet() {
  const qids = [];
  for (const subject of SUBJECT_ORDER) {
    let rows = activeQuestions(subject);
    shuffle(rows);
    qids.push(...rows.slice(0, REQUIRED_COUNTS[subject]).map((r) => r.id));
  }
  return qids;
}
function questionsByIds(qids) {
  const stmt = db.prepare('SELECT id, subject, topic, passage, q, opt_a, opt_b, opt_c, opt_d FROM questions WHERE id = ?');
  const out = [];
  for (const id of qids) {
    const r = stmt.get(id);
    if (!r) continue;
    out.push({ id: r.id, subject: r.subject, topic: r.topic, passage: r.passage, q: r.q, options: [r.opt_a, r.opt_b, r.opt_c, r.opt_d] });
  }
  return out;
}

/* --------------------------------------------------------------- examination */
function getCandidate(cid) { return db.prepare('SELECT * FROM candidates WHERE id = ?').get(cid); }
function getSession(cid) { return db.prepare('SELECT * FROM sessions WHERE candidate_id = ?').get(cid); }
function remainingSec(session) {
  if (!session.started_at) return session.duration_min * 60;
  return Math.max(0, Math.round((session.expires_at - now()) / 1000));
}

/* Server-side marking: subject scores normalised to 100 marks each (400 total). */
function markSession(candidate, session) {
  const qids = JSON.parse(session.qids || '[]');
  const answers = {};
  for (const r of db.prepare('SELECT qid, answer FROM responses WHERE session_id = ?').all(session.id)) answers[r.qid] = r.answer;
  const perSubject = { english: { n: 0, c: 0 }, physics: { n: 0, c: 0 }, biology: { n: 0, c: 0 }, chemistry: { n: 0, c: 0 } };
  let correct = 0, wrong = 0, unanswered = 0;
  const review = [];
  for (const qid of qids) {
    const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(qid);
    if (!q) continue;
    const stat = perSubject[q.subject]; stat.n++;
    const chosen = answers[qid]; // letter A-D or undefined
    let state = 'unanswered';
    if (chosen == null) { unanswered++; }
    else if (chosen.length === 1 && chosen.charCodeAt(0) - 65 === q.answer) { state = 'correct'; stat.c++; correct++; }
    else { state = 'wrong'; wrong++; }
    review.push({ id: q.id, subject: q.subject, topic: q.topic, passage: q.passage, q: q.q, options: [q.opt_a, q.opt_b, q.opt_c, q.opt_d], chosen: chosen || null, correct: q.answer, state, explanation: q.explanation });
  }
  const scores = {};
  for (const s of SUBJECT_ORDER) {
    const st = perSubject[s];
    scores[s] = st.n ? Math.round((st.c / st.n) * 100) : 0;
  }
  const total = SUBJECT_ORDER.reduce((t, s) => t + scores[s], 0);
  const percentage = Math.round((total / 400) * 1000) / 10;
  const timeUsed = Math.max(1, Math.round(((session.expires_at && now() > session.expires_at) ? session.expires_at : now()) - session.started_at) / 1000);
  const submittedAt = now();
  const result = {
    candidateId: candidate.id, name: candidate.name, gmail: candidate.gmail, examId: candidate.exam_id,
    scores, total, percentage, correct, wrong, unanswered,
    // flat subject scores for convenient rendering (same values as `scores`)
    english: scores.english, physics: scores.physics, biology: scores.biology, chemistry: scores.chemistry,
    timeUsedSec: Math.round(timeUsed), durationMin: session.duration_min,
    questionCount: qids.length, submittedAt,
  };
  db.prepare(`INSERT INTO results (id, candidate_id, session_id, english, physics, biology, chemistry, total, percentage,
    correct, wrong, unanswered, time_used_sec, submitted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(candidate_id) DO UPDATE SET session_id=excluded.session_id, english=excluded.english, physics=excluded.physics,
    biology=excluded.biology, chemistry=excluded.chemistry, total=excluded.total, percentage=excluded.percentage,
    correct=excluded.correct, wrong=excluded.wrong, unanswered=excluded.unanswered, time_used_sec=excluded.time_used_sec,
    submitted_at=excluded.submitted_at`)
    .run(rid(8), candidate.id, session.id, scores.english, scores.physics, scores.biology, scores.chemistry,
      total, percentage, correct, wrong, unanswered, result.timeUsedSec, submittedAt);
  db.prepare("UPDATE sessions SET status = 'completed' WHERE id = ?").run(session.id);
  db.prepare("UPDATE candidates SET status = 'submitted' WHERE id = ?").run(candidate.id);
  return { result, review };
}

function resultPayload(row) {
  return {
    candidateId: row.candidate_id, examId: null, // filled by caller from candidate
    english: row.english, physics: row.physics, biology: row.biology, chemistry: row.chemistry,
    total: row.total, percentage: row.percentage, correct: row.correct, wrong: row.wrong,
    unanswered: row.unanswered, timeUsedSec: row.time_used_sec, submittedAt: row.submitted_at,
    durationMin: null,
  };
}

/* --------------------------------------------------------- admin auth helpers */
function issueToken() {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO admin_tokens (token, created_at, expires_at) VALUES (?, ?, ?)')
    .run(token, now(), now() + 12 * 3600 * 1000);
  db.prepare('DELETE FROM admin_tokens WHERE expires_at < ?').run(now());
  return token;
}
function validAdmin(req) {
  const h = req.headers['authorization'] || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return false;
  const row = db.prepare('SELECT * FROM admin_tokens WHERE token = ?').get(token);
  return !!(row && row.expires_at > now());
}
const loginFails = new Map(); // ip -> {fails, until}
function loginAllowed(ip) {
  const f = loginFails.get(ip);
  return !f || now() > f.until;
}
function recordLoginFail(ip) {
  const f = loginFails.get(ip) || { fails: 0, until: 0 };
  f.fails++;
  if (f.fails >= 5) { f.until = now() + 5 * 60 * 1000; f.fails = 0; }
  loginFails.set(ip, f);
}

/* ------------------------------------------------------------------------- API
 * Dispatch table filled below; both parts share this module. */
const routes = [];
function route(method, pattern, handler, opts = {}) {
  // pattern like /api/result/:cid
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  // every /api/admin/* endpoint requires a valid administrator token
  routes.push({ method, rx, keys, handler, admin: opts.admin !== undefined ? !!opts.admin : pattern.startsWith('/api/admin/') });
}

/* ------------------------------------------------------- public: exam info */
route('GET', '/api/exam-info', (ctx) => {
  const s = getSettings();
  json(ctx.res, 200, {
    title: s.exam_title, schoolName: s.school_name, tagline: s.tagline,
    examOpen: s.exam_open === '1', resultsVisible: s.results_visible === '1',
    allowReview: s.allow_review === '1', allowExplanations: s.allow_explanations === '1',
    durationMin: Number(s.duration_min) || 150, examDate: s.exam_date,
    instructions: s.instructions.split('\n').filter(Boolean),
    questionsTotal: 180, subjects: REQUIRED_COUNTS,
  });
});

/* ------------------------------------------------------------ register */
route('POST', '/api/register', async (ctx) => {
  const s = getSettings();
  if (s.exam_open !== '1') return json(ctx.res, 403, { error: 'The examination is currently CLOSED. Please contact the examination administrator.' });
  const body = ctx.body;
  const name = String(body.name || '').trim().replace(/\s+/g, ' ');
  const gmail = String(body.gmail || '').trim().toLowerCase();
  if (!/^[A-Za-z][A-Za-z .'\-]{2,79}$/.test(name)) {
    return json(ctx.res, 400, { error: 'Enter your correct full name (letters only, at least 3 characters).' });
  }
  if (!/^[a-z0-9][a-z0-9._%+-]{2,}@gmail\.com$/.test(gmail)) {
    return json(ctx.res, 400, { error: 'Enter a VALID Gmail address (must end with @gmail.com).' });
  }
  const existing = db.prepare('SELECT * FROM candidates WHERE gmail = ?').get(gmail);
  if (existing) {
    const resultRow = db.prepare('SELECT id FROM results WHERE candidate_id = ?').get(existing.id);
    if (resultRow) {
      return json(ctx.res, 409, { error: `This Gmail address has already taken the examination. Candidate ID: ${existing.exam_id}. Duplicate attempts are not allowed.` });
    }
    const sess = getSession(existing.id);
    if (sess && sess.status === 'in_progress' && sess.expires_at > now()) {
      return json(ctx.res, 200, { status: 'resume', candidateId: existing.id, examId: existing.exam_id, name: existing.name });
    }
    if (sess && sess.status === 'in_progress' && sess.expires_at <= now()) {
      // unfinished but expired session: mark and refuse (should have auto-submitted)
      return json(ctx.res, 200, { status: 'resume', candidateId: existing.id, examId: existing.exam_id, name: existing.name });
    }
    // registered but never started -> allow re-entry with same data
    return json(ctx.res, 200, { status: 'registered', candidateId: existing.id, examId: existing.exam_id, name: existing.name });
  }
  const cid = rid(16); const examId = genExamId();
  db.prepare('INSERT INTO candidates (id, name, gmail, exam_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?)')
    .run(cid, name, gmail, examId, now(), 'registered');
  db.prepare('INSERT INTO sessions (id, candidate_id, duration_min, status, qids, ip) VALUES (?, ?, ?, ?, ?, ?)')
    .run(rid(16), cid, Number(s.duration_min) || 150, 'registered', '[]', ctx.ip);
  return json(ctx.res, 200, { status: 'registered', candidateId: cid, examId, name });
});

/* --------------------------------------------------------------- start exam */
route('POST', '/api/start', async (ctx) => {
  const s = getSettings();
  if (s.exam_open !== '1') return json(ctx.res, 403, { error: 'The examination is currently CLOSED.' });
  const candidate = getCandidate(ctx.body.candidateId);
  if (!candidate) return json(ctx.res, 404, { error: 'Candidate not found. Please register again.' });
  if (db.prepare('SELECT id FROM results WHERE candidate_id = ?').get(candidate.id)) {
    return json(ctx.res, 409, { error: 'You have already completed this examination. Duplicate attempts are not allowed.' });
  }
  const session = getSession(candidate.id);
  if (!session) return json(ctx.res, 404, { error: 'Session not found. Please register again.' });
  if (session.status === 'in_progress' && session.expires_at > now()) {
    return json(ctx.res, 200, { alreadyStarted: true, examState: examStatePayload(candidate, session) });
  }
  const durationMin = Number(session.duration_min) || Number(s.duration_min) || 150;
  const startedAt = now(); const expiresAt = startedAt + durationMin * 60000;
  const qids = buildQuestionSet();
  db.prepare("UPDATE sessions SET started_at = ?, expires_at = ?, duration_min = ?, status = 'in_progress', qids = ?, ip = ? WHERE id = ?")
    .run(startedAt, expiresAt, durationMin, JSON.stringify(qids), ctx.ip, session.id);
  db.prepare("UPDATE candidates SET status = 'in_progress' WHERE id = ?").run(candidate.id);
  return json(ctx.res, 200, {
    alreadyStarted: false,
    examState: {
      candidate: { id: candidate.id, name: candidate.name, gmail: candidate.gmail, examId: candidate.exam_id },
      questions: questionsByIds(qids), savedAnswers: {},
      startedAt, expiresAt, durationMin, serverTime: now(),
    },
  });
});

function examStatePayload(candidate, session) {
  const qids = JSON.parse(session.qids || '[]');
  const saved = {};
  for (const r of db.prepare('SELECT qid, answer FROM responses WHERE session_id = ?').all(session.id)) saved[r.qid] = r.answer;
  return {
    candidate: { id: candidate.id, name: candidate.name, gmail: candidate.gmail, examId: candidate.exam_id },
    questions: questionsByIds(qids), savedAnswers: saved,
    startedAt: session.started_at, expiresAt: session.expires_at, durationMin: session.duration_min, serverTime: now(),
  };
}

/* ------------------------------------------------------------ resume/status */
route('GET', '/api/exam-state/:cid', (ctx) => {
  const candidate = getCandidate(ctx.params.cid);
  if (!candidate) return json(ctx.res, 404, { error: 'Candidate not found.' });
  const session = getSession(candidate.id);
  if (!session || session.status !== 'in_progress' || !session.started_at) {
    return json(ctx.res, 409, { error: 'No active examination session.' });
  }
  if (session.expires_at <= now()) {
    const { result } = markSession(candidate, session);
    return json(ctx.res, 200, { autoSubmitted: true, result: decorateResult(result, candidate), settings: publicSettings(getSettings()) });
  }
  return json(ctx.res, 200, { examState: examStatePayload(candidate, session) });
});

route('GET', '/api/status/:cid', (ctx) => {
  const candidate = getCandidate(ctx.params.cid);
  if (!candidate) return json(ctx.res, 404, { exists: false });
  const session = getSession(candidate.id);
  const s = getSettings();
  const hasResult = !!db.prepare('SELECT id FROM results WHERE candidate_id = ?').get(candidate.id);
  let remainingSec = null;
  if (session && session.status === 'in_progress' && session.started_at) remainingSec = session.expires_at > now() ? Math.round((session.expires_at - now()) / 1000) : 0;
  return json(ctx.res, 200, {
    exists: true, status: hasResult ? 'submitted' : (session && session.status === 'in_progress' ? 'in_progress' : 'registered'),
    name: candidate.name, examId: candidate.exam_id, remainingSec,
    examOpen: s.exam_open === '1', resultsVisible: s.results_visible === '1',
    allowReview: s.allow_review === '1', allowExplanations: s.allow_explanations === '1',
  });
});

/* ------------------------------------------------------------- save answer */
route('POST', '/api/save-answer', async (ctx) => {
  const candidate = getCandidate(ctx.body.candidateId);
  if (!candidate) return json(ctx.res, 404, { error: 'Candidate not found.' });
  const session = getSession(candidate.id);
  if (!session || session.status !== 'in_progress') return json(ctx.res, 409, { error: 'No active session.' });
  if (session.expires_at + SAVE_GRACE_MS < now()) return json(ctx.res, 409, { error: 'Time is up.' });
  const qid = String(ctx.body.qid || ''); const answer = String(ctx.body.answer || '');
  if (!/^[A-D]$/.test(answer)) return json(ctx.res, 400, { error: 'Answer must be A, B, C or D.' });
  const known = JSON.parse(session.qids || '[]').includes(qid);
  if (!known) return json(ctx.res, 400, { error: 'Unknown question.' });
  db.prepare('INSERT INTO responses (session_id, qid, answer, answered_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, qid) DO UPDATE SET answer = excluded.answer, answered_at = excluded.answered_at')
    .run(session.id, qid, answer, now());
  json(ctx.res, 200, { ok: true });
});

/* ----------------------------------------------------------------- submit */
function decorateResult(result, candidate) {
  result.examId = candidate.exam_id;
  return result;
}
route('POST', '/api/submit', async (ctx) => {
  const candidate = getCandidate(ctx.body.candidateId);
  if (!candidate) return json(ctx.res, 404, { error: 'Candidate not found.' });
  const session = getSession(candidate.id);
  if (!session || !session.started_at) return json(ctx.res, 409, { error: 'The examination has not started.' });
  if (db.prepare('SELECT id FROM results WHERE candidate_id = ?').get(candidate.id)) {
    return json(ctx.res, 409, { error: 'This examination has already been submitted.' });
  }
  const s = getSettings();
  const { result } = markSession(candidate, session);
  if (s.results_visible === '1') return json(ctx.res, 200, { submitted: true, resultsVisible: true, result: decorateResult(result, candidate) });
  return json(ctx.res, 200, {
    submitted: true, resultsVisible: false,
    examId: candidate.exam_id, name: candidate.name,
    message: 'Your examination has been submitted successfully. Results are not yet published by the administrator.',
  });
});

/* ------------------------------------------------------------------ result */
route('GET', '/api/result/:cid', (ctx) => {
  const candidate = getCandidate(ctx.params.cid);
  if (!candidate) return json(ctx.res, 404, { error: 'Candidate not found.' });
  const s = getSettings();
  const row = db.prepare('SELECT * FROM results WHERE candidate_id = ?').get(candidate.id);
  if (!row) return json(ctx.res, 404, { error: 'No result found for this candidate.' });
  if (s.results_visible !== '1') {
    return json(ctx.res, 403, { error: 'Results have not been published yet. Please check back later.' });
  }
  const session = getSession(candidate.id);
  const result = resultPayload(row);
  result.examId = candidate.exam_id;
  result.name = candidate.name; result.gmail = candidate.gmail;
  result.durationMin = session ? session.duration_min : (Number(s.duration_min) || 150);
  return json(ctx.res, 200, { result, settings: publicSettings(s) });
});

/* ------------------------------------------------------------------ review */
route('GET', '/api/review/:cid', (ctx) => {
  const candidate = getCandidate(ctx.params.cid);
  if (!candidate) return json(ctx.res, 404, { error: 'Candidate not found.' });
  const s = getSettings();
  if (s.allow_review !== '1') return json(ctx.res, 403, { error: 'Answer review has been disabled by the administrator.' });
  const row = db.prepare('SELECT * FROM results WHERE candidate_id = ?').get(candidate.id);
  if (!row) return json(ctx.res, 404, { error: 'No submitted examination found.' });
  const session = getSession(candidate.id);
  const qids = JSON.parse(session.qids || '[]');
  const answers = {};
  for (const r of db.prepare('SELECT qid, answer FROM responses WHERE session_id = ?').all(session.id)) answers[r.qid] = r.answer;
  const items = [];
  for (const qid of qids) {
    const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(qid);
    if (!q) continue;
    items.push({
      id: q.id, subject: q.subject, topic: q.topic, passage: q.passage, q: q.q,
      options: [q.opt_a, q.opt_b, q.opt_c, q.opt_d], chosen: answers[qid] || null,
      correct: q.answer, explanation: s.allow_explanations === '1' ? q.explanation : null,
    });
  }
  return json(ctx.res, 200, { items, allowExplanations: s.allow_explanations === '1' });
});

function publicSettings(s) {
  return {
    examTitle: s.exam_title, schoolName: s.school_name, tagline: s.tagline, examDate: s.exam_date,
    durationMin: Number(s.duration_min) || 150, resultsVisible: s.results_visible === '1',
    allowReview: s.allow_review === '1', allowExplanations: s.allow_explanations === '1',
  };
}

/* ------------------------------------------------------------- admin: auth */
route('POST', '/api/admin/login', async (ctx) => {  const ip = ctx.ip;
  if (!loginAllowed(ip)) return json(ctx.res, 429, { error: 'Too many failed attempts. Try again in 5 minutes.' });
  const code = String(ctx.body.code || '');
  const s = getSettings();
  const salt = s.admin_code_salt || '';
  const hash = sha256(salt + ':' + code);
  if (!safeEqual(hash, s.admin_code_hash || '')) {
    recordLoginFail(ip);
    return json(ctx.res, 401, { error: 'Incorrect administrator code.' });
  }
  loginFails.delete(ip);
  const token = issueToken();
  return json(ctx.res, 200, { token, expiresAt: now() + 12 * 3600 * 1000 });
}, { admin: false });

/* --------------------------------------------------------- admin: overview */
route('GET', '/api/admin/overview', (ctx) => {
  const rows = adminRows();
  const completed = rows.filter((r) => r.result);
  const avg = (arr) => arr.length ? Math.round(arr.reduce((t, x) => t + x, 0) / arr.length * 10) / 10 : null;
  const totals = completed.map((r) => r.result.total);
  let highest = null, lowest = null;
  for (const r of completed) {
    if (!highest || r.result.total > highest.total) highest = { name: r.candidate.name, examId: r.candidate.exam_id, total: r.result.total };
    if (!lowest || r.result.total < lowest.total) lowest = { name: r.candidate.name, examId: r.candidate.exam_id, total: r.result.total };
  }
  const bank = SUBJECT_ORDER.map((s) => ({
    subject: s, active: activeQuestions(s).length, required: REQUIRED_COUNTS[s],
  }));
  json(ctx.res, 200, {
    registered: rows.length,
    inProgress: rows.filter((r) => !r.result && r.session && r.session.status === 'in_progress').length,
    completed: completed.length,
    notCompleted: rows.filter((r) => !r.result).length,
    avgTotal: avg(totals),
    avgSubject: {
      english: avg(completed.map((r) => r.result.english)),
      physics: avg(completed.map((r) => r.result.physics)),
      biology: avg(completed.map((r) => r.result.biology)),
      chemistry: avg(completed.map((r) => r.result.chemistry)),
    },
    highest, lowest,
    bank,
    settings: adminSettingsView(getSettings()),
  });
});

function adminRows() {
  const cands = db.prepare('SELECT * FROM candidates ORDER BY created_at DESC').all();
  const out = [];
  for (const c of cands) {
    const session = getSession(c.id);
    const result = db.prepare('SELECT * FROM results WHERE candidate_id = ?').get(c.id);
    out.push({ candidate: c, session, result });
  }
  return out;
}

/* ------------------------------------------------------- admin: candidates */
route('GET', '/api/admin/candidates', (ctx) => {
  const search = (ctx.query.get('search') || '').trim().toLowerCase();
  const status = ctx.query.get('status') || 'all';
  const min = ctx.query.get('min'); const max = ctx.query.get('max');
  let rows = adminRows();
  if (search) rows = rows.filter((r) =>
    r.candidate.name.toLowerCase().includes(search) ||
    r.candidate.gmail.toLowerCase().includes(search) ||
    r.candidate.exam_id.toLowerCase().includes(search));
  if (status === 'completed') rows = rows.filter((r) => !!r.result);
  if (status === 'incomplete') rows = rows.filter((r) => !r.result);
  if (status === 'in_progress') rows = rows.filter((r) => !r.result && r.session && r.session.status === 'in_progress');
  if (min !== null && min !== '' && !Number.isNaN(Number(min))) rows = rows.filter((r) => r.result && r.result.total >= Number(min));
  if (max !== null && max !== '' && !Number.isNaN(Number(max))) rows = rows.filter((r) => r.result && r.result.total <= Number(max));
  json(ctx.res, 200, {
    candidates: rows.map((r) => ({
      id: r.candidate.id, name: r.candidate.name, gmail: r.candidate.gmail, examId: r.candidate.exam_id,
      status: r.result ? 'submitted' : (r.session && r.session.status === 'in_progress' ? 'in_progress' : 'registered'),
      createdAt: r.candidate.created_at,
      startedAt: r.session && r.session.started_at, expiresAt: r.session && r.session.expires_at,
      result: r.result ? {
        english: r.result.english, physics: r.result.physics, biology: r.result.biology, chemistry: r.result.chemistry,
        total: r.result.total, percentage: r.result.percentage, correct: r.result.correct, wrong: r.result.wrong,
        unanswered: r.result.unanswered, timeUsedSec: r.result.time_used_sec, submittedAt: r.result.submitted_at,
      } : null,
    })),
  });
});

route('DELETE', '/api/admin/candidate/:id', (ctx) => {
  const c = getCandidate(ctx.params.id);
  if (!c) return json(ctx.res, 404, { error: 'Candidate not found.' });
  const session = getSession(c.id);
  db.exec('BEGIN');
  try {
    if (session) db.prepare('DELETE FROM responses WHERE session_id = ?').run(session.id);
    db.prepare('DELETE FROM sessions WHERE candidate_id = ?').run(c.id);
    db.prepare('DELETE FROM results WHERE candidate_id = ?').run(c.id);
    db.prepare('DELETE FROM candidates WHERE id = ?').run(c.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  json(ctx.res, 200, { ok: true });
});

/* ------------------------------------------------------- admin: question bank */
function questionRow(r) {
  return { id: r.id, subject: r.subject, topic: r.topic, passage: r.passage, q: r.q,
    options: [r.opt_a, r.opt_b, r.opt_c, r.opt_d], answer: r.answer, explanation: r.explanation,
    active: !!r.active, custom: !!r.custom };
}
route('GET', '/api/admin/questions', (ctx) => {
  const subject = ctx.query.get('subject');
  const search = (ctx.query.get('search') || '').trim().toLowerCase();
  let rows = db.prepare('SELECT * FROM questions ORDER BY subject, id').all();
  if (subject && SUBJECT_ORDER.includes(subject)) rows = rows.filter((r) => r.subject === subject);
  if (search) rows = rows.filter((r) => (r.q + ' ' + r.topic).toLowerCase().includes(search));
  json(ctx.res, 200, { questions: rows.map(questionRow), counts: bankCounts() });
});
function bankCounts() {
  const c = {};
  for (const s of SUBJECT_ORDER) c[s] = activeQuestions(s).length;
  return c;
}
route('POST', '/api/admin/questions', async (ctx) => {
  const b = ctx.body;
  const subject = String(b.subject || '');
  if (!SUBJECT_ORDER.includes(subject)) return json(ctx.res, 400, { error: 'Invalid subject.' });
  const topic = String(b.topic || 'General').trim().slice(0, 80);
  const q = String(b.q || '').trim();
  const opts = [b.opt_a, b.opt_b, b.opt_c, b.opt_d].map((o) => String(o || '').trim());
  const answer = Number(b.answer);
  const explanation = String(b.explanation || '').trim().slice(0, 2000);
  if (q.length < 5) return json(ctx.res, 400, { error: 'Question text is too short.' });
  if (opts.some((o) => !o)) return json(ctx.res, 400, { error: 'All four options are required.' });
  if (!(answer >= 0 && answer <= 3)) return json(ctx.res, 400, { error: 'Select which option is correct.' });
  if (!explanation) return json(ctx.res, 400, { error: 'An explanation is required.' });
  const id = 'X' + rid(6).toUpperCase().replace(/[^A-Z0-9]/g, '');
  db.prepare(`INSERT INTO questions (id, subject, topic, passage, q, opt_a, opt_b, opt_c, opt_d, answer, explanation, active, custom)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 1, 1)`)
    .run(id, subject, topic, q, ...opts, answer, explanation);
  json(ctx.res, 200, { ok: true, id });
});
route('PUT', '/api/admin/questions/:id', async (ctx) => {
  const existing = db.prepare('SELECT * FROM questions WHERE id = ?').get(ctx.params.id);
  if (!existing) return json(ctx.res, 404, { error: 'Question not found.' });
  const b = ctx.body;
  const q = String(b.q || '').trim();
  const opts = [b.opt_a, b.opt_b, b.opt_c, b.opt_d].map((o) => String(o == null ? '' : o).trim());
  const answer = Number(b.answer);
  const explanation = String(b.explanation || '').trim().slice(0, 2000);
  const topic = String(b.topic || existing.topic).trim().slice(0, 80);
  if (q.length < 5 || opts.some((o) => !o) || !(answer >= 0 && answer <= 3) || !explanation) {
    return json(ctx.res, 400, { error: 'All fields (question, four options, correct answer, explanation) are required.' });
  }
  db.prepare('UPDATE questions SET topic=?, q=?, opt_a=?, opt_b=?, opt_c=?, opt_d=?, answer=?, explanation=?, custom=1 WHERE id=?')
    .run(topic, q, ...opts, answer, explanation, ctx.params.id);
  json(ctx.res, 200, { ok: true });
});
route('DELETE', '/api/admin/questions/:id', (ctx) => {
  const existing = db.prepare('SELECT * FROM questions WHERE id = ?').get(ctx.params.id);
  if (!existing) return json(ctx.res, 404, { error: 'Question not found.' });
  db.prepare('UPDATE questions SET active = 0 WHERE id = ?').run(ctx.params.id);
  json(ctx.res, 200, { ok: true, note: 'Question removed from the examination (records kept).' });
});
route('POST', '/api/admin/reset-bank', (ctx) => {
  // restore every original question to its verified content, drop admin-added ones
  const bank = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
  const upd = db.prepare('UPDATE questions SET subject=?, topic=?, passage=?, q=?, opt_a=?, opt_b=?, opt_c=?, opt_d=?, answer=?, explanation=?, custom=0 WHERE id=?');
  for (const q of bank) {
    upd.run(q.subject, q.topic, q.passage || null, q.q, q.options[0], q.options[1], q.options[2], q.options[3], q.answer, q.explanation, q.id);
  }
  db.prepare('DELETE FROM questions WHERE custom = 1').run();
  db.prepare('UPDATE questions SET active = 1').run();
  seedQuestions();
  json(ctx.res, 200, { ok: true, counts: bankCounts() });
});

/* ----------------------------------------------------------- admin: settings */
function adminSettingsView(s) {
  const { admin_code_salt, admin_code_hash, ...rest } = s;
  return rest;
}
route('GET', '/api/admin/settings', (ctx) => {
  json(ctx.res, 200, { settings: adminSettingsView(getSettings()) });
});
route('POST', '/api/admin/settings', async (ctx) => {
  const b = ctx.body || {};
  if (b.exam_title !== undefined) setSetting('exam_title', String(b.exam_title).trim().slice(0, 120) || DEFAULT_SETTINGS.exam_title);
  if (b.exam_date !== undefined) setSetting('exam_date', String(b.exam_date).trim().slice(0, 60));
  if (b.duration_min !== undefined) {
    const d = Number(b.duration_min);
    if (!Number.isFinite(d) || d < 10 || d > 300) return json(ctx.res, 400, { error: 'Duration must be between 10 and 300 minutes.' });
    setSetting('duration_min', String(Math.round(d)));
  }
  if (b.instructions !== undefined) setSetting('instructions', String(b.instructions).slice(0, 5000));
  for (const k of ['exam_open', 'results_visible', 'allow_review', 'allow_explanations']) {
    if (b[k] !== undefined) setSetting(k, b[k] ? '1' : '0');
  }
  json(ctx.res, 200, { ok: true, settings: getSettings() });
});
route('POST', '/api/admin/change-code', async (ctx) => {
  const current = String(ctx.body.currentCode || '');
  const next = String(ctx.body.newCode || '');
  const s = getSettings();
  if (!safeEqual(sha256((s.admin_code_salt || '') + ':' + current), s.admin_code_hash || '')) {
    return json(ctx.res, 401, { error: 'The current code is incorrect.' });
  }
  if (next.length < 6) return json(ctx.res, 400, { error: 'The new code must be at least 6 characters.' });
  setAdminCode(next);
  db.prepare('DELETE FROM admin_tokens').run(); // force re-login everywhere
  json(ctx.res, 200, { ok: true });
});

/* ------------------------------------------------------------ admin: exports */
function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function exportRows() {
  return adminRows().filter((r) => r.result);
}
route('GET', '/api/admin/export/csv', (ctx) => {
  const header = ['Exam ID', 'Full Name', 'Gmail', 'Status', 'English (/100)', 'Physics (/100)', 'Biology (/100)', 'Chemistry (/100)', 'Total (/400)', 'Percentage', 'Correct', 'Wrong', 'Unanswered', 'Time Used (min)', 'Submitted At'];
  const lines = [header.join(',')];
  for (const r of exportRows()) {
    const x = r.result;
    lines.push([r.candidate.exam_id, r.candidate.name, r.candidate.gmail, 'Completed',
      x.english, x.physics, x.biology, x.chemistry, x.total, x.percentage, x.correct, x.wrong, x.unanswered,
      Math.round(x.time_used_sec / 60), new Date(x.submitted_at).toISOString()].map(csvEscape).join(','));
  }
  ctx.res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="GGG_results.csv"' });
  ctx.res.end('\ufeff' + lines.join('\r\n'));
});
function xmlEsc(s) { return esc(s); }
route('GET', '/api/admin/export/xls', (ctx) => {
  const header = ['Exam ID', 'Full Name', 'Gmail', 'Status', 'English (/100)', 'Physics (/100)', 'Biology (/100)', 'Chemistry (/100)', 'Total (/400)', 'Percentage', 'Correct', 'Wrong', 'Unanswered', 'Time Used (min)', 'Submitted At'];
  let rowsXml = '';
  const cell = (v) => `<Cell><Data ss:Type="String">${xmlEsc(v)}</Data></Cell>`;
  const num = (v) => `<Cell><Data ss:Type="Number">${Number(v) || 0}</Data></Cell>`;
  rowsXml += '<Row>' + header.map((h) => `<Cell ss:StyleID="hdr"><Data ss:Type="String">${xmlEsc(h)}</Data></Cell>`).join('') + '</Row>';
  for (const r of exportRows()) {
    const x = r.result;
    rowsXml += '<Row>' + [cell(r.candidate.exam_id), cell(r.candidate.name), cell(r.candidate.gmail), cell('Completed'),
      num(x.english), num(x.physics), num(x.biology), num(x.chemistry), num(x.total), num(x.percentage),
      num(x.correct), num(x.wrong), num(x.unanswered), num(Math.round(x.time_used_sec / 60)), cell(new Date(x.submitted_at).toISOString())].join('') + '</Row>';
  }
  const xml = `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="hdr"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#0B2447" ss:Pattern="Solid"/></Style></Styles>
<Worksheet ss:Name="GGG Results"><Table>${rowsXml}</Table></Worksheet></Workbook>`;
  ctx.res.writeHead(200, { 'Content-Type': 'application/vnd.ms-excel', 'Content-Disposition': 'attachment; filename="GGG_results.xls"' });
  ctx.res.end(xml);
});

/* ------------------------------------------------------- admin: backup/restore */
route('GET', '/api/admin/backup', (ctx) => {
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
  const tmp = path.join(DATA_DIR, `ggg_backup_${Date.now()}.db`);
  fs.copyFileSync(DB_PATH, tmp);
  const body = fs.readFileSync(tmp);
  fs.unlinkSync(tmp);
  ctx.res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="GGG_database_backup_${new Date().toISOString().slice(0, 10)}.db"`,
  });
  ctx.res.end(body);
});
route('POST', '/api/admin/restore', async (ctx) => {
  const buf = await readBody(ctx.req, 25 * 1024 * 1024);
  if (buf.slice(0, 16).toString('utf8') !== 'SQLite format 3\0') {
    return json(ctx.res, 400, { error: 'The uploaded file is not a SQLite database.' });
  }
  const tmp = path.join(DATA_DIR, `restore_${Date.now()}.db`);
  fs.writeFileSync(tmp, buf);
  let check;
  try { check = new DatabaseSync(tmp); check.prepare('SELECT COUNT(*) AS n FROM candidates').get(); }
  catch (e) { try { check && check.close(); } catch (_) {} fs.unlinkSync(tmp); return json(ctx.res, 400, { error: 'Invalid backup file: ' + e.message }); }
  check.close();
  db.close();
  fs.copyFileSync(tmp, DB_PATH);
  fs.unlinkSync(tmp);
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  json(ctx.res, 200, { ok: true, message: 'Database restored successfully.' });
});

/* ------------------------------------------------------------- static files */
function serveStatic(req, res, pathname) {
  let file = pathname === '/' ? 'index.html' : pathname.slice(1);
  file = file.replace(/\\/g, '/').replace(/\.\./g, '');
  let full = path.join(PUBLIC_DIR, file);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) full = path.join(PUBLIC_DIR, 'index.html');
  const ext = path.extname(full).toLowerCase();
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
  const body = fs.readFileSync(full);
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-store' : 'max-age=300' });
  res.end(body);
}

/* ------------------------------------------------------------------ server */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (pathname.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.rx.exec(pathname);
      if (!m) continue;
      if (r.admin && !validAdmin(req)) return json(res, 401, { error: 'Administrator authentication required.' });
      const params = {};
      r.keys.forEach((k, i) => { params[k] = m[i + 1]; });
      const ctx = { req, res, params, query: url.searchParams, ip, body: {} };
      try {
        if (req.method === 'POST' || req.method === 'PUT') ctx.body = await readJson(req);
        await r.handler(ctx);
      } catch (err) {
        console.error('API error', pathname, err);
        if (!res.headersSent) json(res, 500, { error: 'Internal server error' });
      }
      return;
    }
    return json(res, 404, { error: 'Unknown API endpoint' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
  serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`GREAT GENIUS GROUP CBT server running at http://${HOST}:${PORT} (data: ${DB_PATH})`);
});
