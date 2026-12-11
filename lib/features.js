/**
 * Famba — rider conveniences and safety.
 *
 * Five things people asked for the moment they used a ride-hailing bot:
 *
 *   1. Saved places    "save home Avondale", then "home to Eastgate".
 *   2. Share my trip   a private link a family member can open without an app.
 *   3. SOS             one word alerts Famba (and a safety contact) with the
 *                      trip, the driver and the last known location.
 *   4. History/receipt "history" lists recent trips, "receipt" the last one.
 *   5. Rider ratings   after a trip the driver rates the passenger 1-5; drivers
 *                      see the rider's score on every new request.
 *
 * Everything here is reachable from a plain WhatsApp message, because that is
 * the product. `intercept()` is called by the conversation engine before intent
 * parsing and returns a reply promise, or null when the message is not ours.
 */
'use strict';

const crypto = require('crypto');
const db = require('./store');
const geo = require('./geo');
const drivers = require('./drivers');
const rides = require('./rides');
const wa = require('./whatsapp');
const events = require('./events');

const CLOSED = ['completed', 'cancelled', 'expired'];
const LIVE = ['accepted', 'arrived', 'started'];
const SHARE_TTL_AFTER_CLOSE_MS = 24 * 60 * 60 * 1000;
const SOS_COOLDOWN_MS = 2 * 60 * 1000;
const PLACE_KEYS = { home: 'home', kumba: 'home', work: 'work', office: 'work', kubasa: 'work' };

function fmtUsd(n) { return '$' + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2); }
function first(name) { return String(name || '').trim().split(' ')[0] || ''; }
function say(phone, text, rideId) { return wa.send(phone, text, { rideId }); }

function publicBase() {
  return String(process.env.PUBLIC_URL || 'http://localhost:' + (process.env.PORT || 3000)).replace(/\/+$/, '');
}

function fmtDate(ts) {
  try {
    return new Date(ts).toLocaleString('en-GB', {
      timeZone: 'Africa/Harare', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    });
  } catch (e) { return new Date(ts).toISOString().slice(0, 16).replace('T', ' '); }
}

/* ------------------------------------------------------------ saved places */

function savedOf(s) { return (s && s.saved) || {}; }

/**
 * Replace "home" / "work" in a passenger's message with the saved place name,
 * so "home to Eastgate" reaches the normal parser as "Avondale to Eastgate".
 * Returns the original text when there is nothing to expand.
 */
function expandAliases(s, text) {
  if (!s || s.role === 'driver' || s.driverId) return text;
  const saved = savedOf(s);
  if (!saved.home && !saved.work) return text;
  if (/^\s*(save|set|forget|remove|delete)\b/i.test(text)) return text;
  let changed = false;
  const out = String(text).replace(/\b(home|work|office|kumba|kubasa)\b/gi, (m) => {
    const p = saved[PLACE_KEYS[m.toLowerCase()]];
    if (!p) return m;
    changed = true;
    return p.name;
  });
  return changed ? out : text;
}

async function savePlace(s, key, placeText) {
  const res = geo.resolve(placeText, { city: s.city || 'harare' });
  if (!res.ok) {
    if (res.reason === 'ambiguous' && res.candidates && res.candidates.length) {
      return say(s.phone, `I found a few places called that:\n\n${res.candidates.map((c, i) => `*${i + 1}.* ${c.name}`).join('\n')}\n\n` +
        `Send *save ${key} <exact name>* with the one you mean.`);
    }
    return say(s.phone, `I couldn't find *${placeText}* on my map. 🤔\n\nTry a suburb or landmark, e.g. _save ${key} Avondale_.`);
  }
  const p = res.place;
  s.saved = Object.assign({}, s.saved, { [key]: { name: p.name, lat: p.lat, lng: p.lng, city: p.city || s.city || 'harare' } });
  db.save();
  return say(s.phone, `✅ *${key === 'home' ? 'Home' : 'Work'}* saved as *${p.name}*.\n\n` +
    `Now just send _${key} to Eastgate_ or _Eastgate to ${key}_.`);
}

async function removePlace(s, key) {
  if (!savedOf(s)[key]) return say(s.phone, `You have no *${key}* saved.`);
  delete s.saved[key];
  db.save();
  return say(s.phone, `🗑️ *${key === 'home' ? 'Home' : 'Work'}* removed.`);
}

async function listPlaces(s) {
  const sv = savedOf(s);
  if (!sv.home && !sv.work) {
    return say(s.phone, 'You have no saved places yet.\n\nSend _save home Avondale_ or _save work Joina City_.');
  }
  return say(s.phone, '*Your places* 📌\n\n' +
    `🏠 Home: ${sv.home ? '*' + sv.home.name + '*' : '_not set_'}\n` +
    `🏢 Work: ${sv.work ? '*' + sv.work.name + '*' : '_not set_'}\n\n` +
    'Change one with _save home <place>_.');
}

/* ------------------------------------------------------------- share trip */

function shareToken(ride) {
  if (!ride.shareToken) {
    ride.shareToken = crypto.randomBytes(12).toString('hex');
    db.save();
  }
  return ride.shareToken;
}

function shareUrl(ride) { return `${publicBase()}/t/${shareToken(ride)}`; }

function findByToken(token) {
  if (!/^[a-f0-9]{24}$/.test(String(token || ''))) return null;
  const ride = rides.all().find((r) => r.shareToken === token);
  if (!ride) return null;
  const tl = ride.timeline || [];
  const closedAt = ride.completedAt || (tl.length ? tl[tl.length - 1].at : null);
  if (CLOSED.includes(ride.status) && closedAt && Date.now() - closedAt > SHARE_TTL_AFTER_CLOSE_MS) return null;
  return ride;
}

const STATUS_LABEL = {
  requested: 'Looking for a driver', offered: 'Looking for a driver',
  accepted: 'Driver is on the way to pick up', arrived: 'Driver has arrived at the pickup point',
  started: 'Trip in progress', completed: 'Trip finished safely',
  cancelled: 'Trip was cancelled', expired: 'No driver was found',
};

/** What a family member may see. Never a phone number, never earnings. */
function trackView(token) {
  const ride = findByToken(token);
  if (!ride) return null;
  const d = ride.driverId ? drivers.byId(ride.driverId) : null;
  const loc = d && d.location && LIVE.includes(ride.status) ? {
    lat: d.location.lat, lng: d.location.lng, name: d.location.name, at: d.locationAt || null,
  } : null;
  return {
    status: ride.status,
    label: STATUS_LABEL[ride.status] || ride.status,
    live: LIVE.includes(ride.status),
    passenger: first(ride.passengerName),
    pickup: ride.pickup.name,
    dropoff: ride.dropoff.name,
    driverName: first(ride.driverName),
    vehicle: ride.vehicle || null,
    plate: ride.plate || null,
    etaMinutes: ride.etaMinutes,
    driverLocation: loc,
    updatedAt: Date.now(),
  };
}

function activePassengerRide(s) {
  return rides.activeForPassenger(s.phone);
}

async function shareTrip(s) {
  const ride = activePassengerRide(s);
  if (!ride || !LIVE.includes(ride.status)) {
    return say(s.phone, 'You can share a trip once a driver has accepted it.\n\nRequest a ride first, then send *share trip*.');
  }
  const url = shareUrl(ride);
  await say(s.phone,
    `🔗 *Your trip link*\n\n${url}\n\n` +
    'Anyone with this link can follow your driver live. No app needed. It stops working a day after the trip ends.\n\n' +
    'Forward the message below to someone you trust 👇', ride.id);
  return say(s.phone,
    `Hi, I'm on a Famba ride from ${ride.pickup.name} to ${ride.dropoff.name}. ` +
    `Driver: ${first(ride.driverName)}, ${ride.vehicle || 'car'} ${ride.plate || ''}. Follow my trip: ${url}`, ride.id);
}

/* ------------------------------------------------------------------- SOS */

function sosAll() {
  if (!Array.isArray(db.data.sos)) db.data.sos = [];
  return db.data.sos;
}

function sosContacts() {
  return String(process.env.SOS_PHONES || '').split(',').map((x) => x.trim()).filter(Boolean);
}

async function sos(s) {
  const asDriver = !!s.driverId && !activePassengerRide(s);
  const ride = asDriver ? rides.activeForDriver(s.driverId) : activePassengerRide(s);
  const recent = sosAll().find((a) => a.phone === s.phone && !a.resolvedAt && Date.now() - a.at < SOS_COOLDOWN_MS);
  if (recent) {
    return say(s.phone, '🚨 Your alert is already with the Famba safety team. Stay on the line and keep your phone with you.\n\n' +
      'If you are in danger, call the police now: *999* or *995*.');
  }

  const d = ride && ride.driverId ? drivers.byId(ride.driverId) : null;
  /* The sender's own last pin wins; a driver's SOS falls back to their GPS. */
  const where = s.lastLocation || (asDriver && d && d.location) || (asDriver ? null : (d && d.location)) || null;
  const alert = {
    id: 'sos_' + crypto.randomBytes(5).toString('hex'),
    at: Date.now(),
    phone: s.phone,
    name: s.name || (ride && ride.passengerName) || '',
    role: asDriver ? 'driver' : 'passenger',
    rideId: ride ? ride.id : null,
    rideCode: ride ? ride.code : null,
    rideStatus: ride ? ride.status : null,
    location: where ? { lat: where.lat, lng: where.lng, name: where.name || '' } : null,
    resolvedAt: null,
  };
  sosAll().push(alert);
  db.save();
  events.emit('sos', alert);

  const link = ride ? shareUrl(ride) : '';
  const map = alert.location ? `https://maps.google.com/?q=${alert.location.lat},${alert.location.lng}` : '';
  const lines = [
    `🚨 *FAMBA SOS* (${alert.role})`,
    `From: ${alert.name || 'unknown'} ${s.phone}`,
    ride ? `Trip ${ride.code}: ${ride.pickup.name} → ${ride.dropoff.name} (${ride.status})` : 'No active trip',
    ride && ride.driverName ? `Driver: ${ride.driverName}, ${ride.vehicle || ''} ${ride.plate || ''}` : '',
    d && ride && ride.driverPhone ? `Driver phone: ${ride.driverPhone}` : '',
    alert.location ? `Last location: ${alert.location.name || ''} ${map}` : 'No location on file',
    link ? `Live trip: ${link}` : '',
  ].filter(Boolean).join('\n');
  for (const p of sosContacts()) await say(p, lines);

  return say(s.phone,
    '🚨 *Alert sent to the Famba safety team.*\n\n' +
    'If you are in danger, call the police now: *999* or *995*.\n\n' +
    (ride ? `We have your trip *${ride.code}*, the driver and the car details.\n` : '') +
    (alert.location ? '' : 'Send a 📍 *location pin* so we know where you are.\n') +
    'Keep your phone with you.', ride ? ride.id : undefined);
}

function resolveSos(id) {
  const a = sosAll().find((x) => x.id === id);
  if (!a) throw new Error('Alert not found');
  a.resolvedAt = Date.now();
  db.save();
  events.emit('sos:resolved', a);
  return a;
}

/* ------------------------------------------------------ history & receipts */

function tripsFor(s) {
  const mine = s.driverId
    ? rides.all().filter((r) => r.driverId === s.driverId)
    : rides.all().filter((r) => r.passengerPhone === s.phone || (r.contactPhone && r.contactPhone === s.phone));
  return mine.filter((r) => r.status === 'completed').sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));
}

async function history(s) {
  const list = tripsFor(s).slice(0, 5);
  if (!list.length) return say(s.phone, 'No completed trips yet. 🚗\n\nSend a destination to take your first one.');
  const asDriver = !!s.driverId;
  const total = list.reduce((n, r) => n + (asDriver ? (r.driverPayoutCents || 0) / 100 : r.fareUsd), 0);
  return say(s.phone,
    `*Your last ${list.length} trip${list.length === 1 ? '' : 's'}* 🧾\n\n` +
    list.map((r) => `• ${fmtDate(r.completedAt)}  ${r.pickup.name} → ${r.dropoff.name}  *${fmtUsd(asDriver ? (r.driverPayoutCents || 0) / 100 : r.fareUsd)}*`).join('\n') +
    `\n\n${asDriver ? 'Earned' : 'Spent'}: *${fmtUsd(total)}*\n\nSend *receipt* for the full receipt of your latest trip.`);
}

async function receipt(s) {
  const r = tripsFor(s)[0];
  if (!r) return say(s.phone, 'No completed trips yet, so there is no receipt to show.');
  const zig = geo.toZig(r.fareUsd, db.data.settings.usdToZig);
  return say(s.phone,
    `🧾 *Famba receipt* ${r.code}\n\n` +
    `📅 ${fmtDate(r.completedAt)}\n` +
    `📍 ${r.pickup.name}\n🏁 ${r.dropoff.name}\n` +
    `📏 ${r.distanceKm} km${r.durationMin ? ' · ' + r.durationMin + ' min' : ''}\n` +
    `🚙 ${first(r.driverName)} · ${r.vehicle || ''} ${r.plate || ''}\n` +
    `💰 *${fmtUsd(r.fareUsd)}* (${zig} ZiG) · ${r.payment || 'cash'}\n\n` +
    'Thank you for riding with Famba.', r.id);
}

/* ---------------------------------------------------------------- routing */

const RX = {
  saveHome: /^\s*(?:save|set)\s+(home|work|office)\s*(?:as|is|to|:)?\s+(.+)$/i,
  saveAlt: /^\s*(home|work|office)\s+(?:is|ndiri ku|ndiri)\s+(.+)$/i,
  forget: /^\s*(?:forget|remove|delete|clear)\s+(home|work|office)\s*$/i,
  unsetAlias: /(?:\b(?:to|from|kuenda|ku)\s+|^\s*)(home|work|office|kumba|kubasa)\b(?:\s+(?:to|ku)\b|\s*$)/i,
  places: /^\s*(?:my places|saved places|places|my addresses)\s*$/i,
  share: /^\s*(?:share|send)\s+(?:my\s+)?(?:trip|ride|location)\b|^\s*track my (?:trip|ride)\s*$|^\s*share\s*$/i,
  sos: /^\s*(?:sos|panic|emergency|danger)\b.{0,30}$/i,
  history: /^\s*(?:history|my trips|trips|past rides|past trips|my rides|ride history)\s*$/i,
  receipt: /^\s*(?:receipt|my receipt|invoice)\s*$/i,
  ratePax: /^\s*(?:rate\s*)?([1-5])\s*(?:stars?|\u2b50)?\s*$/i,
};

/**
 * Handle a message if it belongs to this module. Returns a promise of the
 * reply, or null so the conversation engine carries on as before.
 */
/* ---------------------------------------------------------- rider ratings */

const LOW_RATING = 3.5;
const LOW_RATING_MIN_VOTES = 3;

/** Score kept on the passenger's own session, so it survives restarts with the rest of the chat state. */
function passengerStats(phone) {
  const s = db.data.sessions[String(phone)];
  const count = (s && s.paxRatingCount) || 0;
  const avg = count ? Math.round(((s.paxRatingSum || 0) / count) * 10) / 10 : null;
  return { avg, count, low: !!(count >= LOW_RATING_MIN_VOTES && avg < LOW_RATING) };
}

/** One line for the driver's "new ride request" message. */
function passengerBadge(phone) {
  const st = passengerStats(phone);
  if (!st.count) return '🆕 New rider';
  return `⭐ ${st.avg.toFixed(1)} (${st.count} rating${st.count === 1 ? '' : 's'})` + (st.low ? ' · ⚠️ low rating' : '');
}

/** Ask the driver, right after a trip, to rate the rider. */
function askToRatePassenger(driverSession, ride) {
  driverSession.ratePassengerRideId = ride.id;
  db.save();
  return `⭐ Rate your passenger: reply *1* to *5*. (Ignore this to skip.)`;
}

function ratePassenger(s, stars) {
  const ride = rides.byId(s.ratePassengerRideId);
  s.ratePassengerRideId = null;
  db.save();
  if (!ride || !ride.passengerPhone || ride.driverId !== s.driverId || ride.status !== 'completed') {
    return say(s.phone, 'That trip is no longer open for rating.');
  }
  const ps = db.data.sessions[String(ride.passengerPhone)];
  if (!ps) return say(s.phone, 'Thanks, noted.');
  ps.paxRatingSum = (ps.paxRatingSum || 0) + stars;
  ps.paxRatingCount = (ps.paxRatingCount || 0) + 1;
  ride.passengerRating = stars;
  db.save();
  return say(s.phone, `Thanks! You gave your passenger ${'⭐'.repeat(stars)}. It helps other drivers decide.`, ride.id);
}

function intercept(s, text, msg) {
  if (!text || (msg && msg.type === 'location')) return null;
  let m;
  if (s.driverId && s.ratePassengerRideId && s.state === 'driver_idle' && (m = text.match(RX.ratePax))) {
    return ratePassenger(s, parseInt(m[1], 10));
  }
  if (RX.sos.test(text)) return sos(s);
  if (s.state === 'driver_signup') return null;
  if ((m = text.match(RX.saveHome)) || (m = text.match(RX.saveAlt))) {
    if (s.driverId) return null;
    return savePlace(s, PLACE_KEYS[m[1].toLowerCase()], m[2].trim());
  }
  if ((m = text.match(RX.forget))) return removePlace(s, PLACE_KEYS[m[1].toLowerCase()]);
  if (RX.places.test(text)) return listPlaces(s);
  if (!s.driverId && s.state !== 'driver_signup' && (m = text.match(RX.unsetAlias)) && !savedOf(s)[PLACE_KEYS[m[1].toLowerCase()]]) {
    const k = PLACE_KEYS[m[1].toLowerCase()];
    return say(s.phone, `You haven't saved your *${k}* yet. 📌\n\nSend _save ${k} Avondale_ (use your own suburb), then _${k} to Eastgate_ works.`);
  }
  if (RX.share.test(text)) return shareTrip(s);
  if (RX.history.test(text)) return history(s);
  if (RX.receipt.test(text)) return receipt(s);
  return null;
}

module.exports = {
  passengerStats, passengerBadge, askToRatePassenger,
  intercept, expandAliases, trackView, findByToken, shareUrl, shareToken,
  sosAll, resolveSos, tripsFor,
};
