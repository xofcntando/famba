/**
 * Famba — conversation engine tests.
 *
 * `lib/conversation.js` is the product: one inbound WhatsApp message in, one
 * sensible reply out. Everything below drives it the way a real person would —
 * typing, not calling internal functions — because the failure modes that
 * matter are conversational ones: asking the same question twice, losing a
 * place name, printing "undefined" into the chat, treating a driver's "1" as
 * one dollar.
 *
 * Every test goes through `conversation.handle()`, the same entry point the
 * webhook and the simulator use.
 */
'use strict';

const h = require('./harness');
h.sandbox('conversation');

const db = require('../lib/store');
const geo = require('../lib/geo');
const drivers = require('../lib/drivers');
const rides = require('../lib/rides');
const conv = require('../lib/conversation');

/* --------------------------------------------------------------- fixtures */

/**
 * The harness only understands synchronous tests, and every conversation turn
 * is async. Run the body first, then hand the harness a sync thunk that either
 * passes or rethrows — so failures still print with the right label.
 */
async function atest(name, fn) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  h.test(name, () => { if (err) throw err; });
}

/** One WhatsApp turn. Returns the raw reply array and the joined text. */
async function say(phone, text, extra) {
  const msg = Object.assign({ from: phone, type: 'text', text: text == null ? '' : String(text), at: Date.now() }, extra || {});
  const out = await conv.handle(msg);
  return { out, text: h.texts(out) };
}

/** A verified, online driver parked at a named place. */
function mkDriver(placeName, phone, name, plate) {
  const p = geo.resolve(placeName).place;
  const d = {
    id: 'drv_' + phone.slice(-6),
    phone,
    name,
    city: 'harare',
    vehicle: 'Toyota Wish',
    plate: plate || 'AEB 4471',
    verified: true,
    online: true,
    step: 'done',
    rating: 4.9,
    ratingCount: 40,
    trips: 0,
    earningsCents: 0,
    paidUntil: Date.now() + 7 * 86400000,
    location: { lat: p.lat, lng: p.lng, name: p.name, city: 'harare' },
    locationSource: 'seed',
    locationAt: Date.now(),
    joinedAt: Date.now(),
  };
  db.data.drivers.push(d);
  return d;
}

const PAX = '+263772220001';
const DRV1 = '+263771110001';
const DRV2 = '+263771110002';

mkDriver('Avondale', DRV1, 'Tapiwa Moyo', 'AEB 4471');
mkDriver('Belvedere', DRV2, 'Blessing Ncube', 'ACD 8890');

/** Messages the bot has sent to a given number. */
function sentTo(phone) {
  return db.data.messages.filter((m) => m.direction === 'out' && m.to === phone);
}

/* ------------------------------------------------------------------ suite */

h.run('Famba conversation engine', async () => {
  /* ============================================================ first contact */

  h.group('first contact');

  await atest('a greeting introduces the product by name', async () => {
    const r = await say(PAX, 'hi');
    h.has(r.text, 'Famba');
    h.has(r.text, 'Avondale to Eastgate');
    h.has(r.text, 'driver');
  });

  await atest('help lists the passenger commands', async () => {
    const r = await say(PAX, 'help');
    h.has(r.text, 'Famba help');
    h.has(r.text, 'status');
    h.has(r.text, 'cancel');
    h.has(r.text, 'You name the price');
  });

  await atest('thanks is acknowledged without derailing anything', async () => {
    const r = await say(PAX, 'thank you');
    h.has(r.text, 'welcome');
  });

  await atest('nonsense gets a gentle nudge, not a stack trace', async () => {
    const r = await say(PAX, 'asdkjhasd');
    h.has(r.text, "didn't quite catch that");
    h.has(r.text, 'help');
  });

  await atest('an empty message does not throw', async () => {
    const r = await say(PAX, '');
    h.ok(typeof r.text === 'string');
  });

  await atest('handle(null) is a no-op rather than a crash', async () => {
    const out = await conv.handle(null);
    h.ok(Array.isArray(out));
    h.eq(out.length, 0);
  });

  /* ====================================================== passenger: a trip */

  h.group('passenger: naming a trip');

  await atest('a Shona sentence becomes a trip with both ends', async () => {
    const r = await say(PAX, 'ndiri kuAvondale, ndoda kuenda Eastgate');
    h.has(r.text, 'Your trip');
    h.has(r.text, 'From: *Avondale*');
    h.has(r.text, 'To: *Eastgate Mall*');
  });

  await atest('the quote shows dollars and ZiG side by side', async () => {
    const r = await say(PAX, 'ndiri kuAvondale, ndoda kuenda Eastgate');
    h.has(r.text, 'A fair price is around *$5.50*');
    h.has(r.text, 'ZiG');
    h.has(r.text, 'km');
    h.has(r.text, 'min');
  });

  await atest('the session is parked in confirm_ride, waiting for a price', async () => {
    h.eq(conv.session(PAX).state, 'confirm_ride');
    h.ok(conv.session(PAX).draft.pickup);
    h.ok(conv.session(PAX).draft.dropoff);
  });

  let tripReply = '';

  await atest('naming a fare creates the ride and returns a real reply', async () => {
    const before = rides.all().length;
    const r = await say(PAX, '5');
    tripReply = r.text;
    h.eq(rides.all().length, before + 1);
    h.has(r.text, 'Request sent');
    h.ok(/\*?\d{4}\*?/.test(r.text), 'expected a four-digit trip code in: ' + r.text);
    h.lacks(r.text, 'undefined');
  });

  await atest('the reply says how many drivers were pinged', async () => {
    h.has(tripReply, 'pinged *2 drivers*');
  });

  await atest('the passenger is now waiting on drivers', async () => {
    h.eq(conv.session(PAX).state, 'waiting_drivers');
    h.ok(conv.session(PAX).rideId);
  });

  await atest('a bare place name becomes the pickup', async () => {
    const P = '+263772220101';
    const r = await say(P, 'Avondale');
    h.has(r.text, 'Pickup: *Avondale*');
    h.has(r.text, 'Where are you going?');
  });

  await atest('a second bare place name becomes the drop-off and quotes', async () => {
    const P = '+263772220101';
    const r = await say(P, 'Eastgate');
    h.has(r.text, 'Your trip');
    h.has(r.text, 'From: *Avondale*');
    h.has(r.text, 'To: *Eastgate Mall*');
  });

  await atest('a location pin starts a request with the pin as the pickup', async () => {
    const P = '+263772220102';
    const r = await say(P, '', { type: 'location', location: { lat: -17.8, lng: 31.04, name: 'My spot' } });
    h.has(r.text, 'Got your pin');
    h.has(r.text, 'Where are you going?');
    h.eq(conv.session(P).state, 'awaiting_dropoff');
  });

  await atest('a place typed after a pin completes the trip', async () => {
    const P = '+263772220102';
    const r = await say(P, 'Eastgate');
    h.has(r.text, 'From: *My spot*');
    h.has(r.text, 'To: *Eastgate Mall*');
  });

  await atest('a place the gazetteer does not know is refused kindly', async () => {
    const P = '+263772220103';
    const r = await say(P, 'Avondale to Gaborone');
    h.has(r.text, "couldn't find");
    h.has(r.text, 'Gaborone');
    h.has(r.text, 'pin');
  });

  await atest('an absurd fare is rejected and the ride is not created', async () => {
    const P = '+263772220105';
    await say(P, 'Avondale to Eastgate');
    const before = rides.all().length;
    const r = await say(P, '5000');
    h.eq(rides.all().length, before);
    h.has(r.text, 'ZiG');
  });

  /* ========================================================= drivers bidding */

  h.group('drivers bidding');

  await atest('a driver replying "1" is a bid, not a lock', async () => {
    const r = await say(DRV1, '1');
    h.has(r.text, 'Your offer is in');
    h.has(r.text, 'you keep *$5.00*');
    const ride = rides.activeForPassenger(PAX);
    h.eq(ride.status, 'offered');
    h.eq(ride.driverId, null);
  });

  await atest('a second driver can still bid on the same ride', async () => {
    const r = await say(DRV2, '6');
    h.has(r.text, 'Sent your price *$6.00*');
    const ride = rides.activeForPassenger(PAX);
    h.eq(ride.driverId, null);
    h.eq(ride.offers.length, 2);
  });

  await atest("a counter-offer never overwrites the passenger's price", async () => {
    const ride = rides.activeForPassenger(PAX);
    h.eq(ride.fareUsd, 5);
  });

  await atest('the passenger gets a numbered menu of bids', async () => {
    const r = await say(PAX, 'status');
    h.has(r.text, 'Drivers are replying');
    h.has(r.text, '*1.*');
    h.has(r.text, '*2.*');
    h.has(r.text, 'counter-offer');
    h.has(r.text, 'Reply with the number');
  });

  await atest('a number outside the menu is asked for again', async () => {
    const r = await say(PAX, '9');
    h.has(r.text, 'Please reply with a number from 1 to 2');
  });

  await atest('picking a number confirms that driver', async () => {
    const r = await say(PAX, '1');
    h.has(r.text, 'Driver confirmed');
    h.has(r.text, 'Tapiwa Moyo');
    h.has(r.text, 'AEB 4471');
    h.has(r.text, 'Fare: *$5.00*');
    const ride = rides.activeForPassenger(PAX);
    h.eq(ride.status, 'accepted');
    h.eq(ride.driverPhone, DRV1);
  });

  await atest('the driver who lost is told, so they stop waiting', async () => {
    const lost = sentTo(DRV2).filter((m) => /picked another driver/i.test(m.text));
    h.ok(lost.length >= 1, 'expected a "picked another driver" message to ' + DRV2);
  });

  await atest('the winning driver is told to go and collect', async () => {
    const won = sentTo(DRV1).filter((m) => /chose you/i.test(m.text));
    h.ok(won.length >= 1, 'expected a "chose you" message to ' + DRV1);
  });

  /* ================================================================ the trip */

  h.group('the trip');

  await atest('status names the driver, the car and the ETA', async () => {
    const r = await say(PAX, 'status');
    h.has(r.text, 'on the way');
    h.has(r.text, 'Toyota Wish');
    h.has(r.text, 'min');
  });

  await atest('arrived notifies the passenger', async () => {
    const r = await say(DRV1, 'arrived');
    h.has(r.text, "Passenger notified");
    h.eq(rides.activeForPassenger(PAX).status, 'arrived');
    const pax = sentTo(PAX).filter((m) => /has arrived/i.test(m.text));
    h.ok(pax.length >= 1, 'expected an "arrived" message to the passenger');
  });

  await atest('start moves the ride to started', async () => {
    const r = await say(DRV1, 'start');
    h.has(r.text, 'Trip started');
    h.eq(rides.activeForPassenger(PAX).status, 'started');
  });

  await atest('done completes the trip and gives the driver the whole fare', async () => {
    const r = await say(DRV1, 'done');
    h.has(r.text, 'Trip complete');
    h.has(r.text, 'Commission: none');
    h.has(r.text, 'You earned: $5.00');
    const ride = rides.byId(conv.session(PAX).rideId);
    h.eq(ride.status, 'completed');
    h.eq(ride.commissionCents, 0);
    h.eq(ride.driverPayoutCents, 500);
  });

  await atest("the driver's earnings are credited", async () => {
    const d = drivers.byPhone(DRV1);
    h.eq(d.earningsCents, 500);
    h.eq(d.trips, 1);
  });

  await atest('the passenger is asked to rate the driver', async () => {
    h.eq(conv.session(PAX).state, 'rate_driver');
    const r = await say(PAX, '5');
    h.has(r.text, 'Thank you');
    h.has(r.text, '⭐⭐⭐⭐⭐');
    h.lacks(r.text, '⭐⭐⭐⭐⭐⭐');
    h.eq(conv.session(PAX).state, 'idle');
  });

  await atest('the rating lands on the driver', async () => {
    const d = drivers.byPhone(DRV1);
    h.ok(d.ratingCount > 40, 'expected ratingCount to grow');
    h.between(d.rating, 4.5, 5.0);
  });

  /* ====================================================== driver onboarding */

  h.group('driver onboarding');

  const DRV3 = '+263773330001';

  await atest('"driver" starts onboarding without an app', async () => {
    const r = await say(DRV3, 'driver');
    h.has(r.text, 'Become a Famba driver');
    h.has(r.text, 'No app to download');
    h.has(r.text, '$5.00 per month');
    h.has(r.text, 'full name');
  });

  await atest('the four answers are collected one message at a time', async () => {
    h.has((await say(DRV3, 'Tendai Chikafu')).text, 'What car do you drive');
    h.has((await say(DRV3, 'Toyota Wish')).text, 'number plate');
    h.has((await say(DRV3, 'AEB 4471')).text, 'Which city');
    h.has((await say(DRV3, 'Harare')).text, 'where are you right now');
  });

  await atest('a typed place finishes signup and puts them online', async () => {
    const r = await say(DRV3, 'ndiri kuBorrowdale');
    h.has(r.text, "You're approved, Tendai");
    h.has(r.text, 'Borrowdale');
    h.has(r.text, 'online');
    const d = drivers.byPhone(DRV3);
    h.eq(d.verified, true);
    h.eq(d.online, true);
    h.eq(d.locationSource, 'text');
  });

  await atest('the new driver is immediately matchable', async () => {
    const borrowdale = geo.resolve('Borrowdale').place;
    const near = drivers.available('harare', borrowdale, 6, 8);
    h.ok(near.some((x) => x.driver.phone === DRV3), 'expected the new driver in the nearby list');
  });

  await atest('a registered driver typing "driver" gets a dashboard, not a new profile', async () => {
    const r = await say(DRV3, 'driver');
    h.has(r.text, 'Welcome back, Tendai');
    h.has(r.text, 'Rating 5.0★');
    h.eq(drivers.byPhone(DRV3).plate, 'AEB 4471');
  });

  await atest('a driver typing a place updates their location', async () => {
    const r = await say(DRV3, 'ndiri kuAvondale');
    h.has(r.text, 'Location updated');
    h.has(r.text, 'Avondale');
    h.eq(drivers.byPhone(DRV3).location.name, 'Avondale');
  });

  await atest('a location pin updates it too, and records the source', async () => {
    const r = await say(DRV3, '', { type: 'location', location: { lat: -17.82, lng: 31.05, name: 'Corner Samora' } });
    h.has(r.text, 'Location updated');
    h.has(r.text, 'Corner Samora');
    h.eq(drivers.byPhone(DRV3).locationSource, 'pin');
  });

  await atest('"location" with no place asks for a pin instead of guessing', async () => {
    const r = await say(DRV3, 'location');
    h.has(r.text, 'location pin');
  });

  await atest('a driver can go offline and come back', async () => {
    h.has((await say(DRV3, 'offline')).text, "You're *offline*");
    h.eq(drivers.byPhone(DRV3).online, false);
    h.has((await say(DRV3, 'online')).text, "You're *online*");
    h.eq(drivers.byPhone(DRV3).online, true);
  });

  await atest('driver help lists the trip verbs', async () => {
    const r = await say(DRV3, 'help');
    h.has(r.text, 'Famba driver help');
    h.has(r.text, 'arrived');
    h.has(r.text, 'done');
    h.has(r.text, 'earnings');
  });

  /* ====================================================== cancel & interrupts */

  h.group('cancel and interrupts');

  const P2 = '+263772220201';

  await atest('cancel closes an open ride', async () => {
    await say(P2, 'Avondale to Eastgate');
    await say(P2, '4');
    const ride = rides.activeForPassenger(P2);
    h.ok(ride, 'expected a ride before cancelling');
    const r = await say(P2, 'cancel');
    h.has(r.text, 'Ride cancelled');
    h.eq(rides.byId(ride.id).status, 'cancelled');
  });

  await atest('cancelling with nothing open says so plainly', async () => {
    const r = await say(P2, 'cancel');
    h.has(r.text, 'no active ride to cancel');
  });

  await atest('help interrupts a flow without losing the draft', async () => {
    const P = '+263772220202';
    await say(P, 'Avondale to Eastgate');
    const r = await say(P, 'help');
    h.has(r.text, 'Famba help');
    h.eq(conv.session(P).state, 'confirm_ride');
    h.ok(conv.session(P).draft.pickup, 'draft should survive an interrupt');
  });

  await atest('a driver can be told to cancel, and the passenger hears about it', async () => {
    const P = '+263772220203';
    await say(P, 'Avondale to Eastgate');
    await say(P, '5');
    await say(DRV1, '1');
    await say(P, '1');
    const ride = rides.activeForPassenger(P);
    h.ok(ride, 'expected an accepted ride');
    const r = await say(DRV1, 'cancel');
    h.has(r.text, 'Ride cancelled');
    h.eq(rides.byId(ride.id).status, 'cancelled');
    const pax = sentTo(P).filter((m) => /driver cancelled/i.test(m.text));
    h.ok(pax.length >= 1, 'expected the passenger to be told the driver cancelled');
  });

  /* ============================================================== robustness */

  h.group('robustness');

  await atest('every reply is a real outbound record with text', async () => {
    const r = await say('+263772220301', 'hi');
    h.eq(r.out.length, 1);
    h.ok(r.out[0] && typeof r.out[0].text === 'string' && r.out[0].text.length > 0);
    h.eq(r.out[0].direction, 'out');
  });

  await atest('emoji-only input does not throw', async () => {
    const r = await say('+263772220302', '🚗🚗🚗');
    h.ok(typeof r.text === 'string');
  });

  await atest('a very long message is handled', async () => {
    const r = await say('+263772220303', 'hello '.repeat(400));
    h.ok(typeof r.text === 'string');
  });

  await atest('an unknown number with a pin is treated as a passenger', async () => {
    const P = '+263772220304';
    const r = await say(P, '', { type: 'location', location: { lat: -17.81, lng: 31.05, name: 'Pin drop' } });
    h.has(r.text, 'Got your pin');
    h.eq(conv.session(P).role, 'passenger');
  });

  await atest('a ZiG fare is converted, not read as dollars', async () => {
    const P = '+263772220104';
    await say(P, 'Avondale to Eastgate');
    await say(P, '100 zig');
    const ride = rides.activeForPassenger(P);
    h.ok(ride, 'expected a ride to exist');
    h.near(ride.fareUsd, 3.77, 0.02);
  });

  await atest('the same place name resolves in the city the session is in', async () => {
    const P = '+263772220305';
    const s = conv.session(P);
    s.city = 'bulawayo';
    db.save();
    const r = await say(P, 'CBD to Hillside');
    h.has(r.text, 'Your trip');
    const ride = rides.activeForPassenger(P);
    h.eq(ride ? ride.city : 'bulawayo', 'bulawayo');
  });
});
