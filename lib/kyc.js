/**
 * Famba — driver KYC (know your customer).
 *
 * A passenger gets into a stranger's car, so a driver must prove who they are
 * before they can take a ride. Each driver supplies:
 *
 *   - an ID number (Zimbabwe national ID such as 63-123456-K-42, or a passport)
 *   - a photo of that ID
 *   - a photo of their driving licence
 *   - a selfie (so staff can match the face to the ID)
 *   - a photo of the car showing the number plate
 *
 * Photos arrive over WhatsApp or the web page. They are validated, written to a
 * private folder (never `public/`) and shown only to a logged-in admin, who
 * approves or rejects the application. Until approved a driver cannot go online
 * or receive ride offers.
 *
 * Drivers who were already verified before KYC existed are "grandfathered": they
 * keep working, and can add their documents with the `kyc` command. Set
 * KYC_ENFORCE_LEGACY=true to require documents from them too.
 *
 * Status flow:  incomplete -> pending -> approved | rejected -> (resubmit) pending
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./store');
const events = require('./events');
const wa = require('./whatsapp');
const licence = require('./licence');

const DOCS = [
  { kind: 'idphoto', step: 'kyc_idphoto', label: 'ID photo',
    ask: '📸 Send a clear *photo of your national ID* (or passport photo page). All four corners visible, no glare.' },
  { kind: 'licence', step: 'kyc_licence', label: 'Driving licence',
    ask: '🪪 Now a clear *photo of your driving licence* (front side).' },
  { kind: 'selfie', step: 'kyc_selfie', label: 'Selfie',
    ask: '🤳 Send a *selfie* of your face in good light, no sunglasses or hat. We match it to your ID.' },
  { kind: 'car', step: 'kyc_car', label: 'Car photo',
    ask: '🚗 Last one: a *photo of your car* with the *number plate* clearly readable.' },
];
const KINDS = DOCS.map((d) => d.kind);
const MIN_BYTES = 1000;
const MAX_BYTES = 8 * 1024 * 1024;

function now() { return Date.now(); }

function required() { return db.data.settings.kycRequired !== false; }
function enforceLegacy() { return /^(1|true|yes)$/i.test(String(process.env.KYC_ENFORCE_LEGACY || '')); }

function baseDir() {
  return process.env.KYC_DIR || path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'kyc');
}

/* ----------------------------------------------------------------- status */

/** Drivers verified before KYC existed carry on working. */
function isLegacy(d) { return !!d && (d.kycLegacy === true || (!d.kycStatus && !!d.verified)); }

function status(d) {
  if (!d) return 'none';
  return d.kycStatus || (d.verified ? 'legacy' : 'incomplete');
}

/** May this driver take rides? */
function ok(d) {
  if (!licence.allows(d)) return false; // a revoked (or, if enforced, expired) licence always blocks
  if (!required()) return true;
  const st = status(d);
  if (st === 'approved') return true;
  if (isLegacy(d)) return !enforceLegacy() && !d.kycRejected && st !== 'rejected';
  return false;
}

function blockMessage(d) {
  const st = status(d);
  if (st === 'pending') return 'Your documents are being reviewed. We will message you as soon as you are approved - usually within a few hours.';
  if (st === 'rejected') {
    return 'Your documents were not accepted' + (d.kyc && d.kyc.rejectReason ? ': ' + d.kyc.rejectReason : '') + '. Send *kyc* to upload them again.';
  }
  return 'You need to finish identity verification before you can go online. Send *kyc* to continue.';
}

function adminPhones() {
  return String(process.env.ADMIN_PHONES || '').split(',').map((x) => x.trim()).filter(Boolean);
}

/** Fire-and-forget WhatsApp message; wa.send never throws. */
function tell(phone, text) {
  if (phone) wa.send(phone, text, {});
}

function init(d) {
  if (!d.kyc) d.kyc = { idNumber: '', docs: {}, submittedAt: null, reviewedAt: null, rejectReason: '' };
  if (!d.kyc.docs) d.kyc.docs = {};
  return d.kyc;
}

/** Which step of the KYC conversation is next for this driver. */
function nextStep(d) {
  const k = init(d);
  if (!k.idNumber) return 'kyc_idnumber';
  for (const doc of DOCS) if (!k.docs[doc.kind]) return doc.step;
  return 'kyc_review';
}

/** Put a driver on the KYC track (new signup, legacy driver, or resubmission). */
function begin(d) {
  if (d.verified && !d.kycStatus) d.kycLegacy = true;
  init(d);
  d.kycStatus = 'incomplete';
  d.step = nextStep(d);
  db.save();
  return d.step;
}

/* ------------------------------------------------------------- validation */

/** Zimbabwe national ID (63-123456-K-42) or a passport number. */
function parseIdNumber(text) {
  const t = String(text || '').toUpperCase().replace(/[\s\-/.]/g, '');
  if (/^\d{2}\d{6,7}[A-Z]\d{2}$/.test(t)) {
    const m = t.match(/^(\d{2})(\d{6,7})([A-Z])(\d{2})$/);
    return { ok: true, value: `${m[1]}-${m[2]}-${m[3]}-${m[4]}`, type: 'national_id' };
  }
  if (/^[A-Z]{1,2}\d{5,8}$/.test(t)) return { ok: true, value: t, type: 'passport' };
  return { ok: false };
}

function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

function safeId(id) { return /^[a-z0-9_]+$/i.test(String(id || '')); }

/* ---------------------------------------------------------------- storage */

function saveImage(d, kind, buf) {
  if (!KINDS.includes(kind)) throw new Error('Unknown document type');
  if (!safeId(d.id)) throw new Error('Bad driver id');
  if (!Buffer.isBuffer(buf) || buf.length < MIN_BYTES) throw new Error('That image is too small or empty. Please send a clear photo.');
  if (buf.length > MAX_BYTES) throw new Error('That image is too large (max 8 MB). Please send a smaller photo.');
  const type = sniff(buf);
  if (!type) throw new Error('I can only accept JPEG, PNG or WebP photos. Please send it as a photo, not a file.');

  const k = init(d);
  const dir = path.join(baseDir(), d.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = `${kind}-${crypto.randomBytes(6).toString('hex')}.${type.ext}`;
  fs.writeFileSync(path.join(dir, file), buf, { mode: 0o600 });
  const old = k.docs[kind];
  if (old && old.file && old.file !== file) {
    try { fs.unlinkSync(path.join(dir, path.basename(old.file))); } catch (e) { /* already gone */ }
  }
  k.docs[kind] = { file, mime: type.mime, bytes: buf.length, at: now() };
  db.save();
  return k.docs[kind];
}

function readImage(d, kind) {
  const doc = d && d.kyc && d.kyc.docs && d.kyc.docs[kind];
  if (!doc || !safeId(d.id)) return null;
  const p = path.join(baseDir(), d.id, path.basename(doc.file));
  try { return { buf: fs.readFileSync(p), mime: doc.mime }; } catch (e) { return null; }
}

/* ---------------------------------------------------------------- workflow */

function complete(d) {
  const k = init(d);
  return !!k.idNumber && KINDS.every((x) => k.docs[x]);
}

function setIdNumber(d, text) {
  const r = parseIdNumber(text);
  if (!r.ok) throw new Error('That does not look like an ID number. Use the format *63-123456-K-42*, or your passport number, e.g. *FN123456*.');
  const taken = db.data.drivers.find((x) => x.id !== d.id && x.kyc && x.kyc.idNumber === r.value && status(x) !== 'rejected');
  if (taken) throw new Error('That ID number is already registered to another driver. If this is a mistake, contact Famba support.');
  init(d).idNumber = r.value;
  db.save();
  return r;
}

/** Everything is in: hand the application to the admins. */
function submit(d) {
  if (!complete(d)) throw new Error('Some documents are still missing');
  const k = init(d);
  d.kycStatus = 'pending';
  d.step = 'kyc_review';
  k.submittedAt = now();
  k.rejectReason = '';
  db.save();
  events.emit('kyc:submitted', publicSummary(d));
  for (const p of adminPhones()) tell(p, `🪪 *KYC to review*: ${d.name || d.phone} (${d.vehicle || ''} ${d.plate || ''}). Open the Dispatch page > Driver verification to approve or reject.`);
  return d;
}

function approve(d, by) {
  if (!d) throw new Error('Driver not found');
  if (!complete(d)) throw new Error('This driver has not uploaded every document yet');
  const k = init(d);
  d.kycStatus = 'approved';
  d.kycRejected = false;
  k.reviewedAt = now();
  k.reviewedBy = by || 'admin';
  k.rejectReason = '';
  const firstTime = !d.verified;
  d.verified = true;
  d.step = 'done';
  if (firstTime) {
    d.joinedAt = now();
    d.paidUntil = Math.max(d.paidUntil || 0, now() + db.data.settings.trialDays * 86400000);
  }
  db.save();
  const lic = licence.issue(d, by || 'admin');
  events.emit('kyc:approved', publicSummary(d));
  tell(d.phone, `🎉 *You're verified, ${String(d.name || '').split(' ')[0]}!*\n\nYour documents were approved. Send *online* to start taking rides.` +
    `\n\n🪪 Your Famba driver licence: *${lic.number}*\nSend *licence* any time to see it. Passengers can check it at ${licence.url(lic.number)}` +
    (firstTime ? `\n\nYour first ${db.data.settings.trialDays} days are free.` : ''));
  if (firstTime) events.emit('driver:joined', { id: d.id, name: d.name });
  return d;
}

/**
 * Reject and ask for a resubmission. `redo` lists the documents to replace
 * (default: all of them); the rest are kept.
 */
function reject(d, reason, redo, by) {
  if (!d) throw new Error('Driver not found');
  const k = init(d);
  const list = Array.isArray(redo) && redo.length ? redo.filter((x) => KINDS.includes(x)) : KINDS;
  d.kycStatus = 'rejected';
  d.kycRejected = true;
  d.online = false;
  k.reviewedAt = now();
  k.reviewedBy = by || 'admin';
  k.rejectReason = String(reason || 'Please upload clearer documents').slice(0, 300);
  for (const kind of list) {
    const doc = k.docs[kind];
    if (doc) { try { fs.unlinkSync(path.join(baseDir(), d.id, path.basename(doc.file))); } catch (e) { /* ignore */ } }
    delete k.docs[kind];
  }
  if (list.length === KINDS.length) k.idNumber = '';
  d.step = nextStep(d);
  db.save();
  events.emit('kyc:rejected', publicSummary(d));
  tell(d.phone, `⚠️ *We could not verify your documents.*\n\nReason: ${k.rejectReason}\n\nSend *kyc* to upload them again.`);
  return d;
}

/** Remove a driver's stored files (used when an admin deletes a driver). */
function purge(d) {
  if (!d || !safeId(d.id)) return;
  try { fs.rmSync(path.join(baseDir(), d.id), { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------------- views */

function publicSummary(d) {
  const k = init(d);
  return {
    id: d.id, name: d.name, status: status(d), legacy: isLegacy(d),
    docs: KINDS.filter((x) => k.docs[x]),
    missing: KINDS.filter((x) => !k.docs[x]),
    hasIdNumber: !!k.idNumber,
    submittedAt: k.submittedAt, reviewedAt: k.reviewedAt, rejectReason: k.rejectReason || '',
  };
}

/** For the admin review queue: includes the ID number, never the images inline. */
function adminView(d) {
  const k = init(d);
  return Object.assign(publicSummary(d), {
    phone: d.phone, city: d.city, vehicle: d.vehicle, plate: d.plate,
    idNumber: k.idNumber, reviewedBy: k.reviewedBy || '',
  });
}

function queue(filter) {
  const f = filter || 'pending';
  return db.data.drivers
    .filter((d) => d.kyc && (f === 'all' || status(d) === f))
    .sort((a, b) => ((a.kyc.submittedAt || 0) - (b.kyc.submittedAt || 0)))
    .map(adminView);
}

/** What to say to a driver at their current KYC step. */
function prompt(d) {
  const step = d.step || nextStep(d);
  if (step === 'kyc_idnumber') {
    return '🔐 *Identity check.* Passengers trust Famba because every driver is verified.\n\n' +
      'What is your *national ID number*?\n_e.g. 63-123456-K-42_ (or your passport number)';
  }
  const doc = DOCS.find((x) => x.step === step);
  if (doc) return doc.ask;
  return '⏳ Your documents are *under review*. We will message you here as soon as you are approved.';
}

module.exports = {
  prompt,
  DOCS, KINDS, required, ok, status, isLegacy, blockMessage, init, begin, nextStep,
  parseIdNumber, sniff, saveImage, readImage, setIdNumber, complete, submit,
  approve, reject, purge, publicSummary, adminView, queue,
};
