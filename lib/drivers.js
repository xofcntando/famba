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
    joinedAt: d.joinedAt,
    earningsCents: d.earningsCents || 0,
  };
}

function isAvailable(d) {
  if (!d || !d.online) return false;
  if (!d.location) return false;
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
    d.online = true;
    db.save();
    events.emit('driver:joined', publicView(d));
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
    default: return 'Type *driver* to continue.';
  }
}

/* --------------------------------------------------------------- presence */

/**
 * Record a location, whatever its source. This is the function the AI calls
 * when it reads a pin or understands a place name.
 */
function touchLocation(driver, place, source) {
  const d = driver;
  if (!d || !place) return null;
  d.location = { lat: place.lat, lng: place.lng, name: place.name || 'Unknown', city: place.city || d.city };
  d.locationSource = source || 'text';
  d.locationAt = now();
  db.save();
  events.emit('driver:location', publicView(d));
  return d.location;
}

function setOnline(driver, online) {
  const d = driver;
  d.online = !!online;
  if (online) d.shiftStart = d.shiftStart || now();
  else d.shiftStart = null;
  db.save();
  events.emit('driver:presence', publicView(d));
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
    /* Demo drivers are a simulation of a live fleet, not real phones. Refreshing
     * their heartbeat keeps the map populated; real drivers still time out. */
    if (d.demo) { d.locationAt = now(); continue; }
    if (d.online && d.location && now() - (d.locationAt || 0) > PRESENCE_TTL_MS) {
      d.online = false;
      d.shiftStart = null;
      changed += 1;
      events.emit('driver:presence', publicView(d));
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
  all, byId, byPhone, publicView, isAvailable,
  startSignup, advanceSignup, signupPrompt,
  touchLocation, setOnline, available, sweepPresence,
  rate, creditEarnings, issueOtp, checkOtp, stats,
  PRESENCE_TTL_MS,
};
