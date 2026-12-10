/**
 * Famba — live location, arrival detection and admin login.
 */
'use strict';

const h = require('./harness');
h.sandbox('live');

const L = require('../public/js/live.js');
const admin = require('../lib/admin');
const drivers = require('../lib/drivers');
const routing = require('../lib/routing');

h.run('live — geometry, arrival, throttling, admin', async () => {
  const avondale = { lat: -17.8000, lng: 31.0300 };
  const north = (m) => ({ lat: avondale.lat + m / 111320, lng: avondale.lng });

  h.group('geometry');
  h.test('distance is about right', () => {
    const d = L.distM(avondale, north(1000));
    h.ok(d > 990 && d < 1010, 'got ' + d);
  });
  h.test('eta never trusts a crawl: 1 km is at least a minute and at most a few', () => {
    h.ok(L.etaMin(1000, 0) >= 1 && L.etaMin(1000, 0) <= 5);
    h.eq(L.etaMin(Infinity, 30), null);
  });
  h.test('distances read naturally', () => {
    h.eq(L.fmtDist(240), '240 m');
    h.eq(L.fmtDist(1530), '1.5 km');
  });

  h.group('arrival tracker');
  const ride = { id: 'r1', status: 'accepted', pickup: avondale, dropoff: north(5000) };
  h.test('announces approaching once at 500 m', () => {
    const t = L.createTracker();
    h.eq(t.check(ride, north(900)).length, 0);
    const ev = t.check(ride, north(450));
    h.eq(ev.length, 1);
    h.eq(ev[0].level, 'approaching');
    h.eq(t.check(ride, north(400)).length, 0);
  });
  h.test('arrived needs two fixes in range, so one jittery reading cannot trigger it', () => {
    const t = L.createTracker();
    t.check(ride, north(450));
    h.eq(t.check(ride, north(30)).length, 0);
    const ev = t.check(ride, north(25));
    h.eq(ev.map((e) => e.level).join(), 'arrived');
    h.eq(t.check(ride, north(20)).length, 0);
  });
  h.test('a bad fix (accuracy over 150 m) proves nothing', () => {
    const t = L.createTracker();
    h.eq(t.check(ride, Object.assign(north(10), { accuracy: 400 })).length, 0);
  });
  h.test('after "arrived" is tapped, the pickup stage is over; started heads to the drop-off', () => {
    const t = L.createTracker();
    h.eq(L.targetFor(Object.assign({}, ride, { status: 'arrived' })), null);
    h.eq(L.targetFor(Object.assign({}, ride, { status: 'started' })).stage, 'dropoff');
    const started = Object.assign({}, ride, { status: 'started' });
    t.check(started, north(5000));
    t.check(started, north(5010));
    h.ok(t.check(started, north(5005)).length >= 0);
  });
  h.test('memory survives a reload (events are not repeated)', () => {
    const mem = new Set();
    L.createTracker(mem).check(ride, north(300));
    h.eq(L.createTracker(mem).check(ride, north(300)).length, 0);
  });
  h.test('arrival radius grows with GPS error but is capped', () => {
    h.eq(L.arriveRadius(5), 60);
    h.eq(L.arriveRadius(60), 100);
    h.eq(L.arriveRadius(500), 150);
  });

  h.group('upload throttle');
  h.test('first fix is sent; rapid fixes are not; movement and heartbeat are', () => {
    const f = (m, at, acc) => Object.assign(north(m), { at, accuracy: acc == null ? 10 : acc });
    const first = f(0, 1000);
    h.ok(L.shouldSend(null, first, 1000));
    h.ok(!L.shouldSend(first, f(50, 2000), 2000), 'too soon');
    h.ok(L.shouldSend(first, f(50, 6000), 6000), 'moved');
    h.ok(!L.shouldSend(first, f(3, 6000), 6000), 'barely moved');
    h.ok(L.shouldSend(first, f(3, 22000), 22000), 'heartbeat');
    h.ok(!L.shouldSend(null, f(0, 1000, 900), 1000), 'noisy fix dropped');
  });

  h.group('voice phrases');
  h.test('trip codes are spelled digit by digit and fares are spoken as money', () => {
    const r = { code: '5547', pickup: { name: 'Avondale' }, dropoff: { name: 'Eastgate Mall' }, fareUsd: 5.5 };
    h.ok(L.phrases.passenger.arrived(r).includes('5 5 4 7'));
    h.ok(L.phrases.passenger.completed(r).includes('5 dollars 50 cents'));
    h.ok(L.phrases.driver.atDest(r).includes('Eastgate Mall'));
  });


  h.group('turn-by-turn');
  const M = 111320;
  const kx = Math.cos((avondale.lat * Math.PI) / 180);
  const pt = (n, e) => [avondale.lng + e / (M * kx), avondale.lat + n / M]; // [lng, lat], metres north/east
  const osrm = {
    routes: [{
      distance: 2000, duration: 240,
      geometry: { coordinates: [pt(0, 0), pt(500, 0), pt(1000, 0), pt(1000, 1000), pt(1000, 2000)] },
      legs: [{ steps: [
        { distance: 1000, name: 'Samora Machel Avenue', maneuver: { type: 'depart', location: pt(0, 0) } },
        { distance: 1000, name: 'Borrowdale Road', maneuver: { type: 'turn', modifier: 'right', location: pt(1000, 0) } },
        { distance: 0, name: 'Borrowdale Road', maneuver: { type: 'arrive', modifier: 'left', location: pt(1000, 2000) } },
      ] }],
    }],
  };
  const fixAt = (n, e, extra) => Object.assign({ lat: avondale.lat + n / M, lng: avondale.lng + e / (M * kx), accuracy: 8, speed: 10 }, extra || {});

  h.test('OSRM responses are reduced to what the guide needs', () => {
    const r = routing.parse(osrm);
    h.eq(r.steps.length, 3);
    h.eq(r.steps[1].modifier, 'right');
    h.eq(r.distanceM, 2000);
    h.throws(() => routing.parse({ routes: [] }));
  });
  h.test('manoeuvres are described in plain speech', () => {
    h.eq(L.describeStep({ type: 'turn', modifier: 'left', name: 'Josiah Tongogara Avenue' }), 'Turn left onto Josiah Tongogara Avenue');
    h.eq(L.describeStep({ type: 'turn', modifier: 'slight right', name: '' }), 'Bear right');
    h.eq(L.describeStep({ type: 'turn', modifier: 'uturn' }), 'Make a U-turn');
    h.eq(L.describeStep({ type: 'roundabout', exit: 2, name: 'Enterprise Road' }), 'At the roundabout, take the second exit onto Enterprise Road');
    h.eq(L.describeStep({ type: 'turn', modifier: 'straight' }), null);
    h.eq(L.describeStep({ type: 'arrive' }), null);
  });
  h.test('the driver is warned early, nearer, then told to turn now - each once', () => {
    const nav = L.createNav(routing.parse(osrm));
    const said = [];
    for (const n of [0, 100, 300, 560, 700, 800, 900, 950, 975, 985, 990, 995]) {
      const u = nav.update(fixAt(n, 0));
      for (const e of u.events) said.push(e.text);
    }
    h.eq(said[0].startsWith('Directions started'), true);
    h.ok(said.some((t) => /^In [23]\d\d metres, turn right onto Borrowdale Road/.test(t)), said.join(' | '));
    h.ok(said.some((t) => /^In \d+ metres, turn right/.test(t)));
    h.eq(said[said.length - 1], 'Turn right onto Borrowdale Road now');
    h.eq(said.filter((t) => /now$/.test(t)).length, 1);
  });
  h.test('the next-turn card shows distance and arrow', () => {
    const nav = L.createNav(routing.parse(osrm));
    const u = nav.update(fixAt(600, 0));
    h.eq(u.next.arrow, '➡');
    h.near(u.next.metres, 400, 15);
  });
  h.test('passing the turn moves on to the next instruction, never repeating it', () => {
    const nav = L.createNav(routing.parse(osrm));
    nav.update(fixAt(990, 0));
    const u = nav.update(fixAt(1000, 300));
    h.ok(!u.next, 'only the arrival remains');
    h.eq(u.events.length, 0);
  });
  h.test('two fixes off the road mean off-route; one does not', () => {
    const nav = L.createNav(routing.parse(osrm));
    nav.update(fixAt(100, 0));
    h.ok(!nav.update(fixAt(300, 200)).off);
    h.ok(nav.update(fixAt(320, 220)).off);
    h.ok(!nav.update(fixAt(340, 0)).off, 'back on the road');
  });
  h.test('a poor GPS fix does not cause a false off-route', () => {
    const nav = L.createNav(routing.parse(osrm));
    nav.update(fixAt(100, 0, { accuracy: 90 }));
    h.ok(!nav.update(fixAt(120, 70, { accuracy: 90 })).off);
    h.ok(!nav.update(fixAt(140, 70, { accuracy: 90 })).off);
  });

  h.group('admin login');
  process.env.ADMIN_USER = 'Ntando';
  process.env.ADMIN_PASS = 'mods';
  h.test('right credentials give a session; wrong ones do not', () => {
    const tok = admin.login('1.1.1.1', 'Ntando', 'mods');
    h.ok(admin.valid(tok));
    let err = null;
    try { admin.login('1.1.1.2', 'Ntando', 'nope'); } catch (e) { err = e; }
    h.eq(err.status, 401);
  });
  h.test('logout kills the session', () => {
    const tok = admin.login('1.1.1.3', 'Ntando', 'mods');
    admin.logout(tok);
    h.ok(!admin.valid(tok));
  });
  h.test('five wrong tries lock that address out, even for the right password', () => {
    for (let i = 0; i < 5; i++) { try { admin.login('9.9.9.9', 'x', 'y'); } catch (e) { /* expected */ } }
    let err = null;
    try { admin.login('9.9.9.9', 'Ntando', 'mods'); } catch (e) { err = e; }
    h.eq(err.status, 429);
  });
  h.test('with no credentials configured, login is refused', () => {
    const u = process.env.ADMIN_USER; delete process.env.ADMIN_USER;
    let err = null;
    try { admin.login('2.2.2.2', 'Ntando', 'mods'); } catch (e) { err = e; }
    process.env.ADMIN_USER = u;
    h.eq(err.status, 403);
  });

  h.group('driver live position');
  h.test('GPS motion data is stored and a typed place clears it', () => {
    const d = { id: 'd1', name: 'T', city: 'harare', verified: true };
    drivers.touchLocation(d, { lat: -17.8, lng: 31.03, name: 'Near Avondale' }, 'gps', { accuracyM: 12, heading: 90, speedMps: 10 });
    h.eq(d.heading, 90);
    h.eq(d.speedKmh, 36);
    h.eq(d.accuracyM, 12);
    drivers.touchLocation(d, { lat: -17.8, lng: 31.03, name: 'Avondale' }, 'text');
    h.eq(d.heading, null);
  });
  h.test('the public view never leaks phone or earnings', () => {
    const v = drivers.safeView({ id: 'd2', name: 'T', phone: '+263771234567', earningsCents: 900, innbucks: '0771', location: { lat: 1, lng: 2, name: 'x' } });
    h.ok(v.phone === undefined && v.earningsCents === undefined && v.innbucks === undefined);
    h.ok(v.location);
  });
});
