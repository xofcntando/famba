/**
 * Famba — rider conveniences and safety: saved places, shared trips, SOS,
 * history and receipts. Driven through conversation.handle(), like a real chat.
 */
'use strict';

const h = require('./harness');
h.sandbox('features');
process.env.PUBLIC_URL = 'https://famba.test';
process.env.SOS_PHONES = '+263770000999';

const db = require('../lib/store');
const geo = require('../lib/geo');
const rides = require('../lib/rides');
const conv = require('../lib/conversation');
const features = require('../lib/features');

async function atest(name, fn) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  h.test(name, () => { if (err) throw err; });
}
async function say(phone, text, extra) {
  const msg = Object.assign({ from: phone, type: 'text', text, at: Date.now() }, extra || {});
  return { text: h.texts(await conv.handle(msg)) };
}
function sentTo(phone) { return db.data.messages.filter((m) => m.direction === 'out' && m.to === phone); }

function mkDriver(placeName, phone, name, plate) {
  const p = geo.resolve(placeName).place;
  db.data.drivers.push({
    id: 'drv_' + phone.slice(-6), phone, name, city: 'harare', vehicle: 'Toyota Wish', plate,
    verified: true, online: true, step: 'done', rating: 4.9, ratingCount: 40, trips: 0, earningsCents: 0,
    paidUntil: Date.now() + 7 * 86400000,
    location: { lat: p.lat, lng: p.lng, name: p.name, city: 'harare' },
    locationSource: 'seed', locationAt: Date.now(), joinedAt: Date.now(),
  });
}

const PAX = '+263772330001';
const DRV = '+263771330001';
mkDriver('Avondale', DRV, 'Tapiwa Moyo', 'AEB 4471');

h.run('Famba rider features', async () => {
  h.group('saved places');

  await atest('save home stores the resolved place', async () => {
    const r = await say(PAX, 'save home Avondale');
    h.has(r.text, 'Home');
    h.has(r.text, 'Avondale');
    h.eq(conv.session(PAX).saved.home.name, 'Avondale');
  });

  await atest('an unknown place is refused kindly and nothing is saved', async () => {
    const r = await say(PAX, 'save work Gaborone');
    h.has(r.text, "couldn't find");
    h.ok(!conv.session(PAX).saved.work);
  });

  await atest('save work works too', async () => {
    const r = await say(PAX, 'save work Joina City');
    h.has(r.text, 'Work');
    h.ok(conv.session(PAX).saved.work);
  });

  await atest('"my places" lists both', async () => {
    const r = await say(PAX, 'my places');
    h.has(r.text, 'Avondale');
    h.has(r.text, 'Joina City');
  });

  await atest('"home to Eastgate" quotes the trip from the saved home', async () => {
    const r = await say(PAX, 'home to Eastgate');
    h.has(r.text, 'Your trip');
    h.has(r.text, 'From: *Avondale*');
    h.has(r.text, 'To: *Eastgate Mall*');
  });

  await atest('"kumba" works as home in Shona', async () => {
    await say(PAX, 'cancel');
    const r = await say(PAX, 'Eastgate to kumba');
    h.has(r.text, 'To: *Avondale*');
  });

  await atest('forget removes a saved place', async () => {
    const r = await say(PAX, 'forget work');
    h.has(r.text, 'removed');
    h.ok(!conv.session(PAX).saved.work);
  });

  await atest('"home" with nothing saved does not invent a place', async () => {
    const P = '+263772330002';
    const r = await say(P, 'home to Eastgate');
    h.lacks(r.text, 'undefined');
    h.has(r.text, "haven't saved your *home*");
    h.ok(conv.session(P).state !== 'confirm_ride');
  });

  h.group('share trip and SOS');

  await atest('sharing before a driver is matched is explained, not faked', async () => {
    const P = '+263772330003';
    const r = await say(P, 'share trip');
    h.has(r.text, 'once a driver has accepted');
  });

  /* Full booking so there is a live ride to share. */
  const P2 = '+263772330004';
  await say(P2, 'Avondale to Eastgate');
  await say(P2, '5');
  await say(DRV, '1');
  await say(P2, '1');

  await atest('share trip returns a private link and a forwardable message', async () => {
    const r = await say(P2, 'share trip');
    h.has(r.text, 'https://famba.test/t/');
    h.has(r.text, 'AEB 4471');
    const ride = rides.activeForPassenger(P2);
    h.ok(/^[a-f0-9]{24}$/.test(ride.shareToken));
  });

  await atest('the same ride always gets the same link', async () => {
    const a = rides.activeForPassenger(P2).shareToken;
    await say(P2, 'share my trip');
    h.eq(rides.activeForPassenger(P2).shareToken, a);
  });

  await atest('the tracking view hides phone numbers and shows the driver', async () => {
    const token = rides.activeForPassenger(P2).shareToken;
    const v = features.trackView(token);
    h.eq(v.status, 'accepted');
    h.eq(v.driverName, 'Tapiwa');
    h.eq(v.plate, 'AEB 4471');
    h.ok(v.driverLocation);
    const json = JSON.stringify(v);
    h.lacks(json, '2637');
    h.lacks(json, 'earnings');
  });

  await atest('a guessed or malformed token returns nothing', async () => {
    h.eq(features.trackView('abc'), null);
    h.eq(features.trackView('0'.repeat(24)), null);
    h.eq(features.trackView(null), null);
  });

  await atest('SOS alerts the safety contact with trip, driver and link', async () => {
    const r = await say(P2, 'sos');
    h.has(r.text, 'Alert sent');
    h.has(r.text, '999');
    const to = sentTo('+263770000999');
    h.eq(to.length, 1);
    h.has(to[0].text, 'FAMBA SOS');
    h.has(to[0].text, 'AEB 4471');
    h.has(to[0].text, 'https://famba.test/t/');
    h.eq(features.sosAll().length, 1);
  });

  await atest('a repeated SOS does not spam the safety contact', async () => {
    const r = await say(P2, 'SOS!');
    h.has(r.text, 'already with');
    h.eq(sentTo('+263770000999').length, 1);
  });

  await atest('SOS works with no active trip', async () => {
    const r = await say('+263772330005', 'emergency');
    h.has(r.text, 'Alert sent');
    h.has(r.text, 'location pin');
  });

  await atest('an admin can resolve an alert', async () => {
    const id = features.sosAll()[0].id;
    h.ok(features.resolveSos(id).resolvedAt);
    h.throws(() => features.resolveSos('nope'));
  });

  await atest('the link keeps working after the trip and expires a day later', async () => {
    await say(DRV, 'arrived');
    await say(DRV, 'start');
    await say(DRV, 'done');
    const ride = rides.all().find((r) => r.passengerPhone === P2);
    h.eq(ride.status, 'completed');
    h.eq(features.trackView(ride.shareToken).status, 'completed');
    h.eq(features.trackView(ride.shareToken).driverLocation, null);
    ride.completedAt = Date.now() - 25 * 3600 * 1000;
    h.eq(features.trackView(ride.shareToken), null);
    ride.completedAt = Date.now();
  });

  h.group('history and receipts');

  await atest('history lists the completed trip with the fare', async () => {
    const r = await say(P2, 'history');
    h.has(r.text, 'Avondale');
    h.has(r.text, 'Eastgate Mall');
    h.has(r.text, '$5.00');
    h.has(r.text, 'Spent');
  });

  await atest('receipt shows route, driver, fare and ZiG', async () => {
    const r = await say(P2, 'receipt');
    h.has(r.text, 'Famba receipt');
    h.has(r.text, 'AEB 4471');
    h.has(r.text, '$5.00');
    h.has(r.text, 'ZiG');
    h.lacks(r.text, 'undefined');
  });

  await atest('a new rider with no trips gets a friendly nudge', async () => {
    const r = await say('+263772330006', 'history');
    h.has(r.text, 'No completed trips');
  });

  await atest('a driver sees earnings, not what the passenger paid', async () => {
    const r = await say(DRV, 'history');
    h.has(r.text, 'Earned');
  });

  h.group('rider ratings');

  await atest('the driver is asked to rate the rider when the trip completes', async () => {
    const out = sentTo(DRV).map((m) => m.text).join('\n');
    h.has(out, 'Rate your passenger');
    h.ok(conv.session(DRV).ratePassengerRideId);
  });

  await atest('a new rider shows as new on a ride request', async () => {
    h.has(features.passengerBadge('+263772339999'), 'New rider');
  });

  await atest('the driver rating the rider stores the score on the rider', async () => {
    const r = await say(DRV, '4');
    h.has(r.text, 'Thanks');
    const st = features.passengerStats(P2);
    h.eq(st.count, 1);
    h.eq(st.avg, 4);
    h.eq(conv.session(DRV).ratePassengerRideId, null);
  });

  await atest('a second reply cannot rate the same trip twice', async () => {
    await say(DRV, '1');
    h.eq(features.passengerStats(P2).count, 1);
  });

  await atest('the badge shows the average and flags consistently low riders', async () => {
    h.has(features.passengerBadge(P2), '4.0');
    const s = conv.session('+263772330077');
    s.paxRatingSum = 6; s.paxRatingCount = 4; // average 1.5
    h.has(features.passengerBadge('+263772330077'), 'low rating');
  });

  await atest('help mentions the new commands', async () => {
    const r = await say(P2, 'help');
    h.has(r.text, 'share trip');
    h.has(r.text, 'sos');
    h.has(r.text, 'history');
  });
});
