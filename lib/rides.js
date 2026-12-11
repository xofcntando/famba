/**
 * Famba — rides, offers and matching.
 *
 * The model is inDrive's, not Uber's: the passenger names a price, nearby
 * drivers see it and either take it or counter. Famba never sets the fare; it
 * only *suggests* one so nobody has to guess. That single decision changes the
 * economics for a Zimbabwean driver — no algorithmic take-it-or-leave-it, and
 * no surprise 30% commission. Famba takes no cut of a trip at all: drivers pay a
 * flat monthly subscription instead (see drivers.js).
 *
 * Lifecycle:
 *
 *   requested ──► offered ──► accepted ──► arrived ──► started ──► completed
 *        │            │           │
 *        └────────────┴───────────┴──────► cancelled / expired
 *
 * Every transition writes a timestamped event, so the passenger's tracker, the
 * driver's screen and the ops board all read from one source of truth.
 */
'use strict';

const crypto = require('crypto');
const db = require('./store');
const geo = require('./geo');
const drivers = require('./drivers');
const events = require('./events');

const STATES = ['requested', 'offered', 'accepted', 'arrived', 'started', 'completed', 'cancelled', 'expired'];

function now() { return Date.now(); }
function uid(prefix) { return prefix + '_' + crypto.randomBytes(5).toString('hex'); }

function all() { return db.data.rides; }
function byId(id) { return all().find((r) => r.id === id) || null; }
function byCode(code) {
  const c = String(code || '').toUpperCase().trim();
  return all().find((r) => r.code === c) || null;
}

function activeForPassenger(phone) {
  return all().find((r) => r.passengerPhone === phone && !['completed', 'cancelled', 'expired'].includes(r.status)) || null;
}

function activeForContact(phone) {
  return all().find((r) => r.contactPhone && r.contactPhone === phone && !['completed', 'cancelled', 'expired'].includes(r.status)) || null;
}

/** True when `token` is the secret issued to the browser that booked this ride. */
function passengerAuthorized(ride, token) {
  if (!ride || !ride.passengerToken || !token) return false;
  const a = Buffer.from(String(ride.passengerToken));
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The passenger rates the driver once the trip is completed. */
function rateDriver(rideId, stars) {
  const ride = byId(rideId);
  if (!ride) throw new Error('Ride not found');
  if (ride.status !== 'completed' || !ride.driverId) throw new Error('You can rate a driver after the trip is finished');
  if (ride.passengerRating) throw new Error('You already rated this trip');
  const n = Math.round(Number(stars));
  if (!(n >= 1 && n <= 5)) throw new Error('Choose 1 to 5 stars');
  ride.passengerRating = n;
  const average = drivers.rate(ride.driverId, n);
  db.save();
  events.emit('ride:update', view(ride));
  return { ride, average };
}

function activeForDriver(driverId) {
  return all().find((r) => r.driverId === driverId && !['completed', 'cancelled', 'expired'].includes(r.status)) || null;
}

/* ------------------------------------------------------------------ create */

/**
 * Create a ride request. `pickup` and `dropoff` are resolved places.
 * `fareUsd` is what the passenger wants to pay; if absent we suggest.
 */
function create(opts) {
  const o = opts || {};
  if (!o.pickup || !o.dropoff) throw new Error('A ride needs a pickup and a drop-off');
  if (o.pickup.city && o.dropoff.city && o.pickup.city !== o.dropoff.city) {
    throw new Error('Pickup and drop-off are in different cities');
  }

  const q = geo.quote(o.pickup, o.dropoff, { hour: o.hour });
  const fare = o.fareUsd != null ? Number(o.fareUsd) : q.suggestedUsd;
  if (!(fare > 0)) throw new Error('Fare must be greater than zero');
  if (fare > 200) throw new Error('That fare looks like a typo — the maximum is $200');

  const code = String(crypto.randomInt(1000, 9999));
  const ride = {
    id: uid('ride'),
    code,
    status: 'requested',
    /* Web bookings have no WhatsApp conversation. They get a private "web:" key
     * so the WhatsApp layer logs messages for them instead of sending them, a
     * secret token only the booking browser holds, and the real phone number
     * kept aside as contactPhone so the matched driver can call. */
    channel: o.channel === 'web' ? 'web' : 'whatsapp',
    passengerPhone: o.channel === 'web' ? 'web:' + crypto.randomBytes(6).toString('hex') : (o.passengerPhone || null),
    contactPhone: o.contactPhone || null,
    passengerToken: o.channel === 'web' ? crypto.randomBytes(18).toString('hex') : null,
    passengerName: o.passengerName || 'Passenger',
    pickup: { name: o.pickup.name, lat: o.pickup.lat, lng: o.pickup.lng, city: o.pickup.city || 'harare' },
    dropoff: { name: o.dropoff.name, lat: o.dropoff.lat, lng: o.dropoff.lng, city: o.dropoff.city || 'harare' },
    fareUsd: Math.round(fare * 100) / 100,
    suggestedUsd: q.suggestedUsd,
    quote: q,
    city: o.pickup.city || 'harare',
    payment: o.payment || 'cash',
    note: o.note || '',
    driverId: null,
    offers: [],
    timeline: [{ at: now(), status: 'requested', note: `Fare offered: $${fare.toFixed(2)}` }],
    createdAt: now(),
    expiresAt: now() + (db.data.settings.rideTimeoutSec || 180) * 1000,
    etaMinutes: null,
    distanceKm: q.km,
  };

  all().push(ride);
  db.data.counters.rides += 1;
  db.save();
  events.emit('ride:created', view(ride));
  return ride;
}

/* ----------------------------------------------------------------- offers */

/**
 * Broadcast a ride to nearby drivers. Each driver gets an offer record; the
 * WhatsApp layer turns those into outbound messages.
 */
function broadcast(ride) {
  const s = db.data.settings;
  const near = drivers.available(ride.city, ride.pickup, s.broadcastRadiusKm, s.broadcastMaxDrivers);
  const created = [];
  for (const { driver, distanceKm } of near) {
    const existing = ride.offers.find((o) => o.driverId === driver.id);
    if (existing) continue;
    const offer = {
      id: uid('off'),
      rideId: ride.id,
      driverId: driver.id,
      driverName: driver.name,
      driverPhone: driver.phone,
      plate: driver.plate,
      vehicle: driver.vehicle,
      rating: driver.rating,
      distanceToPickupKm: distanceKm,
      etaMinutes: geo.etaMinutes(driver.location, ride.pickup),
      priceUsd: ride.fareUsd,
      kind: 'accept',
      status: 'sent',
      at: now(),
    };
    ride.offers.push(offer);
    db.data.offers.push(offer);
    created.push(offer);
  }
  if (ride.status === 'requested' && created.length) ride.status = 'offered';
  ride.timeline.push({ at: now(), status: ride.status, note: `Offered to ${created.length} driver(s)` });
  db.save();
  events.emit('ride:offers', { ride: view(ride), offers: created });
  return created;
}

/** A driver accepts at the passenger's price. */
/**
 * A driver takes the ride at the passenger's price.
 *
 * This does NOT lock the ride. inDrive's whole premise is that several drivers
 * reply and the passenger picks, so an "accept" is a bid at the offered fare.
 * The ride stays open until `chooseOffer()` — which means a passenger with four
 * replies can actually compare them instead of losing the ride to whoever's
 * thumb was fastest.
 */
function acceptOffer(rideId, driverId) {
  const ride = byId(rideId);
  if (!ride) throw new Error('Ride not found');
  if (!['requested', 'offered'].includes(ride.status)) throw new Error('This ride is no longer open');
  const driver = drivers.byId(driverId);
  if (!driver) throw new Error('Driver not found');

  let offer = ride.offers.find((o) => o.driverId === driverId);
  if (!offer) {
    const dist = geo.haversineKm(driver.location, ride.pickup);
    offer = {
      id: uid('off'), rideId: ride.id, driverId, driverName: driver.name,
      driverPhone: driver.phone, plate: driver.plate, vehicle: driver.vehicle,
      rating: driver.rating, distanceToPickupKm: Math.round(dist * 10) / 10,
      etaMinutes: geo.etaMinutes(driver.location, ride.pickup),
      status: 'sent', at: now(),
    };
    ride.offers.push(offer);
    db.data.offers.push(offer);
  }

  offer.status = 'bid';
  offer.kind = 'accept';
  offer.priceUsd = ride.fareUsd;
  offer.at = now();

  if (ride.status === 'requested') ride.status = 'offered';
  ride.timeline.push({ at: now(), status: ride.status, note: `${driver.name} bid $${ride.fareUsd.toFixed(2)}` });

  db.save();
  events.emit('ride:bid', { ride: view(ride), offer });
  return { ride, offer };
}

/** A driver counter-offers a different price. Also a bid, not a lock. */
function counterOffer(rideId, driverId, priceUsd) {
  const ride = byId(rideId);
  if (!ride) throw new Error('Ride not found');
  if (!['requested', 'offered'].includes(ride.status)) throw new Error('This ride is no longer open');
  const driver = drivers.byId(driverId);
  if (!driver) throw new Error('Driver not found');
  const price = Math.round(Number(priceUsd) * 100) / 100;
  if (!(price > 0) || price > 200) throw new Error('That price is out of range');
  /* Countering at exactly the offered fare is not a counter -- it is an accept,
   * and saying so keeps the passenger's menu honest. */
  if (price === Math.round(ride.fareUsd * 100) / 100) {
    throw new Error('That is the same as the offered fare — reply *1* to accept it');
  }

  let offer = ride.offers.find((o) => o.driverId === driverId);
  if (!offer) {
    const dist = geo.haversineKm(driver.location, ride.pickup);
    offer = {
      id: uid('off'), rideId: ride.id, driverId, driverName: driver.name,
      driverPhone: driver.phone, plate: driver.plate, vehicle: driver.vehicle,
      rating: driver.rating, distanceToPickupKm: Math.round(dist * 10) / 10,
      etaMinutes: geo.etaMinutes(driver.location, ride.pickup),
      status: 'sent', at: now(),
    };
    ride.offers.push(offer);
    db.data.offers.push(offer);
  }
  offer.kind = 'counter';
  offer.priceUsd = price;
  offer.status = 'bid';
  offer.at = now();

  if (ride.status === 'requested') ride.status = 'offered';
  ride.timeline.push({ at: now(), status: ride.status, note: `${driver.name} offered $${price.toFixed(2)}` });
  db.save();
  events.emit('ride:counter', { ride: view(ride), offer });
  /* Same shape as acceptOffer(): callers get the ride and the bid together. */
  return { ride, offer };
}

/** Passenger picks one of the offers on the table. */
function chooseOffer(rideId, offerId) {
  const ride = byId(rideId);
  if (!ride) throw new Error('Ride not found');
  const offer = ride.offers.find((o) => o.id === offerId);
  if (!offer) throw new Error('Offer not found');
  if (!['requested', 'offered'].includes(ride.status)) throw new Error('This ride is no longer open');

  const driver = drivers.byId(offer.driverId);
  if (!driver) throw new Error('That driver is no longer available');

  offer.status = 'accepted';
  ride.driverId = driver.id;
  ride.driverName = driver.name;
  ride.driverPhone = driver.phone;
  ride.plate = driver.plate;
  ride.vehicle = driver.vehicle;
  ride.driverRating = driver.rating;
  ride.fareUsd = offer.priceUsd;
  ride.etaMinutes = offer.etaMinutes;
  ride.acceptedAt = now();
  ride.status = 'accepted';
  ride.timeline.push({ at: now(), status: 'accepted', note: `Passenger chose ${driver.name} at $${offer.priceUsd.toFixed(2)}` });
  for (const o of ride.offers) if (o.id !== offer.id && ['sent', 'bid'].includes(o.status)) o.status = 'lost';

  db.save();
  events.emit('ride:accepted', view(ride));
  return ride;
}

/* ------------------------------------------------------------- lifecycle */

function transition(rideId, status, note, opts) {
  const ride = byId(rideId);
  if (!ride) throw new Error('Ride not found');
  const o = opts || {};
  if (!STATES.includes(status)) throw new Error('Unknown status');

  ride.status = status;
  ride.timeline.push({ at: now(), status, note: note || '' });

  if (status === 'arrived') ride.arrivedAt = now();
  if (status === 'started') ride.startedAt = now();
  if (status === 'completed') {
    ride.completedAt = now();
    ride.durationMin = ride.startedAt ? Math.max(1, Math.round((now() - ride.startedAt) / 60000)) : null;
    const commission = Math.round(ride.fareUsd * 100 * ((db.data.settings.commissionPct || 0) / 100));
    ride.commissionCents = commission;
    ride.driverPayoutCents = Math.round(ride.fareUsd * 100) - commission;
    db.data.counters.completed += 1;
    db.data.counters.gmvCents += Math.round(ride.fareUsd * 100);
    if (ride.driverId) {
      drivers.creditEarnings(ride.driverId, ride.driverPayoutCents);
      if (commission > 0) drivers.addFeeOwed(ride.driverId, commission);
    }
  }
  if (status === 'cancelled') {
    db.data.counters.cancelled += 1;
    ride.cancelledBy = o.by || 'unknown';
    ride.cancelReason = o.reason || '';
  }

  db.save();
  events.emit('ride:update', view(ride));
  return ride;
}

function cancel(rideId, by, reason) {
  const ride = byId(rideId);
  if (!ride) throw new Error('Ride not found');
  if (['completed', 'cancelled', 'expired'].includes(ride.status)) throw new Error('This ride is already closed');
  return transition(rideId, 'cancelled', `Cancelled by ${by}${reason ? ': ' + reason : ''}`, { by, reason });
}

/** Expire rides nobody took. Called on a timer. */
function expireStale() {
  let n = 0;
  for (const r of all()) {
    if (['requested', 'offered'].includes(r.status) && now() > r.expiresAt) {
      r.status = 'expired';
      r.timeline.push({ at: now(), status: 'expired', note: 'No driver accepted in time' });
      n += 1;
      events.emit('ride:update', view(r));
    }
  }
  if (n) db.save();
  return n;
}

/* ------------------------------------------------------------------- view */

function maskPhone(p) {
  const x = String(p || '');
  return x.length > 6 ? x.slice(0, 6) + '***' + x.slice(-2) : x ? '***' : '';
}

function view(ride) {
  if (!ride) return null;
  const driver = ride.driverId ? drivers.byId(ride.driverId) : null;
  return {
    id: ride.id,
    code: ride.code,
    status: ride.status,
    channel: ride.channel || 'whatsapp',
    passengerName: ride.passengerName,
    passengerContact: maskPhone(ride.contactPhone || (ride.channel === 'web' ? '' : ride.passengerPhone)),
    passengerRating: ride.passengerRating || null,
    pickup: ride.pickup,
    dropoff: ride.dropoff,
    fareUsd: ride.fareUsd,
    fareZig: geo.toZig(ride.fareUsd, db.data.settings.usdToZig),
    suggestedUsd: ride.suggestedUsd,
    quote: ride.quote,
    distanceKm: ride.distanceKm,
    city: ride.city,
    payment: ride.payment,
    note: ride.note,
    driver: driver ? drivers.safeView(driver) : null,
    driverName: ride.driverName || null,
    plate: ride.plate || null,
    vehicle: ride.vehicle || null,
    driverRating: ride.driverRating || null,
    etaMinutes: ride.etaMinutes,
    offers: ride.offers.map((o) => ({
      id: o.id, driverId: o.driverId, driverName: o.driverName, plate: o.plate,
      vehicle: o.vehicle, rating: o.rating, priceUsd: o.priceUsd, kind: o.kind,
      status: o.status, distanceToPickupKm: o.distanceToPickupKm,
      etaMinutes: o.etaMinutes, at: o.at,
    })),
    timeline: ride.timeline,
    createdAt: ride.createdAt,
    acceptedAt: ride.acceptedAt || null,
    arrivedAt: ride.arrivedAt || null,
    startedAt: ride.startedAt || null,
    completedAt: ride.completedAt || null,
    durationMin: ride.durationMin || null,
    commissionCents: ride.commissionCents || null,
    driverPayoutCents: ride.driverPayoutCents || null,
    expiresAt: ride.expiresAt,
  };
}

function list(opts) {
  const o = opts || {};
  let rows = all();
  if (o.status) rows = rows.filter((r) => r.status === o.status);
  if (o.city) rows = rows.filter((r) => r.city === o.city);
  if (o.active) rows = rows.filter((r) => !['completed', 'cancelled', 'expired'].includes(r.status));
  if (o.driverId) rows = rows.filter((r) => r.driverId === o.driverId);
  rows = rows.slice().sort((a, b) => b.createdAt - a.createdAt);
  return rows.slice(0, o.limit || 50).map(view);
}

/**
 * What the public may see of a ride: no pickup code, no contact, first name only,
 * and pickup/drop-off rounded to ~1 km so a pin never shows a doorstep. A verified
 * driver or an admin asks for `precise` and gets exact points (still no code).
 */
function redact(v, precise) {
  if (!v) return v;
  const r = Object.assign({}, v);
  delete r.code;
  r.passengerContact = '';
  r.passengerName = String(v.passengerName || '').trim().split(/\s+/)[0] || 'Passenger';
  if (!precise) {
    const round = (p) => (p && typeof p.lat === 'number' ? Object.assign({}, p, { lat: Math.round(p.lat * 100) / 100, lng: Math.round(p.lng * 100) / 100 }) : p);
    r.pickup = round(v.pickup);
    r.dropoff = round(v.dropoff);
  }
  r.redacted = true;
  return r;
}

function stats() {
  const c = db.data.counters;
  const done = all().filter((r) => r.status === 'completed');
  return {
    total: c.rides,
    completed: c.completed,
    cancelled: c.cancelled,
    active: all().filter((r) => !['completed', 'cancelled', 'expired'].includes(r.status)).length,
    gmvUsd: Math.round(c.gmvCents) / 100,
    avgFareUsd: done.length ? Math.round((done.reduce((n, r) => n + r.fareUsd, 0) / done.length) * 100) / 100 : 0,
    commissionUsd: Math.round(done.reduce((n, r) => n + (r.commissionCents || 0), 0)) / 100,
    subscriptionRevenueUsd: Math.round(db.data.payments.filter((p) => p.status === 'confirmed').reduce((n, p) => n + p.amountCents, 0)) / 100,
    completionRate: c.rides ? Math.round((c.completed / c.rides) * 100) : 0,
  };
}

module.exports = {
  STATES, all, byId, byCode, activeForPassenger, activeForDriver,
  create, activeForContact, passengerAuthorized, rateDriver, broadcast, acceptOffer, counterOffer, chooseOffer,
  transition, cancel, expireStale, view, redact, list, stats,
};
