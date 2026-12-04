/**
 * Elite SACCO Mbarara — standalone server
 * Express + better-sqlite3, with server-side authentication.
 *
 * Setup:
 *   npm install
 *   node server.js            (app.db and index.html must sit in the same folder)
 *
 * Then open http://localhost:8080
 *
 * Environment variables:
 *   PORT              (default 8080)
 *   HOST              (default 127.0.0.1)
 *   DB_FILE           (default app.db next to this file)
 *   HTML_FILE         (default index.html next to this file)
 *   ADMIN_PASSWORD    Initial password for the seeded Admin (only used while that account has no
 *                     password yet, i.e. on the first start). The admin must change it at first
 *                     sign-in. If unset, the legacy default "Admin" is used and a warning is logged.
 *   TRUST_PROXY       Number of reverse proxies in front of Node (default 1, correct for cPanel).
 *                     Needed so client IPs (rate limiting) and https detection (Secure cookies) work.
 *   COOKIE_SECURE     Set to 1 to always mark the session cookie Secure (use on https hosting if the
 *                     proxy does not forward X-Forwarded-Proto).
 *   FORCE_HTTPS       Set to 1 to redirect http:// requests to https://.
 *   SESSION_IDLE_MIN  Sign out after this many idle minutes (default 60).
 *   SESSION_MAX_HOURS Hard session lifetime in hours (default 12).
 *   ALLOWED_ORIGINS   Extra comma-separated origins allowed to POST/PUT (normally not needed).
 *
 * Security model
 *   - Every /api route except login, logout and /healthz needs a valid session cookie
 *     (HttpOnly, SameSite=Strict, random 256-bit token, stored only as a SHA-256 hash).
 *   - Passwords are hashed with scrypt and never leave the server. They are not part of the
 *     application state any more.
 *   - Users and role permissions are controlled by the server: creating users, resetting
 *     credentials and removing users are Admin-only endpoints, and saving the app state cannot
 *     change them (non-Admins cannot change role permissions).
 *   - Access Levels are enforced here, not just on the screens: every save is compared with the stored data
 *     and refused if the user may not make that change (see rules.js). Only the System Admin can edit or
 *     delete existing members, loan requests, loans, repayments, deposits and withdrawals.
 *   - The activity log only grows: old entries cannot be edited or removed through the API.
 *   - Login is rate-limited per IP and per handle. State-changing requests must come from this
 *     site's own origin (CSRF defence).
 *
 * Endpoints
 *   GET  /                     the app (public: it only contains the sign-in screen and code)
 *   POST /api/auth/login       {id, password}  -> sets the session cookie
 *   POST /api/auth/logout
 *   GET  /api/auth/me
 *   POST /api/auth/change-password   {currentPassword, newPassword, newHandle?}
 *   GET  /api/auth/log         (Admin) recent sign-in events
 *   GET  /api/users            list system users (no passwords)
 *   POST /api/users            (Admin) {name, handle, role, ini, password}
 *   POST /api/users/reset      (Admin) {id, handle?, password}
 *   DELETE /api/users/:id      (Admin)
 *   GET  /api/state            application state as this role may see it (users injected by the server)
 *   GET  /api/state/rev        current version number (to detect other users' saves)
 *   PUT  /api/state            save; must carry the _rev it was loaded with; 403 if not permitted, 409 if stale
 *                              (POST also accepted: used by sendBeacon on page close)
 *   GET  /healthz              "ok"
 *   GET  /api/data, POST /api/save   (Admin) relational JSON API over app.db
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');
const auth = require('./auth');
const rules = require('./rules');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const DB_FILE = path.resolve(process.env.DB_FILE || path.join(__dirname, 'app.db'));
const HTML_FILE = path.resolve(process.env.HTML_FILE || path.join(__dirname, 'index.html'));
const LEGACY_JSON = path.join(__dirname, 'esacco-data.json'); // from the old Node-only runtime
const BODY_LIMIT = process.env.BODY_LIMIT || '25mb';
const SNAPSHOT_EVERY_MS = 10 * 60 * 1000; // at most one history snapshot per 10 minutes
const SNAPSHOT_KEEP = 50;
const AUDIT_MAX = 5000;

const TRUST_PROXY = process.env.TRUST_PROXY === undefined ? 1 : (Number.isNaN(Number(process.env.TRUST_PROXY)) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY));
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const FORCE_HTTPS = process.env.FORCE_HTTPS === '1';
const IDLE_MS = (Number(process.env.SESSION_IDLE_MIN) || 60) * 60 * 1000;
const ABS_MS = (Number(process.env.SESSION_MAX_HOURS) || 12) * 60 * 60 * 1000;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

const DOMAIN = '@elitesacco.co.ug';
const ROLES = ['Admin', 'Treasurer', 'Credit Supervisor', 'Credit Officer'];
const COOKIE = 'esacco_sid';

/* ---------------- database ---------------- */
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS app_state (
    id      INTEGER PRIMARY KEY CHECK (id = 1),
    json    TEXT NOT NULL,
    updated TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS state_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    data       TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    role TEXT NOT NULL CHECK(role IN('Admin','Treasurer','Credit Supervisor','Credit Officer')),
    initials TEXT,
    password TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id        TEXT PRIMARY KEY,           -- SHA-256 of the cookie token
    user_id   INTEGER NOT NULL,
    created   INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    ip        TEXT,
    ua        TEXT
  );
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS auth_log (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    t      TEXT NOT NULL,
    event  TEXT NOT NULL,
    handle TEXT,
    ip     TEXT,
    detail TEXT
  );
`);
// columns added for server-side auth (the users table already ships in app.db)
{
  const st = db.prepare('PRAGMA table_info(app_state)').all().map((c) => c.name);
  if (!st.includes('rev')) db.exec('ALTER TABLE app_state ADD COLUMN rev INTEGER NOT NULL DEFAULT 0');
}
{
  const have = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!have.includes('must_change')) db.exec('ALTER TABLE users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0');
  if (!have.includes('last_login')) db.exec('ALTER TABLE users ADD COLUMN last_login TEXT');
}

const qGet = db.prepare('SELECT json AS data, updated AS updated_at, rev FROM app_state WHERE id = 1');
const qUpsert = db.prepare(`
  INSERT INTO app_state (id, json, updated, rev) VALUES (1, @data, @ts, 1)
  ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated = excluded.updated, rev = app_state.rev + 1
`);
const qLastSnap = db.prepare('SELECT created_at FROM state_history ORDER BY id DESC LIMIT 1');
const qAddSnap = db.prepare('INSERT INTO state_history (data, created_at) VALUES (?, ?)');
const qPruneSnap = db.prepare(
  'DELETE FROM state_history WHERE id NOT IN (SELECT id FROM state_history ORDER BY id DESC LIMIT ?)'
);

const saveState = db.transaction((json) => {
  const now = new Date();
  const ts = now.toISOString();
  const last = qLastSnap.get();
  // keep a rolling history so a bad save can be recovered from
  if (!last || now - new Date(last.created_at) >= SNAPSHOT_EVERY_MS) {
    const prev = qGet.get();
    if (prev) {
      qAddSnap.run(prev.data, prev.updated_at);
      qPruneSnap.run(SNAPSHOT_KEEP);
    }
  }
  qUpsert.run({ data: json, ts });
});

/* ---------------- users, sessions, log ---------------- */
const qUserById = db.prepare('SELECT id, name, email, role, initials, password, must_change FROM users WHERE id = ?');
const qUserByEmail = db.prepare('SELECT id, name, email, role, initials, password, must_change FROM users WHERE email = ?');
const qUsers = db.prepare('SELECT id, name, email, role, initials FROM users ORDER BY id');
const qInsUser = db.prepare('INSERT INTO users (name, email, role, initials, password, must_change) VALUES (?, ?, ?, ?, ?, ?)');
const qCountAdmins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'Admin'");

const qSessGet = db.prepare(`
  SELECT s.id AS sid, s.created, s.last_seen,
         u.id, u.name, u.email, u.role, u.initials, u.must_change
  FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`);
const qSessAdd = db.prepare('INSERT INTO sessions (id, user_id, created, last_seen, ip, ua) VALUES (?, ?, ?, ?, ?, ?)');
const qSessTouch = db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?');
const qSessDel = db.prepare('DELETE FROM sessions WHERE id = ?');
const qSessDelUser = db.prepare('DELETE FROM sessions WHERE user_id = ?');
const qSessDelUserExcept = db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?');
const qSessPurge = db.prepare('DELETE FROM sessions WHERE created < ? OR last_seen < ?');
const qLogAdd = db.prepare('INSERT INTO auth_log (t, event, handle, ip, detail) VALUES (?, ?, ?, ?, ?)');
const qLogRecent = db.prepare('SELECT t, event, handle, ip, detail FROM auth_log ORDER BY id DESC LIMIT ?');
const qLogPrune = db.prepare('DELETE FROM auth_log WHERE id NOT IN (SELECT id FROM auth_log ORDER BY id DESC LIMIT 20000)');

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, ini: u.initials || '' });
const publicUsers = () => qUsers.all().map(publicUser);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const logAuth = (event, handle, req, detail) => {
  try {
    qLogAdd.run(new Date().toISOString(), event, handle || null, req && req.ip ? String(req.ip) : null, detail ? String(detail).slice(0, 300) : null);
  } catch (e) { /* logging must never break a request */ }
};

const normHandle = (s) => {
  let h = String(s || '').trim().toLowerCase();
  if (!h) return '';
  if (!h.includes('@')) h += DOMAIN;
  return h;
};
const validHandle = (email) => /^[a-z0-9][a-z0-9._-]{0,63}@elitesacco\.co\.ug$/.test(email);
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
const cleanIni = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
const deriveIni = (name) => name.split(/\s+/).map((w) => w[0] || '').join('').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);

/* ---------------- sign-in throttling (in memory) ---------------- */
class Limiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.m = new Map();
  }
  _get(key) {
    const e = this.m.get(key);
    if (e && Date.now() > e.reset) {
      this.m.delete(key);
      return null;
    }
    return e || null;
  }
  blockedFor(key) { // milliseconds until another attempt is allowed, 0 if allowed
    const e = this._get(key);
    return e && e.n >= this.max ? e.reset - Date.now() : 0;
  }
  hit(key) {
    const e = this._get(key);
    if (e) e.n++;
    else {
      if (this.m.size > 20000) this.m.clear(); // bounded memory under attack
      this.m.set(key, { n: 1, reset: Date.now() + this.windowMs });
    }
  }
  clear(key) { this.m.delete(key); }
  sweep() {
    const now = Date.now();
    for (const [k, e] of this.m) if (now > e.reset) this.m.delete(k);
  }
}
const WINDOW = 15 * 60 * 1000;
const ipLimit = new Limiter(30, WINDOW);        // failed sign-ins from one address
const pairLimit = new Limiter(6, WINDOW);       // failed sign-ins for one handle from one address
const handleLimit = new Limiter(12, WINDOW);    // failed sign-ins for one handle from anywhere
const pwLimit = new Limiter(6, WINDOW);         // wrong "current password" on change-password, per user

/* ---------------- app ---------------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY);

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'", // the app uses inline scripts/handlers; nothing is loaded from other sites
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self' blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
  if (FORCE_HTTPS && !req.secure && req.path !== '/healthz') {
    return res.redirect(308, 'https://' + (req.get('host') || '') + req.originalUrl);
  }
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});

// CSRF defence (in addition to SameSite=Strict): browsers always send Origin on POST/PUT/DELETE,
// so a request that does not come from this site is rejected.
const sameOrigin = (req) => {
  const o = req.get('origin') || req.get('referer');
  if (!o) return false;
  let u;
  try { u = new URL(o); } catch (e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const hosts = [req.get('host')];
  if (TRUST_PROXY) hosts.push(String(req.get('x-forwarded-host') || '').split(',')[0].trim());
  if (hosts.filter(Boolean).some((h) => h.toLowerCase() === u.host.toLowerCase())) return true;
  return ALLOWED_ORIGINS.includes(u.origin);
};
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'Cross-site request blocked.', code: 'BAD_ORIGIN' });
  next();
});
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/* ---- cookies and sessions ---- */
const getCookie = (req, name) => {
  const h = req.headers.cookie;
  if (!h) return null;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { return null; }
    }
  }
  return null;
};
const cookieFlags = (req) => '; Path=/; HttpOnly; SameSite=Strict' + (req.secure || COOKIE_SECURE ? '; Secure' : '');
const setSessionCookie = (req, res, token) => res.append('Set-Cookie', COOKIE + '=' + token + cookieFlags(req));
const clearSessionCookie = (req, res) => res.append('Set-Cookie', COOKIE + '=; Max-Age=0' + cookieFlags(req));

const newSession = (req, res, userId) => {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  qSessAdd.run(sha256(token), userId, now, now, String(req.ip || '').slice(0, 64), String(req.get('user-agent') || '').slice(0, 200));
  setSessionCookie(req, res, token);
  return sha256(token);
};

const authenticate = (req) => {
  const token = getCookie(req, COOKIE);
  if (!token || token.length > 200) return null;
  const sid = sha256(token);
  const s = qSessGet.get(sid);
  if (!s) return null;
  const now = Date.now();
  if (now - s.created > ABS_MS || now - s.last_seen > IDLE_MS) {
    qSessDel.run(sid);
    return null;
  }
  if (now - s.last_seen > 30 * 1000) qSessTouch.run(now, sid); // sliding idle timeout, at most one write per 30 s
  return { id: s.id, name: s.name, email: s.email, role: s.role, initials: s.initials, must_change: s.must_change, sid };
};

const needAuth = (allowMustChange) => (req, res, next) => {
  const u = authenticate(req);
  if (!u) {
    if (getCookie(req, COOKIE)) clearSessionCookie(req, res);
    return res.status(401).json({ error: 'Please sign in.', code: 'UNAUTHENTICATED' });
  }
  req.user = u;
  if (u.must_change && !allowMustChange) {
    return res.status(403).json({ error: 'You must set a new password before continuing.', code: 'PASSWORD_CHANGE_REQUIRED' });
  }
  next();
};
const requireAuth = needAuth(false);
const requireAuthAny = needAuth(true);
const requireAdmin = (req, res, next) =>
  req.user.role === 'Admin' ? next() : res.status(403).json({ error: 'Only the System Admin can do this.', code: 'FORBIDDEN' });

const jsonBody = express.json({ limit: BODY_LIMIT, strict: true }); // sendBeacon posts a Blob typed application/json
const smallJson = express.json({ limit: '20kb', strict: true });

app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

/* ---------------- auth routes ---------------- */
const userView = (u) => publicUser({ ...u, initials: u.initials });

app.post('/api/auth/login', smallJson, async (req, res) => {
  const body = req.body || {};
  const handle = normHandle(body.id);
  const pw = body.password;
  const fail = (status, msg) => res.status(status).json({ error: msg });
  if (typeof pw !== 'string' || !handle || handle.length > 120 || pw.length > 1024) return fail(400, 'Enter your login handle and password.');

  const pairKey = req.ip + '|' + handle;
  const wait = Math.max(ipLimit.blockedFor(req.ip), pairLimit.blockedFor(pairKey), handleLimit.blockedFor(handle));
  if (wait > 0) {
    logAuth('login_blocked', handle, req);
    res.set('Retry-After', String(Math.ceil(wait / 1000)));
    return fail(429, 'Too many failed attempts. Please wait ' + Math.ceil(wait / 60000) + ' minute(s) and try again.');
  }

  try {
    const u = qUserByEmail.get(handle);
    const ok = await auth.verifyPassword(pw, u && u.password ? u.password : await auth.dummyHash());
    if (!u || !u.password || !ok) {
      ipLimit.hit(req.ip);
      pairLimit.hit(pairKey);
      handleLimit.hit(handle);
      logAuth('login_failed', handle, req);
      return fail(401, 'Invalid email or password.');
    }
    pairLimit.clear(pairKey);
    handleLimit.clear(handle);
    if (auth.needsRehash(u.password)) {
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await auth.hashPassword(pw), u.id);
    }
    db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(new Date().toISOString(), u.id);
    newSession(req, res, u.id);
    logAuth('login_ok', handle, req);
    res.json({ user: userView(u), mustChange: !!u.must_change });
  } catch (e) {
    console.error('login failed:', e.message);
    fail(500, 'Sign-in failed. Try again.');
  }
});

app.post('/api/auth/logout', (req, res) => {
  const token = getCookie(req, COOKIE);
  if (token && token.length <= 200) {
    const s = qSessGet.get(sha256(token));
    qSessDel.run(sha256(token));
    if (s) logAuth('logout', s.email, req);
  }
  clearSessionCookie(req, res);
  res.status(204).end();
});

app.get('/api/auth/me', requireAuthAny, (req, res) => {
  res.json({ user: userView(req.user), mustChange: !!req.user.must_change });
});

app.post('/api/auth/change-password', requireAuthAny, smallJson, async (req, res) => {
  const { currentPassword, newPassword, newHandle } = req.body || {};
  const u = qUserById.get(req.user.id);
  const key = 'u' + u.id;
  const wait = pwLimit.blockedFor(key);
  if (wait > 0) return res.status(429).json({ error: 'Too many attempts. Please wait ' + Math.ceil(wait / 60000) + ' minute(s).' });
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') return res.status(400).json({ error: 'Current and new password are required.' });
  try {
    if (!(await auth.verifyPassword(currentPassword, u.password || await auth.dummyHash()))) {
      pwLimit.hit(key);
      logAuth('password_change_failed', u.email, req);
      return res.status(403).json({ error: 'Current password is incorrect.' });
    }
    let handle = u.email;
    if (newHandle !== undefined && newHandle !== null && String(newHandle).trim() !== '') {
      if (u.role !== 'Admin') return res.status(403).json({ error: 'Only the System Admin can change a login handle. Ask the Admin.' });
      handle = normHandle(newHandle);
      if (!validHandle(handle)) return res.status(400).json({ error: 'Login handle may contain only letters, numbers, dots, hyphens and underscores (e.g. jane).' });
    }
    const bad = auth.checkPassword(newPassword, { handle });
    if (bad) return res.status(400).json({ error: bad });
    if (newPassword === currentPassword) return res.status(400).json({ error: 'The new password must be different from the current one.' });

    const hash = await auth.hashPassword(newPassword);
    try {
      db.prepare('UPDATE users SET password = ?, email = ?, must_change = 0 WHERE id = ?').run(hash, handle, u.id);
    } catch (e) {
      if (e.code && String(e.code).startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: handle + ' is already in use.' });
      throw e;
    }
    qSessDelUser.run(u.id);          // every other device is signed out
    newSession(req, res, u.id);      // and this one gets a fresh token
    pwLimit.clear(key);
    logAuth('password_changed', handle, req, handle !== u.email ? 'handle changed from ' + u.email : '');
    res.json({ user: userView({ ...u, email: handle }), mustChange: false, users: publicUsers() });
  } catch (e) {
    console.error('change-password failed:', e.message);
    res.status(500).json({ error: 'Could not change the password.' });
  }
});

app.get('/api/auth/log', requireAuth, requireAdmin, (req, res) => {
  res.json({ rows: qLogRecent.all(Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000)) });
});

/* ---------------- user management (Admin only) ---------------- */
app.get('/api/users', requireAuth, (req, res) => res.json({ users: publicUsers() }));

app.post('/api/users', requireAuth, requireAdmin, smallJson, async (req, res) => {
  const b = req.body || {};
  const name = cleanName(b.name);
  const email = normHandle(b.handle);
  const role = String(b.role || '');
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  if (!validHandle(email)) return res.status(400).json({ error: 'Login handle may contain only letters, numbers, dots, hyphens and underscores (e.g. jane).' });
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Choose a valid role.' });
  const bad = auth.checkPassword(b.password, { handle: email });
  if (bad) return res.status(400).json({ error: bad });
  if (qUserByEmail.get(email)) return res.status(409).json({ error: email + ' is already in use. Choose a different handle.' });
  try {
    const hash = await auth.hashPassword(b.password);
    qInsUser.run(name, email, role, cleanIni(b.ini) || deriveIni(name), hash, 1); // must change the temporary password at first sign-in
    logAuth('user_created', email, req, 'by ' + req.user.email + ', role ' + role);
    res.json({ users: publicUsers() });
  } catch (e) {
    if (e.code && String(e.code).startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: email + ' is already in use.' });
    console.error('create user failed:', e.message);
    res.status(500).json({ error: 'Could not create the user.' });
  }
});

app.post('/api/users/reset', requireAuth, requireAdmin, smallJson, async (req, res) => {
  const b = req.body || {};
  const t = qUserById.get(Number(b.id));
  if (!t) return res.status(404).json({ error: 'User not found.' });
  const handle = b.handle !== undefined && String(b.handle).trim() !== '' ? normHandle(b.handle) : t.email;
  if (!validHandle(handle)) return res.status(400).json({ error: 'Login handle may contain only letters, numbers, dots, hyphens and underscores.' });
  const bad = auth.checkPassword(b.password, { handle });
  if (bad) return res.status(400).json({ error: bad });
  try {
    const self = t.id === req.user.id;
    const hash = await auth.hashPassword(b.password);
    db.prepare('UPDATE users SET password = ?, email = ?, must_change = ? WHERE id = ?').run(hash, handle, self ? 0 : 1, t.id);
    if (self) qSessDelUserExcept.run(t.id, req.user.sid);
    else qSessDelUser.run(t.id); // the reset user is signed out everywhere
    handleLimit.clear(t.email);
    handleLimit.clear(handle);
    logAuth('credentials_reset', handle, req, 'by ' + req.user.email + (handle !== t.email ? ', handle was ' + t.email : ''));
    res.json({ users: publicUsers(), user: userView(qUserById.get(t.id)) });
  } catch (e) {
    if (e.code && String(e.code).startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: handle + ' is already in use by another user.' });
    console.error('reset failed:', e.message);
    res.status(500).json({ error: 'Could not reset the credentials.' });
  }
});

app.delete('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
  const t = qUserById.get(Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'User not found.' });
  if (t.id === req.user.id) return res.status(400).json({ error: 'You cannot remove your own account.' });
  if (t.role === 'Admin' && qCountAdmins.get().n <= 1) return res.status(400).json({ error: 'The last System Admin cannot be removed.' });
  db.transaction(() => {
    qSessDelUser.run(t.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(t.id);
  })();
  logAuth('user_removed', t.email, req, 'by ' + req.user.email);
  res.json({ users: publicUsers() });
});

/* ---------------- application state ---------------- */
const isState = (o) => o && typeof o === 'object' && !Array.isArray(o);

const readStored = () => {
  const row = qGet.get();
  if (!row) return { state: {}, rev: 0 };
  let o;
  try { o = JSON.parse(row.data); } catch (e) { throw new Error('stored state is not valid JSON'); }
  return { state: isState(o) ? o : {}, rev: row.rev || 0 };
};

app.get('/api/state', requireAuth, (req, res) => {
  let cur;
  try {
    cur = readStored();
  } catch (e) {
    console.error('Read failed:', e.message);
    return res.status(500).type('text/plain').send('Cannot read data');
  }
  const o = rules.visibleState(cur.state, req.user.role); // each role only receives what it may see
  o.roles = rules.normalizeRoles(cur.state.roles);
  o.users = publicUsers();                                  // the server owns the user list; credentials are never included
  o._rev = cur.rev;
  res.json(o);
});

// cheap "has anything changed?" check used by the app to tell staff when another user saved
app.get('/api/state/rev', requireAuth, (req, res) => {
  const row = qGet.get();
  res.json({ rev: row ? row.rev || 0 : 0 });
});

const writeState = (req, res) => {
  const incoming = req.body;
  if (!isState(incoming)) return res.status(400).json({ error: 'Invalid state', code: 'BAD_STATE' });
  try {
    const cur = readStored();
    // Optimistic concurrency: the browser must have seen the latest saved version. Otherwise it would
    // overwrite (or be misread as deleting) another user's work.
    if (!Number.isInteger(incoming._rev) || incoming._rev !== cur.rev) {
      return res.status(409).json({ error: 'Another user saved changes at the same time. The screen has been refreshed with the latest data; please repeat your last action.', code: 'STALE' });
    }
    const verdict = rules.authorize({ user: req.user, stored: cur.state, incoming });
    if (verdict.violations.length) {
      logAuth('change_denied', req.user.email, req, verdict.violations.join(' | '));
      return res.status(403).json({
        error: verdict.violations.slice(0, 3).join(' ') + (verdict.violations.length > 3 ? ' (+' + (verdict.violations.length - 3) + ' more)' : ''),
        code: 'FORBIDDEN_CHANGE',
      });
    }
    saveState(JSON.stringify(verdict.state));
    res.json({ rev: qGet.get().rev });
  } catch (e) {
    console.error('Write failed:', e.message);
    res.status(500).json({ error: 'Write failed', code: 'WRITE_FAILED' });
  }
};
app.put('/api/state', requireAuth, jsonBody, writeState);
app.post('/api/state', requireAuth, jsonBody, writeState);
app.all('/api/state', (req, res) => {
  res.set('Allow', 'GET, PUT, POST').status(405).end();
});

/* ---------------- relational JSON API (Admin only) ---------------- */
// Only these tables/views are reachable. app_state / state_history / sessions / auth_log / sqlite_* are internal.
const TABLES = [
  'users', 'permissions', 'role_permissions', 'members', 'non_members', 'savings',
  'loan_requests', 'loans', 'loan_repayments', 'audit_log', 'reg_inputs', 'settings',
];
const VIEWS = ['v_member_savings', 'v_loans'];
const HIDDEN_COLUMNS = { users: ['password', 'must_change', 'last_login'] }; // never sent to the browser
const READ_ONLY_TABLES = new Set(['users']); // credentials and roles change only through /api/users
const INSERT_ONLY = new Set(['audit_log']);  // table has append-only triggers

// column metadata is read from the database itself, so it never drifts from the schema
const meta = {};
for (const t of [...TABLES, ...VIEWS]) {
  const cols = db.prepare('PRAGMA table_info(' + t + ')').all();
  if (!cols.length) continue; // table missing in this database
  meta[t] = {
    cols: cols.map((c) => c.name),
    pk: cols.filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name),
    notnull: cols.filter((c) => c.notnull && c.dflt_value == null && !c.pk).map((c) => c.name),
  };
}
const q = (name) => '"' + name.replace(/"/g, '""') + '"'; // names only ever come from `meta`
const visibleCols = (t) => meta[t].cols.filter((c) => !(HIDDEN_COLUMNS[t] || []).includes(c));
const selectList = (t) => visibleCols(t).map(q).join(', ');

const readTable = (t, params = {}) => {
  const m = meta[t];
  const where = [];
  const args = [];
  for (const c of visibleCols(t)) {
    if (params[c] !== undefined && typeof params[c] === 'string') {
      where.push(q(c) + ' = ?');
      args.push(params[c]);
    }
  }
  let sql = 'SELECT ' + selectList(t) + ' FROM ' + q(t);
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  const order = visibleCols(t).includes(params.order) ? params.order : (m.pk[0] || null);
  if (order) sql += ' ORDER BY ' + q(order) + (String(params.dir).toLowerCase() === 'desc' ? ' DESC' : ' ASC');
  const limit = Math.min(Math.max(parseInt(params.limit, 10) || 0, 0), 100000);
  if (limit) {
    sql += ' LIMIT ?';
    args.push(limit);
    const offset = Math.max(parseInt(params.offset, 10) || 0, 0);
    if (offset) {
      sql += ' OFFSET ?';
      args.push(offset);
    }
  }
  return db.prepare(sql).all(...args);
};

app.get('/api/data', requireAuth, requireAdmin, (req, res) => {
  try {
    const { table, view } = req.query;
    if (typeof view === 'string') {
      if (!VIEWS.includes(view) || !meta[view]) return res.status(404).json({ error: 'Unknown view: ' + view });
      return res.json({ view, rows: db.prepare('SELECT * FROM ' + q(view)).all() });
    }
    if (typeof table === 'string') {
      if (!TABLES.includes(table) || !meta[table]) return res.status(404).json({ error: 'Unknown table: ' + table });
      const rows = readTable(table, req.query);
      return res.json({ table, count: rows.length, rows });
    }
    const out = {};
    for (const t of TABLES) if (meta[t]) out[t] = readTable(t);
    res.json({ tables: out, views: VIEWS.filter((v) => meta[v]) });
  } catch (e) {
    console.error('GET /api/data failed:', e.message);
    res.status(500).json({ error: 'Cannot read data' });
  }
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Insert or update one record. Unknown columns are rejected, not ignored, so typos surface.
const saveRecord = (t, rec) => {
  const m = meta[t];
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new HttpError(400, 'Each record must be an object');
  const keys = Object.keys(rec);
  const unknown = keys.filter((k) => !m.cols.includes(k));
  if (unknown.length) throw new HttpError(400, 'Unknown column(s) for ' + t + ': ' + unknown.join(', '));
  for (const k of keys) {
    const v = rec[k];
    if (v !== null && typeof v === 'object') throw new HttpError(400, 'Column ' + k + ' must be a string, number, boolean or null');
  }
  const vals = {};
  for (const k of keys) vals[k] = typeof rec[k] === 'boolean' ? (rec[k] ? 1 : 0) : rec[k];

  const hasPk = m.pk.length > 0 && m.pk.every((k) => vals[k] !== undefined && vals[k] !== null);
  const exists = hasPk &&
    db.prepare('SELECT 1 FROM ' + q(t) + ' WHERE ' + m.pk.map((k) => q(k) + ' = ?').join(' AND ')).get(...m.pk.map((k) => vals[k]));

  if (exists) {
    if (INSERT_ONLY.has(t)) throw new HttpError(405, t + ' is append-only');
    const setCols = keys.filter((k) => !m.pk.includes(k));
    if (setCols.length) {
      db.prepare(
        'UPDATE ' + q(t) + ' SET ' + setCols.map((k) => q(k) + ' = @' + k).join(', ') +
        ' WHERE ' + m.pk.map((k) => q(k) + ' = @' + k).join(' AND ')
      ).run(vals);
    }
    return Object.fromEntries(m.pk.map((k) => [k, vals[k]]));
  }

  const missing = m.notnull.filter((k) => vals[k] === undefined || vals[k] === null);
  if (missing.length) throw new HttpError(400, 'Missing required column(s) for ' + t + ': ' + missing.join(', '));
  const info = keys.length
    ? db.prepare('INSERT INTO ' + q(t) + ' (' + keys.map(q).join(', ') + ') VALUES (' + keys.map((k) => '@' + k).join(', ') + ')').run(vals)
    : db.prepare('INSERT INTO ' + q(t) + ' DEFAULT VALUES').run();
  const key = {};
  if (m.pk.length === 1) key[m.pk[0]] = vals[m.pk[0]] !== undefined ? vals[m.pk[0]] : Number(info.lastInsertRowid);
  else for (const k of m.pk) key[k] = vals[k];
  return key;
};

const saveRecords = db.transaction((t, records) => records.map((r) => saveRecord(t, r)));

app.post('/api/save', requireAuth, requireAdmin, jsonBody, (req, res) => {
  try {
    const { table, record, records } = req.body || {};
    if (typeof table !== 'string' || !TABLES.includes(table) || !meta[table]) {
      return res.status(400).json({ error: 'Unknown or missing "table". Allowed: ' + TABLES.filter((t) => meta[t] && !READ_ONLY_TABLES.has(t)).join(', ') });
    }
    if (READ_ONLY_TABLES.has(table)) return res.status(403).json({ error: table + ' is read-only here. Manage users from the Users page.' });
    const list = Array.isArray(records) ? records : record !== undefined ? [record] : null;
    if (!list || !list.length) return res.status(400).json({ error: 'Send "record" (object) or "records" (array)' });
    if (list.length > 5000) return res.status(413).json({ error: 'Too many records in one request (max 5000)' });

    const keys = saveRecords(table, list); // all-or-nothing
    const m = meta[table];
    const rows = keys.map((k) => {
      const w = m.pk.map((c) => q(c) + ' = ?').join(' AND ');
      return db.prepare('SELECT ' + selectList(table) + ' FROM ' + q(table) + ' WHERE ' + w).get(...m.pk.map((c) => k[c]));
    });
    res.json({ ok: true, table, saved: rows.length, rows });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    if (e.code && String(e.code).startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: e.message });
    console.error('POST /api/save failed:', e.message);
    res.status(500).json({ error: 'Write failed' });
  }
});
app.all('/api/data', (req, res) => {
  res.set('Allow', 'GET').status(405).json({ error: 'Method not allowed' });
});
app.all('/api/save', (req, res) => {
  res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed' });
});

/* ---------------- the app and its static files ---------------- */
const sendApp = (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(HTML_FILE, (err) => {
    if (err && !res.headersSent) res.status(500).type('text/plain').send('Cannot read ' + HTML_FILE);
  });
};
app.get(['/', '/index.html'], sendApp);

// Only these files are served; nothing else in the folder (app.db!) is reachable.
const PWA_FILES = {
  '/sw.js': { type: 'application/javascript; charset=utf-8', cache: 'no-cache', extra: { 'Service-Worker-Allowed': '/' } },
  '/manifest.webmanifest': { type: 'application/manifest+json; charset=utf-8', cache: 'no-cache' },
  '/icons/icon-192.png': { type: 'image/png', cache: 'public, max-age=86400' },
  '/icons/icon-512.png': { type: 'image/png', cache: 'public, max-age=86400' },
  '/icons/icon-maskable-512.png': { type: 'image/png', cache: 'public, max-age=86400' },
  '/icons/apple-touch-icon.png': { type: 'image/png', cache: 'public, max-age=86400' },
};
app.get(Object.keys(PWA_FILES), (req, res) => {
  const f = PWA_FILES[req.path];
  res.set({ 'Content-Type': f.type, 'Cache-Control': f.cache, ...(f.extra || {}) });
  res.sendFile(path.join(__dirname, req.path), (err) => {
    if (err && !res.headersSent) res.status(404).type('text/plain').send('Not found');
  });
});
// Locally bundled libraries and fonts (no third-party sites are contacted)
app.use('/vendor', express.static(path.join(__dirname, 'vendor'), {
  index: false, dotfiles: 'ignore', fallthrough: true, maxAge: '7d',
  setHeaders: (res, p) => { if (p.endsWith('.txt')) res.set('Content-Type', 'text/plain; charset=utf-8'); },
}));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.status(404).type('text/plain').send('Not found');
});

// error handler: oversized / malformed bodies
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/')) {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Too large' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  }
  console.error(err);
  res.status(500).type('text/plain').send('Server error');
});

/* ---------------- start-up migration ---------------- */
// 1. Old versions kept plaintext passwords (u.pw) inside the saved state. Move those users into the
//    users table with hashed passwords, then strip users/passwords from the state and its history.
// 2. Give every account that has no hash yet one (the seeded Admin), and require a password change.
async function migrate() {
  if (!qGet.get() && fs.existsSync(LEGACY_JSON)) {
    try {
      const raw = fs.readFileSync(LEGACY_JSON, 'utf8');
      const o = JSON.parse(raw);
      if (o && typeof o === 'object') {
        saveState(raw);
        console.log('Imported existing data from ' + LEGACY_JSON);
      }
    } catch (e) {
      console.warn('Could not import ' + LEGACY_JSON + ': ' + e.message);
    }
  }

  const stripUsers = (txt) => {
    if (typeof txt !== 'string' || !txt.includes('"users"')) return { txt, users: null };
    try {
      const o = JSON.parse(txt);
      if (o && typeof o === 'object' && 'users' in o) {
        const users = Array.isArray(o.users) ? o.users : [];
        delete o.users;
        return { txt: JSON.stringify(o), users };
      }
    } catch (e) { /* leave unparseable rows alone */ }
    return { txt, users: null };
  };

  const legacy = [];
  const row = qGet.get();
  if (row) {
    const r = stripUsers(row.data);
    if (r.users) {
      legacy.push(...r.users);
      db.prepare('UPDATE app_state SET json = ? WHERE id = 1').run(r.txt);
    }
  }
  for (const h of db.prepare('SELECT id, data FROM state_history').all()) {
    const r = stripUsers(h.data);
    if (r.users) {
      legacy.push(...r.users);
      db.prepare('UPDATE state_history SET data = ? WHERE id = ?').run(r.txt, h.id);
    }
  }

  let moved = 0;
  for (const u of legacy) {
    if (!u || typeof u !== 'object') continue;
    const email = normHandle(u.email);
    if (!validHandle(email)) continue;
    const name = cleanName(u.name) || email;
    const role = ROLES.includes(u.role) ? u.role : 'Credit Officer';
    const existing = qUserByEmail.get(email);
    const pw = typeof u.pw === 'string' && u.pw ? u.pw : null;
    if (!existing) {
      qInsUser.run(name, email, role, cleanIni(u.ini) || deriveIni(name), pw ? await auth.hashPassword(pw) : null, pw ? 1 : 0);
      moved++;
    } else if (!existing.password && pw) {
      db.prepare('UPDATE users SET password = ?, must_change = 1 WHERE id = ?').run(await auth.hashPassword(pw), existing.id);
    }
  }
  if (moved) console.log('Moved ' + moved + ' user(s) from the saved state into the users table (passwords hashed).');

  // plaintext (or otherwise non-hash) values in users.password get hashed
  for (const u of db.prepare("SELECT id, password FROM users WHERE password IS NOT NULL AND password NOT LIKE 'scrypt$%'").all()) {
    db.prepare('UPDATE users SET password = ?, must_change = 1 WHERE id = ?').run(await auth.hashPassword(u.password), u.id);
  }

  // accounts without any password (the seeded Admin has NULL = legacy default "Admin")
  const bare = db.prepare('SELECT id, email, role FROM users WHERE password IS NULL').all();
  for (const u of bare) {
    if (u.role !== 'Admin') continue; // other roles without a password cannot sign in until the Admin resets them
    const initial = process.env.ADMIN_PASSWORD || 'Admin';
    db.prepare('UPDATE users SET password = ?, must_change = 1 WHERE id = ?').run(await auth.hashPassword(initial), u.id);
    if (process.env.ADMIN_PASSWORD) console.log('Admin account ' + u.email + ' initialised from ADMIN_PASSWORD (must be changed at first sign-in).');
    else console.warn('WARNING: Admin account ' + u.email + ' uses the default password "Admin" until it is changed at first sign-in. Set ADMIN_PASSWORD before the first start to avoid this.');
  }
  if (!qUsers.all().length) {
    const initial = process.env.ADMIN_PASSWORD || 'Admin';
    qInsUser.run('System Admin', 'admin' + DOMAIN, 'Admin', 'SA', await auth.hashPassword(initial), 1);
    console.warn('Created the System Admin account admin' + DOMAIN + (process.env.ADMIN_PASSWORD ? '' : ' with the default password "Admin"') + '. It must be changed at first sign-in.');
  }
  qSessPurge.run(Date.now() - ABS_MS, Date.now() - IDLE_MS);
}

/* ---------------- start / shutdown ---------------- */
if (!fs.existsSync(HTML_FILE)) console.warn('Warning: ' + HTML_FILE + ' not found. Put index.html next to server.js.');

let server;
migrate().then(() => {
  server = app.listen(PORT, HOST, () => {
    console.log('Elite SACCO Mbarara at http://localhost:' + PORT + '  (database: ' + DB_FILE + ')');
  });
  server.on('error', (e) => {
    console.error('Server error: ' + e.message);
    process.exit(1);
  });
  setInterval(() => {
    try {
      ipLimit.sweep(); pairLimit.sweep(); handleLimit.sweep(); pwLimit.sweep();
      qSessPurge.run(Date.now() - ABS_MS, Date.now() - IDLE_MS);
      qLogPrune.run();
    } catch (e) { /* ignore */ }
  }, 10 * 60 * 1000).unref();
}).catch((e) => {
  console.error('Start-up failed: ' + (e && e.stack || e));
  process.exit(1);
});

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  const done = () => {
    try { db.close(); } catch (e) {}
    process.exit(0);
  };
  if (server) server.close(done); else done();
  setTimeout(() => process.exit(0), 5000).unref();
};
['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, shutdown));
