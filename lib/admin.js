/**
 * Famba — admin login.
 *
 * Username + password come from the environment (ADMIN_USER / ADMIN_PASS), never
 * from source code, because this repository is public. A successful login returns
 * a random session token that lives in memory for 12 hours; restarting the server
 * logs every admin out, which is the safe default.
 *
 * The old ADMIN_KEY header still works so existing setups do not break.
 */
'use strict';

const crypto = require('crypto');

const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

const sessions = new Map(); // token -> expiresAt
const fails = new Map(); // ip -> [timestamps]

function eq(a, b) {
  // Hash first so lengths always match, then compare in constant time.
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function enabled() {
  return !!((process.env.ADMIN_USER && process.env.ADMIN_PASS) || process.env.ADMIN_KEY);
}

function locked(ip) {
  const t = Date.now();
  const recent = (fails.get(ip) || []).filter((x) => t - x < LOCK_MS);
  fails.set(ip, recent);
  return recent.length >= MAX_FAILS;
}

function login(ip, username, password) {
  if (!process.env.ADMIN_USER || !process.env.ADMIN_PASS) {
    const e = new Error('Admin login is not set up. Set ADMIN_USER and ADMIN_PASS on the server.');
    e.status = 403;
    throw e;
  }
  if (locked(ip)) {
    const e = new Error('Too many wrong attempts. Try again in 15 minutes.');
    e.status = 429;
    throw e;
  }
  // Evaluate both so a wrong username takes as long as a wrong password.
  const okUser = eq(username || '', process.env.ADMIN_USER);
  const okPass = eq(password || '', process.env.ADMIN_PASS);
  if (!(okUser && okPass)) {
    fails.set(ip, (fails.get(ip) || []).concat(Date.now()));
    const e = new Error('Wrong username or password');
    e.status = 401;
    throw e;
  }
  fails.delete(ip);
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  return token;
}

function valid(token) {
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (Date.now() > exp) { sessions.delete(token); return false; }
  return true;
}

function logout(token) { sessions.delete(token); }

/** Express middleware: session token, or the legacy ADMIN_KEY header. */
function middleware(req, res, next) {
  if (!enabled()) return res.status(403).json({ error: 'Admin is disabled: set ADMIN_USER and ADMIN_PASS on the server' });
  if (valid(req.get('x-admin-token'))) return next();
  const key = process.env.ADMIN_KEY;
  if (key && req.get('x-admin-key') && eq(req.get('x-admin-key'), key)) return next();
  return res.status(401).json({ error: 'Please log in as admin' });
}

module.exports = { login, logout, valid, middleware, enabled };
