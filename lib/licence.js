/**
 * Famba — driver licence.
 *
 * Once a driver passes KYC, Famba issues them a *Famba driver licence*: a
 * numbered, dated, revocable permit to drive on the platform. Anyone can check
 * it on a public page (/l/<number>), so a passenger can confirm that the person
 * at the door really is the verified driver, and drivers can show it on their
 * phone or print it.
 *
 * This is Famba's own platform licence. It is NOT a government driving licence
 * and it never replaces one: KYC still requires a photo of the real licence.
 *
 * Status:  valid | expired | suspended | revoked | none
 *   suspended  the driver's KYC is rejected or they are not verified
 *   revoked    an admin withdrew the licence (reason is kept)
 *   expired    past validUntil. Only blocks going online when
 *              LICENCE_ENFORCE_EXPIRY=true; renew with renew().
 *
 * The number is random ("FAM-K7Q3-M9XD") rather than sequential, so licences
 * cannot be enumerated by counting up. The public page shows the minimum
 * needed to recognise the driver: first name and initial, car, plate, status.
 * Never a phone number, ID number or photo.
 */
'use strict';

const crypto = require('crypto');
const db = require('./store');
const events = require('./events');

const DAY_MS = 24 * 60 * 60 * 1000;
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O/1/I/L
const NUMBER_RX = /^FAM-[A-Z2-9]{4}-[A-Z2-9]{4}$/;

function now() { return Date.now(); }
function validDays() { return Math.max(30, Number(process.env.LICENCE_VALID_DAYS) || 365); }
function enforceExpiry() { return /^(1|true|yes)$/i.test(String(process.env.LICENCE_ENFORCE_EXPIRY || '')); }

function publicBase() {
  return String(process.env.PUBLIC_URL || 'http://localhost:' + (process.env.PORT || 3000)).replace(/\/+$/, '');
}

function randomPart() {
  let out = '';
  const bytes = crypto.randomBytes(4);
  for (let i = 0; i < 4; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** "fam k7q3 m9xd" -> "FAM-K7Q3-M9XD". Returns '' when it cannot be a licence number. */
function normalise(input) {
  let s = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith('FAM')) s = s.slice(3);
  if (s.length !== 8) return '';
  const n = 'FAM-' + s.slice(0, 4) + '-' + s.slice(4);
  return NUMBER_RX.test(n) ? n : '';
}

function allDrivers() { return db.data.drivers || []; }

function uniqueNumber() {
  for (let i = 0; i < 50; i += 1) {
    const n = 'FAM-' + randomPart() + '-' + randomPart();
    if (!allDrivers().some((d) => d.licence && d.licence.number === n)) return n;
  }
  throw new Error('Could not allocate a licence number');
}

function url(number) { return `${publicBase()}/l/${number}`; }

/** Current status of a driver's licence. */
function status(d) {
  const l = d && d.licence;
  if (!l || !l.number) return 'none';
  if (l.revokedAt) return 'revoked';
  if (!d.verified || d.kycRejected || d.kycStatus === 'rejected') return 'suspended';
  if (l.validUntil && l.validUntil <= now()) return 'expired';
  return 'valid';
}

/** May this driver work, as far as the licence is concerned? Called by kyc.ok(). */
function allows(d) {
  const l = d && d.licence;
  if (!l || !l.number) return true; // no licence yet: KYC alone decides
  if (l.revokedAt) return false;
  if (enforceExpiry() && l.validUntil && l.validUntil <= now()) return false;
  return true;
}

/** Issue a licence. Idempotent: a driver who already holds a live one keeps it. */
function issue(d, by) {
  if (!d) throw new Error('Driver not found');
  if (!d.verified) throw new Error('Only verified drivers can hold a licence');
  if (d.licence && d.licence.number && !d.licence.revokedAt) return d.licence;
  const t = now();
  d.licence = {
    number: (d.licence && d.licence.number) || uniqueNumber(), // a revoked driver keeps their number if reinstated
    issuedAt: t,
    validUntil: t + validDays() * DAY_MS,
    issuedBy: by || 'system',
    revokedAt: null,
    revokedReason: '',
    renewals: 0,
  };
  db.save();
  events.emit('licence:issued', { id: d.id, number: d.licence.number });
  return d.licence;
}

/** Issue lazily for drivers who were verified before licences existed. */
function ensure(d) {
  if (!d || !d.verified) return null;
  const kyc = require('./kyc'); // lazy: kyc.js requires this module
  if (d.licence && d.licence.number) return d.licence;
  if (!kyc.ok(d)) return null;
  return issue(d, 'system');
}

function renew(d, by) {
  if (!d || !d.licence || !d.licence.number) throw new Error('This driver has no licence');
  if (d.licence.revokedAt) throw new Error('Reinstate the licence before renewing it');
  const base = Math.max(now(), d.licence.validUntil || 0);
  d.licence.validUntil = base + validDays() * DAY_MS;
  d.licence.renewals = (d.licence.renewals || 0) + 1;
  d.licence.renewedBy = by || 'admin';
  db.save();
  events.emit('licence:renewed', { id: d.id, number: d.licence.number });
  return d.licence;
}

function revoke(d, reason, by) {
  if (!d || !d.licence || !d.licence.number) throw new Error('This driver has no licence');
  d.licence.revokedAt = now();
  d.licence.revokedReason = String(reason || 'Withdrawn by Famba').slice(0, 300);
  d.licence.revokedBy = by || 'admin';
  d.online = false;
  db.save();
  events.emit('licence:revoked', { id: d.id, number: d.licence.number });
  return d.licence;
}

function reinstate(d, by) {
  if (!d || !d.licence || !d.licence.number) throw new Error('This driver has no licence');
  d.licence.revokedAt = null;
  d.licence.revokedReason = '';
  d.licence.reinstatedBy = by || 'admin';
  db.save();
  events.emit('licence:reinstated', { id: d.id, number: d.licence.number });
  return d.licence;
}

function byNumber(input) {
  const n = normalise(input);
  if (!n) return null;
  return allDrivers().find((d) => d.licence && d.licence.number === n) || null;
}

function shortName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Famba driver';
  return parts.length > 1 ? parts[0] + ' ' + parts[parts.length - 1][0].toUpperCase() + '.' : parts[0];
}

/** What the public verification page may show. Nothing private. */
function publicView(d) {
  const l = d && d.licence;
  if (!l || !l.number) return null;
  return {
    number: l.number,
    status: status(d),
    name: shortName(d.name),
    vehicle: d.vehicle || '',
    plate: d.plate || '',
    city: d.city || '',
    rating: d.ratingCount ? Math.round(d.rating * 10) / 10 : null,
    trips: d.trips || 0,
    issuedAt: l.issuedAt,
    validUntil: l.validUntil,
    url: url(l.number),
  };
}

/** The driver's own view (adds renewal and revocation detail). */
function ownerView(d) {
  const v = publicView(d);
  if (!v) return null;
  const l = d.licence;
  v.revokedReason = l.revokedAt ? l.revokedReason : '';
  v.renewals = l.renewals || 0;
  v.daysLeft = l.validUntil ? Math.max(0, Math.ceil((l.validUntil - now()) / DAY_MS)) : 0;
  return v;
}

function fmtDate(ts) {
  try { return new Date(ts).toLocaleDateString('en-GB', { timeZone: 'Africa/Harare', day: '2-digit', month: 'short', year: 'numeric' }); }
  catch (e) { return new Date(ts).toISOString().slice(0, 10); }
}

/** WhatsApp text for the driver. */
function message(d) {
  const v = ownerView(d);
  if (!v) return 'You do not have a Famba licence yet. Finish verification first - send *kyc*.';
  const label = { valid: '✅ Valid', expired: '⚠️ Expired', suspended: '⏸️ Suspended', revoked: '⛔ Revoked' }[v.status] || v.status;
  return `🪪 *Famba driver licence*\n\n` +
    `*${v.number}*\n` +
    `${v.name} · ${v.vehicle} · ${v.plate}\n` +
    `Status: ${label}\n` +
    `Issued ${fmtDate(v.issuedAt)} · valid until ${fmtDate(v.validUntil)}\n\n` +
    (v.status === 'revoked' && v.revokedReason ? `Reason: ${v.revokedReason}\n\n` : '') +
    `Passengers can check it here:\n${v.url}`;
}

/** Admin list. */
function list() {
  return allDrivers().filter((d) => d.licence && d.licence.number).map((d) => ({
    id: d.id, name: d.name, phone: d.phone, plate: d.plate,
    number: d.licence.number, status: status(d),
    issuedAt: d.licence.issuedAt, validUntil: d.licence.validUntil,
    revokedReason: d.licence.revokedAt ? d.licence.revokedReason : '',
  }));
}

module.exports = {
  normalise, status, allows, issue, ensure, renew, revoke, reinstate,
  byNumber, publicView, ownerView, message, list, url,
};
