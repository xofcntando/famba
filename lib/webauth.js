/**
 * Famba - WhatsApp-verified web access.
 *
 * A driver's WhatsApp number IS their account. This module lets the website
 * prove that someone controls a number by sending a six digit code to it over
 * WhatsApp, so the same account works in the chat and on the web:
 *
 *   - registered number  -> verified code logs them straight in
 *   - unregistered number -> verified code returns a one-use "proof" that the
 *     register endpoint requires, so nobody can register a number they do not hold
 *
 * Codes live in memory only (10 minutes, 5 attempts, stored hashed). A restart
 * simply asks the driver for a new code, which is the safe default.
 */
'use strict';

const crypto = require('crypto');

const CODE_TTL_MS = 10 * 60 * 1000;
const PROOF_TTL_MS = 30 * 60 * 1000;
const MAX_TRIES = 5;
const PER_PHONE = { n: 3, windowMs: 10 * 60 * 1000 };
const PER_IP = { n: 12, windowMs: 60 * 60 * 1000 };

const codes = new Map();   // phone -> { hash, exp, tries }
const proofs = new Map();  // proof -> { phone, exp }
const sent = new Map();    // 'p:'+phone | 'i:'+ip -> [timestamps]

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

function limited(key, rule) {
  const t = Date.now();
  const list = (sent.get(key) || []).filter((x) => t - x < rule.windowMs);
  sent.set(key, list);
  return list.length >= rule.n;
}
function mark(key) { const l = sent.get(key) || []; l.push(Date.now()); sent.set(key, l); }

function sweep() {
  const t = Date.now();
  for (const [k, v] of codes) if (v.exp < t) codes.delete(k);
  for (const [k, v] of proofs) if (v.exp < t) proofs.delete(k);
  for (const [k, v] of sent) { const keep = v.filter((x) => t - x < 3600000); if (keep.length) sent.set(k, keep); else sent.delete(k); }
}
setInterval(sweep, 5 * 60 * 1000).unref();

/** Create a code for a normalised phone. Throws a rate-limit error when abused. */
function issue(phone, ip) {
  if (!phone) throw Object.assign(new Error('Enter a valid Zimbabwe WhatsApp number'), { status: 422 });
  if (limited('p:' + phone, PER_PHONE) || (ip && limited('i:' + ip, PER_IP))) {
    throw Object.assign(new Error('Too many code requests. Wait a few minutes and try again.'), { status: 429 });
  }
  mark('p:' + phone);
  if (ip) mark('i:' + ip);
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  codes.set(phone, { hash: sha(phone + ':' + code), exp: Date.now() + CODE_TTL_MS, tries: 0 });
  return code;
}

/** True when the code matches. A good code is single use; five bad guesses kill it. */
function check(phone, code) {
  const c = codes.get(phone);
  if (!c || c.exp < Date.now()) { codes.delete(phone); return false; }
  c.tries += 1;
  if (c.tries > MAX_TRIES) { codes.delete(phone); return false; }
  const a = Buffer.from(c.hash, 'hex');
  const b = Buffer.from(sha(phone + ':' + String(code || '').replace(/\D/g, '')), 'hex');
  if (!crypto.timingSafeEqual(a, b)) return false;
  codes.delete(phone);
  return true;
}

function makeProof(phone) {
  const proof = crypto.randomBytes(18).toString('hex');
  proofs.set(proof, { phone, exp: Date.now() + PROOF_TTL_MS });
  return proof;
}

/** Spend a proof. It only works once and only for the number it was issued to. */
function consumeProof(phone, proof) {
  const p = proofs.get(String(proof || ''));
  if (!p || p.exp < Date.now() || p.phone !== phone) return false;
  proofs.delete(String(proof));
  return true;
}

module.exports = { issue, check, makeProof, consumeProof, CODE_TTL_MS };
