/**
 * Famba — ride engine tests.
 *
 * The bidding model is the product. If a driver's "accept" locks the ride,
 * or a counter-offer overwrites the passenger's price without them knowing,
 * or a cancelled ride still pays out, the whole thing is just a worse Uber.
 * These tests hold that line.
 */
'use strict';

const h = require('./harness');
h.sandbox('rides');

const db = require('../lib/store');
const geo = require('../lib/geo');
const drivers = require('../lib/drivers');
const rides = require('../lib/rides');

const AVONDALE = geo.resolve('Avondale').place;
const EASTGATE = geo.resolve('Eastgate').place;
const BORROWDALE = geo.resolve('Borrowdale').place;

let seq = 0;

/** A verified, online driver parked at a named place. */
function makeDriver(place, name) {
  seq += 1;
  const phone = '+26377' + String(2000000 + seq);
  const d = {
    id: 'drv_t' + seq,
    phone,
    name: name || 'Test Driver ' + seq,
    city: 'harare',
    vehicle: 'Toyota Wish',
    plate: 'AEB 44' + seq,
    verified: true,
    online: true,
    step: 'done',
    rating: 4.9,
    ratingCount: 40,
    trips: 100,
    earningsCents: 0,
    paidUntil: Date.now() + 7 * 86400000,
    location: null,
    locationSource: null,
    locationAt: null,
    whatsappLinked: true,
  };
  db.data.drivers.push(d);
  drivers.touchLocation(d, place, 'seed');
  db.save();
  return d;
}

function freshRide(fare) {
  return rides.create({
    pickup: AVONDALE,
    dropoff: EASTGATE,
    passengerPhone: '+263771234567',
    passengerName: 'Test Passenger',
    fareUsd: fare,
    hour: 12,
  });
}

h.run('rides — engine', async () => {
  h.group('creation');

  h.test('a ride records both ends, a fare and a quote', () => {
    const r = freshRide(5);
    h.eq(r.status, 'requested');
    h.eq(r.pickup.name, AVONDALE.name);
    h.eq(r.dropoff.name, EASTGATE.name);
    h.eq(r.fareUsd, 5);
    h.ok(r.quote && r.quote.km > 0, 'no quote attached');
    h.ok(r.code && /^\d{4}$/.test(r.code), 'trip code should be 4 digits, got ' + r.code);
  });

  h.test('a ride with no fare gets the suggested one', () => {
    const r = rides.create({ pickup: AVONDALE, dropoff: EASTGATE, hour: 12 });
    h.ok(r.fareUsd > 0);
    h.eq(r.fareUsd, r.suggestedUsd);
  });

  h.test('a ride without endpoints is refused', () => {
    h.throws(() => rides.create({ pickup: AVONDALE }), 'accepted a ride with no drop-off');
    h.throws(() => rides.create({ dropoff: EASTGATE }), 'accepted a ride with no pickup');
  });

  h.test('cross-city rides are refused', () => {
    const byoCbd = geo.resolve('Bulawayo CBD', { city: 'bulawayo' }).place;
    h.throws(() => rides.create({ pickup: AVONDALE, dropoff: byoCbd }), 'accepted a Harare→Bulawayo ride');
  });

  h.test('a zero or negative fare is refused', () => {
    h.throws(() => freshRide(0));
    h.throws(() => freshRide(-5));
  });

  h.test('an absurd fare is refused', () => {
    h.throws(() => freshRide(5000), 'accepted a $5000 ride');
  });

  h.group('broadcast');

  h.test('broadcast reaches nearby online drivers and records an offer each', () => {
    const a = makeDriver(AVONDALE, 'Near One');
    const b = makeDriver(EASTGATE, 'Near Two');
    const r = freshRide(6);
    const sent = rides.broadcast(r);
    h.ok(sent.length >= 2, 'expected at least 2 offers, got ' + sent.length);
    h.eq(r.status, 'offered');
    for (const o of sent) {
      h.eq(o.status, 'sent');
      h.eq(o.priceUsd, 6);
      h.ok(o.distanceToPickupKm >= 0);
      h.ok(o.etaMinutes >= 2);
    }
    h.ok(sent.some((o) => o.driverId === a.id));
    h.ok(sent.some((o) => o.driverId === b.id));
  });

  h.test('offline drivers are not broadcast to', () => {
    const d = makeDriver(AVONDALE, 'Offline Guy');
    drivers.setOnline(d, false);
    const r = freshRide(6);
    const sent = rides.broadcast(r);
    h.ok(!sent.some((o) => o.driverId === d.id), 'broadcast reached an offline driver');
  });

  h.test('broadcasting twice does not duplicate offers', () => {
    const d = makeDriver(AVONDALE, 'Dup Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    const before = r.offers.length;
    rides.broadcast(r);
    h.eq(r.offers.length, before, 'second broadcast created duplicate offers');
  });

  h.test('the broadcast radius is respected', () => {
    /* Ruwa is ~22 km from Avondale, well outside the 6 km default. */
    const far = geo.resolve('Ruwa').place;
    const d = makeDriver(far, 'Far Guy');
    const r = freshRide(6);
    const sent = rides.broadcast(r);
    h.ok(!sent.some((o) => o.driverId === d.id), 'broadcast reached a driver outside the radius');
  });

  h.group('bidding');

  h.test('an accept is a BID, not a lock', () => {
    const d = makeDriver(AVONDALE, 'Bidder');
    const r = freshRide(6);
    rides.broadcast(r);
    const out = rides.acceptOffer(r.id, d.id);
    h.eq(out.offer.status, 'bid');
    h.eq(out.offer.priceUsd, 6);
    h.eq(out.ride.status, 'offered', 'an accept must not close the ride');
    h.eq(out.ride.driverId, null, 'an accept must not assign a driver');
  });

  h.test('two drivers can both bid on the same ride', () => {
    const a = makeDriver(AVONDALE, 'Bidder A');
    const b = makeDriver(EASTGATE, 'Bidder B');
    const r = freshRide(6);
    rides.broadcast(r);
    rides.acceptOffer(r.id, a.id);
    rides.acceptOffer(r.id, b.id);
    const bids = r.offers.filter((o) => o.status === 'bid');
    h.eq(bids.length, 2, 'expected two live bids, got ' + bids.length);
    h.eq(r.status, 'offered');
  });

  h.test('a counter-offer carries the driver\'s own price', () => {
    const d = makeDriver(AVONDALE, 'Counter Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    const out = rides.counterOffer(r.id, d.id, 8);
    h.eq(out.offer.status, 'bid');
    h.eq(out.offer.kind, 'counter');
    h.eq(out.offer.priceUsd, 8);
    h.eq(r.fareUsd, 6, 'a counter must not silently change the passenger\'s fare');
  });

  h.test('a counter-offer must actually differ from the offered fare', () => {
    const d = makeDriver(AVONDALE, 'Same Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    h.throws(() => rides.counterOffer(r.id, d.id, 6), 'accepted a counter at the same price');
  });

  h.test('a counter-offer must be sane', () => {
    const d = makeDriver(AVONDALE, 'Silly Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    h.throws(() => rides.counterOffer(r.id, d.id, 0));
    h.throws(() => rides.counterOffer(r.id, d.id, 9999));
  });

  h.group('choosing');

  h.test('choosing a bid assigns the driver and closes the ride', () => {
    const d = makeDriver(AVONDALE, 'Chosen');
    const r = freshRide(6);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    const done = rides.chooseOffer(r.id, bid.id);
    h.eq(done.status, 'accepted');
    h.eq(done.driverId, d.id);
    h.eq(done.driverName, d.name);
    h.eq(done.plate, d.plate);
    h.eq(done.fareUsd, 6);
    h.ok(done.acceptedAt, 'no acceptedAt timestamp');
  });

  h.test('every other bid is marked lost', () => {
    const a = makeDriver(AVONDALE, 'Loser A');
    const b = makeDriver(EASTGATE, 'Winner B');
    const c = makeDriver(BORROWDALE, 'Loser C');
    const r = freshRide(6);
    rides.broadcast(r);
    rides.acceptOffer(r.id, a.id);
    const win = rides.acceptOffer(r.id, b.id).offer;
    rides.counterOffer(r.id, c.id, 7);
    rides.chooseOffer(r.id, win.id);

    for (const o of r.offers) {
      if (o.id === win.id) h.eq(o.status, 'accepted');
      else h.eq(o.status, 'lost', o.driverName + ' should have been marked lost');
    }
  });

  h.test('choosing a counter-offer pays the driver\'s price', () => {
    const d = makeDriver(AVONDALE, 'Counter Win');
    const r = freshRide(6);
    rides.broadcast(r);
    const offer = rides.counterOffer(r.id, d.id, 8.5).offer;
    const done = rides.chooseOffer(r.id, offer.id);
    h.eq(done.fareUsd, 8.5);
  });

  h.test('a ride cannot be chosen twice', () => {
    const a = makeDriver(AVONDALE, 'Twice A');
    const b = makeDriver(EASTGATE, 'Twice B');
    const r = freshRide(6);
    rides.broadcast(r);
    const o1 = rides.acceptOffer(r.id, a.id).offer;
    const o2 = rides.acceptOffer(r.id, b.id).offer;
    rides.chooseOffer(r.id, o1.id);
    h.throws(() => rides.chooseOffer(r.id, o2.id), 'a closed ride was chosen a second time');
  });

  h.test('choosing an offer that does not exist is refused', () => {
    const r = freshRide(6);
    h.throws(() => rides.chooseOffer(r.id, 'off_nope'));
  });

  h.group('lifecycle');

  h.test('the happy path walks every state in order', () => {
    const d = makeDriver(AVONDALE, 'Happy Path');
    const r = freshRide(6);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    rides.chooseOffer(r.id, bid.id);
    rides.transition(r.id, 'arrived', 'Driver at pickup');
    rides.transition(r.id, 'started', 'Trip started');
    const done = rides.transition(r.id, 'completed', 'Trip finished');

    h.eq(done.status, 'completed');
    h.ok(done.arrivedAt && done.startedAt && done.completedAt);
    const statuses = done.timeline.map((t) => t.status);
    for (const s of ['requested', 'offered', 'accepted', 'arrived', 'started', 'completed']) {
      h.ok(statuses.indexOf(s) >= 0, 'timeline is missing ' + s);
    }
  });

  h.test('completion pays the driver the whole fare', () => {
    const d = makeDriver(AVONDALE, 'Payout Guy');
    const r = freshRide(10);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    rides.chooseOffer(r.id, bid.id);
    rides.transition(r.id, 'started');
    const done = rides.transition(r.id, 'completed');

    h.eq(done.commissionCents, 0, 'no per-trip commission');
    h.eq(done.driverPayoutCents, 1000, 'driver should keep the whole $10');
    h.eq(drivers.byId(d.id).earningsCents, 1000, 'earnings were not credited');
  });

  h.test('completion updates the GMV counters', () => {
    const before = db.data.counters.gmvCents;
    const d = makeDriver(AVONDALE, 'Gmv Guy');
    const r = freshRide(10);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    rides.chooseOffer(r.id, bid.id);
    rides.transition(r.id, 'started');
    rides.transition(r.id, 'completed');
    h.eq(db.data.counters.gmvCents - before, 1000);
  });

  h.test('an unknown status is refused', () => {
    const r = freshRide(6);
    h.throws(() => rides.transition(r.id, 'teleported'));
  });

  h.group('cancel and expire');

  h.test('cancelling records who did it and why', () => {
    const r = freshRide(6);
    const done = rides.cancel(r.id, 'passenger', 'changed my mind');
    h.eq(done.status, 'cancelled');
    h.eq(done.cancelledBy, 'passenger');
    h.has(done.cancelReason, 'changed my mind');
  });

  h.test('a completed ride cannot be cancelled', () => {
    const d = makeDriver(AVONDALE, 'Done Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    rides.chooseOffer(r.id, bid.id);
    rides.transition(r.id, 'started');
    rides.transition(r.id, 'completed');
    h.throws(() => rides.cancel(r.id, 'passenger'), 'a completed ride was cancelled');
  });

  h.test('a cancelled ride pays nobody', () => {
    const d = makeDriver(AVONDALE, 'No Pay');
    const before = drivers.byId(d.id).earningsCents;
    const r = freshRide(10);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    rides.chooseOffer(r.id, bid.id);
    rides.cancel(r.id, 'passenger', 'never mind');
    h.eq(drivers.byId(d.id).earningsCents, before, 'a cancelled ride credited the driver');
  });

  h.test('a stale ride expires and stops accepting bids', () => {
    const d = makeDriver(AVONDALE, 'Late Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    r.expiresAt = Date.now() - 1000;
    const n = rides.expireStale();
    h.ok(n >= 1, 'nothing expired');
    h.eq(r.status, 'expired');
    h.throws(() => rides.acceptOffer(r.id, d.id), 'an expired ride still accepted a bid');
  });

  h.test('a live ride does not expire early', () => {
    const r = freshRide(6);
    r.expiresAt = Date.now() + 60000;
    rides.expireStale();
    h.eq(r.status, 'requested');
  });

  h.group('queries');

  h.test('a ride is findable by id and by its trip code', () => {
    const r = freshRide(6);
    h.eq(rides.byId(r.id).id, r.id);
    h.eq(rides.byCode(r.code).id, r.id);
    h.eq(rides.byCode(r.code.toLowerCase()).id, r.id);
  });

  h.test('activeForPassenger ignores closed rides', () => {
    const phone = '+263779990001';
    const r = rides.create({ pickup: AVONDALE, dropoff: EASTGATE, passengerPhone: phone, fareUsd: 5, hour: 12 });
    h.eq(rides.activeForPassenger(phone).id, r.id);
    rides.cancel(r.id, 'passenger');
    h.eq(rides.activeForPassenger(phone), null);
  });

  h.test('activeForDriver ignores closed rides', () => {
    const d = makeDriver(AVONDALE, 'Active Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    rides.chooseOffer(r.id, bid.id);
    h.eq(rides.activeForDriver(d.id).id, r.id);
    rides.transition(r.id, 'started');
    rides.transition(r.id, 'completed');
    h.eq(rides.activeForDriver(d.id), null);
  });

  h.test('the public view hides internal fields but keeps what the UI needs', () => {
    const d = makeDriver(AVONDALE, 'View Guy');
    const r = freshRide(6);
    rides.broadcast(r);
    const bid = rides.acceptOffer(r.id, d.id).offer;
    rides.chooseOffer(r.id, bid.id);
    const v = rides.view(rides.byId(r.id));
    h.eq(v.id, r.id);
    h.eq(v.status, 'accepted');
    h.ok(v.pickup && v.dropoff);
    h.ok(v.driver && v.driver.name === d.name, 'view should embed the assigned driver');
    h.ok(!('passengerPhone' in v) || typeof v.passengerPhone === 'string');
  });

  h.group('web bookings (no WhatsApp)');
  const webRide = (extra) => rides.create(Object.assign({
    channel: 'web', contactPhone: '+263772223344', passengerName: 'Rudo',
    pickup: AVONDALE, dropoff: EASTGATE, fareUsd: 5, hour: 12,
  }, extra || {}));
  h.test('a web ride gets a private key, a secret token and keeps the real phone aside', () => {
    const r = webRide();
    h.eq(r.channel, 'web');
    h.ok(r.passengerPhone.startsWith('web:'), 'WhatsApp layer must never send to this');
    h.eq(r.contactPhone, '+263772223344');
    h.ok(r.passengerToken && r.passengerToken.length >= 24);
    rides.cancel(r.id, 'passenger');
  });
  h.test('only the booking browser token is accepted', () => {
    const r = webRide({ contactPhone: '+263772223355' });
    h.ok(rides.passengerAuthorized(r, r.passengerToken));
    h.ok(!rides.passengerAuthorized(r, 'wrong'));
    h.ok(!rides.passengerAuthorized(r, ''));
    h.ok(!rides.passengerAuthorized(r, undefined));
    rides.cancel(r.id, 'passenger');
  });
  h.test('the public view never exposes the phone number or the token', () => {
    const r = webRide({ contactPhone: '+263772223366' });
    const v = rides.view(r);
    h.ok(!('passengerPhone' in v));
    h.ok(!('passengerToken' in v));
    h.ok(!JSON.stringify(v).includes('2223366'), 'phone leaked: ' + JSON.stringify(v));
    h.ok(v.passengerContact.includes('***'));
    rides.cancel(r.id, 'passenger');
  });
  h.test('one open ride per phone number', () => {
    const r = webRide({ contactPhone: '+263772223377' });
    h.eq(rides.activeForContact('+263772223377').id, r.id);
    rides.cancel(r.id, 'passenger');
    h.eq(rides.activeForContact('+263772223377'), null);
  });
  h.test('a completed trip can be rated once, 1 to 5 stars', () => {
    const d = makeDriver(AVONDALE, 'Rated Guy');
    const r = webRide({ contactPhone: '+263772223388' });
    h.throws(() => rides.rateDriver(r.id, 5), 'cannot rate before the trip is done');
    rides.broadcast(r);
    rides.chooseOffer(r.id, rides.acceptOffer(r.id, d.id).offer.id);
    rides.transition(r.id, 'started');
    rides.transition(r.id, 'completed');
    h.throws(() => rides.rateDriver(r.id, 9));
    const out = rides.rateDriver(r.id, 4);
    h.eq(out.ride.passengerRating, 4);
    h.throws(() => rides.rateDriver(r.id, 5), 'second rating refused');
  });

  h.test('stats add up across the whole run', () => {
    const s = rides.stats();
    h.ok(s.total > 0);
    h.ok(s.completed > 0, 'expected completed rides from earlier tests');
    h.ok(s.gmvUsd > 0, 'expected non-zero GMV');
    h.ok(s.completionRate >= 0 && s.completionRate <= 100);
    h.eq(s.commissionUsd, 0);
  });
});
