/**
 * Famba — drivers.
 *
 * The whole point of the product: a driver never installs anything. They send
 * "driver" on WhatsApp, answer four questions, and they are live. Their phone
 * number *is* their account.
 *
 * Location is the interesting part. A driver has three ways to be located, in
 * order of preference:
 *
 *   1. A live WhatsApp location pin (lat/lng) — exact, arrives as a message.
 *   2. A typed place ("ndiri kuAvondale") — resolved by the gazetteer.
 *   3. A shared live-location session — WhatsApp keeps sending pins.
 *
 * Whatever arrives, `touchLocation()` records it with a timestamp and a source,
 * and dispatch treats anything older than PRESENCE_TTL as stale. A driver who
 * closes WhatsApp therefore drops out of matching on their own, without having
 * to press "offline" — which is exactly how a real shift ends.
 */
'use strict';

const crypto = require('crypto');
const db = require('./store');
const geo = require('./geo');
const events = require('./events');
const kyc = require('./kyc');

const PRESENCE_TTL_MS = 12 * 60 * 1000; // 12 min without a ping = not matchable
const OTP_TTL_MS = 10 * 60 * 1000;

function now() { return Date.now(); }

function all() { return db.data.drivers; }

function byId(id) { return all().find((d) => d.id === id) || null; }

function byPhone(phone) {
  const p = String(phone || '');
  return all().find((d) => d.phone === p) || null;
}

function publicView(d) {
  if (!d) return null;
  return {
    id: d.id,
    name: d.name,
    phone: d.phone,
    city: d.city,
    vehicle: d.vehicle,
    plate: d.plate,
    rating: d.rating,
    trips: d.trips,
    online: isAvailable(d),
    verified: !!d.verified,
    location: d.location,
    locationSource: d.locationSource,
    locationAt: d.locationAt,
    heading: d.heading == null ? null : d.heading,
    speedKmh: d.speedKmh == null ? null : d.speedKmh,
    accuracyM: d.accuracyM == null ? null : d.accuracyM,
    joinedAt: d.joinedAt,
    earningsCents: d.earningsCents || 0,
    feeOwedCents: d.feeOwedCents || 0,
    paidUntil: d.paidUntil || 0,
    subscriptionActive: subscriptionActive(d),
    innbucks: d.innbucks || '',
    kycStatus: kyc.status(d),
    kycVerified: d.kycStatus === 'approved',
  };
}

/**
 * What may leave the server on public endpoints and the SSE stream: no phone
 * number, earnings, fees or InnBucks number. Live position stays, because the
 * passenger needs to see their driver coming.
 */
function safeView(d) {
  const v = publicView(d);
  if (!v) return v;
  delete v.phone;
  delete v.earningsCents;
  delete v.feeOwedCents;
  delete v.paidUntil;
  delete v.subscriptionActive;
  delete v.innbucks;
  delete v.kycStatus;
  return v;
}

function isAvailable(d) {
  if (!d || !d.online) return false;
  if (!d.location) return false;
  if (feeBlocked(d)) return false;
  if (!kyc.ok(d)) return false;
  if (now() - (d.locationAt || 0) > PRESENCE_TTL_MS) return false;
  return true;
}

/* ------------------------------------------------------------------ signup */

/**
 * Step 1 of onboarding. Creates a draft driver tied to the WhatsApp number.
 * The number is already proven by WhatsApp itself, so this is not a security
 * boundary — it is a convenience record.
 */
function startSignup(phone, city) {
  const p = String(phone || '');
  if (!p) throw new Error('No phone number');
  let d = byPhone(p);
  if (d && d.verified) return { driver: d, existing: true };
  if (!d) {
    d = {
      id: 'drv_' + crypto.randomBytes(6).toString('hex'),
      phone: p,
      name: '',
      city: city || 'harare',
      vehicle: '',
      plate: '',
      verified: false,
      online: false,
      location: null,
      locationSource: null,
      locationAt: 0,
      rating: 5.0,
      trips: 0,
      earningsCents: 0,
      feeOwedCents: 0,
      paidUntil: 0,
      innbucks: '',
      createdAt: now(),
      joinedAt: null,
      step: 'name',
    };
    all().push(d);
  }
  d.step = d.step || 'name';
  db.save();
  return { driver: d, existing: false };
}

/** Collect the four onboarding answers, one message at a time. */
function advanceSignup(driver, text) {
  const d = driver;
  const t = String(text || '').trim();
  if (!t) return { done: false, prompt: signupPrompt(d) };

  if (d.step === 'name') {
    d.name = t.slice(0, 60);
    d.step = 'vehicle';
  } else if (d.step === 'vehicle') {
    d.vehicle = t.slice(0, 60);
    d.step = 'plate';
  } else if (d.step === 'plate') {
    d.plate = t.toUpperCase().replace(/[^A-Z0-9 ]/g, '').slice(0, 12);
    d.step = 'city';
  } else if (d.step === 'city') {
    const key = geo.norm(t);
    const match = Object.keys(geo.CITIES).find((k) => k === key || geo.CITIES[k].name.toLowerCase() === key);
    d.city = match || d.city || 'harare';
    d.step = 'location';
  } else if (d.step === 'location') {
    const res = geo.resolve(t, { city: d.city });
    if (res.ok) {
      touchLocation(d, res.place, 'text');
      if (kyc.required()) {
        /* Not verified until an admin has seen the documents. */
        d.verified = false;
        d.online = false;
        kyc.begin(d);
        return { done: false, kyc: true, prompt: kyc.prompt(d) };
      }
      d.step = 'done';
    } else {
      return {
        done: false,
        error: res.candidates.length
          ? 'Which one did you mean: ' + res.candidates.map((c) => c.name).join(', ') + '?'
          : "I couldn't find that place. Try a suburb or a landmark, or send your location pin.",
        prompt: signupPrompt(d),
      };
    }
  }

  if (d.step === 'done') {
    d.verified = true;
    d.joinedAt = now();
    d.paidUntil = Math.max(d.paidUntil || 0, now() + db.data.settings.trialDays * DAY_MS);
    d.online = true;
    db.save();
    events.emit('driver:joined', safeView(d));
    return { done: true, driver: d };
  }

  db.save();
  return { done: false, prompt: signupPrompt(d) };
}

function signupPrompt(d) {
  switch (d.step) {
    case 'name': return "Welcome to Famba! 🚗\n\nWhat is your *full name*?";
    case 'vehicle': return `Thanks ${d.name.split(' ')[0]}. What car do you drive?\n_e.g. Toyota Aqua, silver_`;
    case 'plate': return 'What is your number plate?\n_e.g. AEB 1234_';
    case 'city': return 'Which city do you mostly drive in?\n_Harare, Bulawayo, Mutare, Gweru, Masvingo, Victoria Falls, Chinhoyi, Kwekwe, Marondera or Chitungwiza_';
    case 'location': return 'Last one — where are you right now?\nSend a *location pin* 📍 or type a place, e.g. _Avondale_.';
    default:
      if (/^kyc_/.test(d.step || '')) return kyc.prompt(d);
      return 'Type *driver* to continue.';
  }
}

/* ------------------------------------------------- web registration (real) */

/** Normalise a Zimbabwean mobile number to +263XXXXXXXXX. Returns '' if invalid. */
function normPhone(raw) {
  let p = String(raw || '').replace(/[^\d+]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (p.startsWith('00')) p = p.slice(2);
  if (p.startsWith('0')) p = '263' + p.slice(1);
  if (!/^263(7[1-9]\d{7})$/.test(p)) return '';
  return '+' + p;
}

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), salt, 32).toString('hex');
}

/**
 * Register a real driver from the web. Nobody is verified by default seed data:
 * a driver exists only because a person typed their own details in. Location is
 * mandatory -- the driver must name the city and where they are.
 */
function register(input) {
  const i = input || {};
  const name = String(i.name || '').trim().slice(0, 60);
  const vehicle = String(i.vehicle || '').trim().slice(0, 60);
  const plate = String(i.plate || '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, 12);
  const phone = normPhone(i.phone);
  const innbucks = normPhone(i.innbucks || i.phone);
  const pin = String(i.pin || '');
  const key = geo.norm(i.city || '');
  const city = Object.keys(geo.CITIES).find((k) => k === key || geo.CITIES[k].name.toLowerCase() === key);

  if (name.split(/\s+/).length < 2) throw new Error('Enter your full name (first and last)');
  if (!phone) throw new Error('Enter a valid Zimbabwe mobile number, e.g. 0771234567');
  if (!innbucks) throw new Error('Enter a valid InnBucks number, e.g. 0771234567');
  if (!vehicle) throw new Error('Enter your car, e.g. Toyota Aqua, silver');
  if (plate.length < 5) throw new Error('Enter your number plate, e.g. AEB 1234');
  if (!city) throw new Error('Choose your city');
  /* The PIN is optional: a driver who proved their WhatsApp number logs in with a code. */
  if (pin && !/^\d{4}$/.test(pin)) throw new Error('A PIN must be exactly 4 digits');

  const existing = byPhone(phone);
  if (existing && (existing.pinHash || existing.verified)) throw new Error('That number is already registered. Log in with a WhatsApp code instead.');

  let place;
  if (i.lat != null && i.lng != null && Number.isFinite(Number(i.lat)) && Number.isFinite(Number(i.lng))) {
    place = { name: String(i.place || 'Shared location'), lat: Number(i.lat), lng: Number(i.lng), city };
  } else {
    const r = geo.resolve(String(i.place || ''), { city });
    if (!r.ok) {
      throw new Error(r.candidates && r.candidates.length
        ? 'Which place did you mean: ' + r.candidates.map((c) => c.name).join(', ') + '?'
        : 'Could not find that place in ' + geo.CITIES[city].name + '. Try a suburb or landmark.');
    }
    place = r.place;
  }

  let d = existing;
  if (!d) {
    d = { id: 'drv_' + crypto.randomBytes(6).toString('hex'), phone, rating: 5.0, ratingCount: 0, trips: 0, earningsCents: 0, createdAt: now() };
    all().push(d);
  }
  /* New drivers are not verified until an admin has approved their documents. */
  const needsKyc = kyc.required() && !d.verified;
  const salt = crypto.randomBytes(8).toString('hex');
  Object.assign(d, {
    name, vehicle, plate, city, innbucks,
    salt, pinHash: pin ? hashPin(pin, salt) : '',
    token: crypto.randomBytes(18).toString('hex'),
    verified: !needsKyc, online: !needsKyc, step: needsKyc ? 'kyc_idnumber' : 'done',
    feeOwedCents: d.feeOwedCents || 0,
    // New drivers get a free trial (from approval when KYC applies).
    paidUntil: needsKyc ? (d.paidUntil || 0) : Math.max(d.paidUntil || 0, now() + db.data.settings.trialDays * DAY_MS),
    joinedAt: needsKyc ? (d.joinedAt || null) : now(),
  });
  touchLocation(d, place, i.lat != null ? 'pin' : 'text');
  if (needsKyc) kyc.begin(d);
  db.save();
  if (!needsKyc) events.emit('driver:joined', safeView(d));
  return d;
}

function login(phone, pin) {
  const d = byPhone(normPhone(phone));
  if (!d || !d.pinHash) throw new Error('Wrong number or PIN');
  const a = Buffer.from(hashPin(pin, d.salt), 'hex');
  const b = Buffer.from(d.pinHash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Wrong number or PIN');
  d.token = crypto.randomBytes(18).toString('hex');
  db.save();
  return d;
}

/**
 * A driver token is only ever handed out after a PIN login or a WhatsApp code.
 * WhatsApp-only drivers used to have no token and the web API let anyone act as
 * them; now they sign in on the web with a code sent to their own WhatsApp.
 */
function authorized(driver, token) {
  if (!driver || !driver.token || !token) return false;
  const a = Buffer.from(String(driver.token));
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Start a fresh web session for a driver whose WhatsApp number was just verified. */
function openWebSession(d) {
  d.token = crypto.randomBytes(18).toString('hex');
  db.save();
  return d;
}

/* ------------------------------- driver subscription ($5/month, InnBucks) */

const DAY_MS = 86400000;

/** True while the driver's paid (or trial) period has not run out. */
function subscriptionActive(d) {
  return !!d && (d.paidUntil || 0) > now();
}

/** Days left on the subscription, rounded up; 0 when expired. */
function subscriptionDaysLeft(d) {
  if (!subscriptionActive(d)) return 0;
  return Math.ceil((d.paidUntil - now()) / DAY_MS);
}

/** An expired subscription keeps a driver offline until they pay again. */
function subscriptionBlocked(d) {
  return !!d && !subscriptionActive(d);
}

/* Kept so older callers keep working: "fee blocked" now means "subscription expired". */
const feeBlocked = subscriptionBlocked;

/** Legacy per-trip fee ledger. Only used if commissionPct is ever set above 0. */
function addFeeOwed(driverId, cents) {
  const d = byId(driverId);
  if (!d) return null;
  d.feeOwedCents = (d.feeOwedCents || 0) + Math.round(cents);
  db.save();
  return d.feeOwedCents;
}

/** Driver says "I paid my subscription by InnBucks, reference X". Needs admin confirmation. */
function reportPayment(driver, reference, amountCents) {
  const ref = String(reference || '').trim().slice(0, 40);
  const cents = Math.round(Number(amountCents) || 0);
  const price = db.data.settings.subscriptionCents;
  if (!ref) throw new Error('Enter the InnBucks reference');
  if (cents < price) throw new Error('The subscription is $' + (price / 100).toFixed(2) + ' per month - enter the amount you paid');
  if (db.data.payments.some((p) => p.reference.toLowerCase() === ref.toLowerCase())) throw new Error('That reference was already submitted');
  const p = {
    id: 'pay_' + crypto.randomBytes(5).toString('hex'),
    driverId: driver.id, driverName: driver.name, driverPhone: driver.phone,
    reference: ref, amountCents: cents, status: 'pending', createdAt: now(),
  };
  db.data.payments.push(p);
  db.save();
  events.emit('payment:reported', p);
  return p;
}

/**
 * Admin confirms the InnBucks money arrived. Each full $5 buys 30 days, added
 * on top of whatever time is left so paying early never wastes days.
 */
function confirmPayment(paymentId) {
  const p = db.data.payments.find((x) => x.id === paymentId);
  if (!p) throw new Error('Payment not found');
  if (p.status !== 'pending') throw new Error('Payment already ' + p.status);
  const d = byId(p.driverId);
  const s = db.data.settings;
  const months = Math.min(12, Math.max(1, Math.floor(p.amountCents / s.subscriptionCents)));
  p.status = 'confirmed';
  p.confirmedAt = now();
  p.months = months;
  if (d) d.paidUntil = Math.max(d.paidUntil || 0, now()) + months * s.subscriptionDays * DAY_MS;
  db.save();
  events.emit('payment:confirmed', p);
  return p;
}

function rejectPayment(paymentId) {
  const p = db.data.payments.find((x) => x.id === paymentId);
  if (!p) throw new Error('Payment not found');
  if (p.status !== 'pending') throw new Error('Payment already ' + p.status);
  p.status = 'rejected';
  db.save();
  return p;
}

/* ---------------------------------------------------------------- presence */

/**
 * Record a location, whatever its source. This is the function the AI calls
 * when it reads a pin or understands a place name.
 */
function touchLocation(driver, place, source, extra) {
  const d = driver;
  if (!d || !place) return null;
  const x = extra || {};
  d.location = { lat: place.lat, lng: place.lng, name: place.name || 'Unknown', city: place.city || d.city };
  d.locationSource = source || 'text';
  d.locationAt = now();
  // Live GPS carries motion data; typed places and pins do not, so clear stale values.
  d.heading = isFinite(x.heading) ? Math.round(x.heading) : null;
  d.speedKmh = isFinite(x.speedMps) ? Math.round(x.speedMps * 3.6) : null;
  d.accuracyM = isFinite(x.accuracyM) ? Math.round(x.accuracyM) : null;
  db.save();
  events.emit('driver:location', safeView(d));
  return d.location;
}

function setOnline(driver, online) {
  const d = driver;
  if (online && !kyc.ok(d)) throw new Error(kyc.blockMessage(d));
  if (online && feeBlocked(d)) {
    throw new Error('Your Famba subscription has ended. Pay $' + (db.data.settings.subscriptionCents / 100).toFixed(2) + ' by InnBucks to ' + db.data.settings.innbucksNumber + ' and send the reference to go online');
  }
  d.online = !!online;
  if (online) d.shiftStart = d.shiftStart || now();
  else d.shiftStart = null;
  db.save();
  events.emit('driver:presence', safeView(d));
  return d;
}

/** Drivers that can be offered a ride right now, nearest first. */
function available(city, point, radiusKm, limit) {
  const r = radiusKm == null ? 6 : radiusKm;
  const cap = limit == null ? 8 : limit;
  const list = all()
    .filter((d) => d.verified && isAvailable(d))
    .filter((d) => !city || d.city === city)
    .map((d) => ({
      driver: d,
      distanceKm: point ? Math.round(geo.haversineKm(point, d.location) * 10) / 10 : 0,
    }))
    .filter((x) => !point || x.distanceKm <= r)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, cap);
  return list;
}

/** The "stale presence" sweep. Runs on a timer so the map tells the truth. */
function sweepPresence() {
  let changed = 0;
  for (const d of all()) {
    if (d.online && d.location && now() - (d.locationAt || 0) > PRESENCE_TTL_MS) {
      d.online = false;
      d.shiftStart = null;
      changed += 1;
      events.emit('driver:presence', safeView(d));
    }
  }
  if (changed) db.save();
  return changed;
}

/* ---------------------------------------------------------------- ratings */

function rate(driverId, stars) {
  const d = byId(driverId);
  if (!d) return null;
  const s = Math.max(1, Math.min(5, Number(stars) || 5));
  /* Weight by ratings received, not by trips driven. A passenger who never
   * rates should not dilute the score, and `ratingCount` was being written by
   * the seed and then never updated -- so the average drifted toward trips. */
  const n = d.ratingCount || 0;
  d.rating = Math.round(((d.rating * n + s) / (n + 1)) * 100) / 100;
  d.ratingCount = n + 1;
  db.save();
  return d.rating;
}

function creditEarnings(driverId, cents) {
  const d = byId(driverId);
  if (!d) return null;
  d.earningsCents = (d.earningsCents || 0) + Math.round(cents);
  d.trips = (d.trips || 0) + 1;
  db.save();
  return d.earningsCents;
}

/* -------------------------------------------------------------------- OTP */

/**
 * A short code, sent over WhatsApp, used when a driver wants to move their
 * account to a new handset or prove a number on the web dashboard.
 */
function issueOtp(phone) {
  const code = String(crypto.randomInt(100000, 999999));
  db.data.otps[phone] = { code, at: now() };
  db.save();
  return code;
}

function checkOtp(phone, code) {
  const rec = db.data.otps[phone];
  if (!rec) return false;
  if (now() - rec.at > OTP_TTL_MS) { delete db.data.otps[phone]; db.save(); return false; }
  if (String(rec.code) !== String(code)) return false;
  delete db.data.otps[phone];
  db.save();
  return true;
}

/* ------------------------------------------------------------------ stats */

function stats() {
  const list = all();
  const online = list.filter(isAvailable).length;
  return {
    total: list.length,
    verified: list.filter((d) => d.verified).length,
    online,
    cities: list.reduce((acc, d) => { acc[d.city] = (acc[d.city] || 0) + 1; return acc; }, {}),
    avgRating: list.length ? Math.round((list.reduce((n, d) => n + d.rating, 0) / list.length) * 100) / 100 : 0,
  };
}

module.exports = {
  all, byId, byPhone, publicView, safeView, isAvailable,
  startSignup, advanceSignup, signupPrompt,
  touchLocation, setOnline, available, sweepPresence,
  register, login, authorized, openWebSession, normPhone,
  addFeeOwed, feeBlocked, subscriptionActive, subscriptionDaysLeft, subscriptionBlocked, reportPayment, confirmPayment, rejectPayment,
  rate, creditEarnings, issueOtp, checkOtp, stats,
  PRESENCE_TTL_MS,
};
