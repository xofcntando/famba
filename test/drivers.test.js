/**
 * Famba — real driver registration, InnBucks fee ledger, no demo fleet.
 */
'use strict';

const h = require('./harness');
h.sandbox('drivers');

const db = require('../lib/store');
const geo = require('../lib/geo');
const drivers = require('../lib/drivers');
const rides = require('../lib/rides');

const good = {
  name: 'Tendai Moyo', phone: '0771234567', innbucks: '0771234567', vehicle: 'Toyota Aqua',
  plate: 'AEB 1234', city: 'gweru', place: 'Gweru CBD', pin: '1234',
};

h.run('drivers — registration & InnBucks subscription', async () => {
  h.group('no fake drivers');
  h.test('a fresh database has zero drivers', () => {
    h.eq(drivers.all().length, 0);
  });
  h.test('driver fee is a flat $5/month, no per-trip commission, paid to the InnBucks number', () => {
    h.eq(db.data.settings.commissionPct, 0);
    h.eq(db.data.settings.subscriptionCents, 500);
    h.eq(db.data.settings.subscriptionDays, 30);
    h.eq(db.data.settings.innbucksNumber, '0771629199');
  });

  h.group('registration');
  h.test('a real driver registers in Gweru with their own location', () => {
    const d = drivers.register(good);
    h.eq(d.city, 'gweru');
    h.eq(d.phone, '+263771234567');
    h.ok(d.verified && d.online);
    h.ok(d.location && d.location.city === 'gweru', 'location not in Gweru');
    h.ok(drivers.isAvailable(d));
  });
  h.test('the public view never leaks the PIN or token', () => {
    const v = JSON.stringify(drivers.publicView(drivers.all()[0]));
    h.lacks(v, 'pinHash');
    h.lacks(v, 'token');
  });
  h.test('duplicate registration is refused', () => {
    h.throws(() => drivers.register(good));
  });
  h.test('bad input is refused', () => {
    h.throws(() => drivers.register({ ...good, phone: '12345', plate: 'AEB 1235' }));
    h.throws(() => drivers.register({ ...good, phone: '0772222222', name: 'Madonna' }));
    h.throws(() => drivers.register({ ...good, phone: '0772222222', pin: '12' }));
    h.throws(() => drivers.register({ ...good, phone: '0772222222', city: 'atlantis' }));
    h.throws(() => drivers.register({ ...good, phone: '0772222222', place: 'zzzzqqqq nowhere' }));
  });
  h.test('login needs the right PIN', () => {
    h.throws(() => drivers.login('0771234567', '9999'));
    const d = drivers.login('0771234567', '1234');
    h.ok(d.token);
    h.ok(drivers.authorized(d, d.token));
    h.ok(!drivers.authorized(d, 'nope'));
  });

  h.group('$5/month subscription');
  h.test('a new driver gets the free trial', () => {
    const d = drivers.all()[0];
    h.ok(drivers.subscriptionActive(d));
    const left = drivers.subscriptionDaysLeft(d);
    h.ok(left >= 6 && left <= 7, 'trial should be about 7 days, got ' + left);
  });
  h.test('a completed trip takes no commission and owes nothing', () => {
    const d = drivers.all()[0];
    const a = geo.resolve('Ridgemont', { city: 'gweru' });
    const b = geo.resolve('Gweru CBD', { city: 'gweru' });
    const r = rides.create({ passengerPhone: '+263772000001', pickup: a.place, dropoff: b.place, hour: 12, fareUsd: 10, city: 'gweru', payment: 'innbucks' });
    rides.broadcast(r);
    const offer = rides.acceptOffer(r.id, d.id);
    rides.chooseOffer(r.id, offer.offer.id);
    rides.transition(r.id, 'arrived');
    rides.transition(r.id, 'started');
    const done = rides.transition(r.id, 'completed');
    h.eq(done.commissionCents, 0);
    h.eq(done.driverPayoutCents, 1000);
    h.eq(d.feeOwedCents || 0, 0);
  });
  h.test('an expired subscription keeps the driver offline', () => {
    const d = drivers.all()[0];
    d.paidUntil = Date.now() - 1000;
    h.ok(!drivers.subscriptionActive(d));
    h.eq(drivers.subscriptionDaysLeft(d), 0);
    h.throws(() => drivers.setOnline(d, true));
    h.ok(!drivers.isAvailable(d));
  });
  h.test('a payment under $5 is refused', () => {
    const d = drivers.all()[0];
    h.throws(() => drivers.reportPayment(d, 'IB-LOW', 499));
  });
  h.test('a confirmed $5 payment buys 30 days and the driver can go online', () => {
    const d = drivers.all()[0];
    const p = drivers.reportPayment(d, 'IB123456', 500);
    h.ok(!drivers.subscriptionActive(d), 'must stay expired until the admin confirms');
    drivers.confirmPayment(p.id);
    h.ok(drivers.subscriptionActive(d));
    const left = drivers.subscriptionDaysLeft(d);
    h.ok(left >= 29 && left <= 30, 'expected ~30 days, got ' + left);
    h.throws(() => drivers.confirmPayment(p.id));
    h.throws(() => drivers.reportPayment(d, 'ib123456', 500), 'duplicate reference');
    drivers.setOnline(d, true);
    h.ok(d.online);
  });
  h.test('paying early adds to the remaining time instead of wasting it', () => {
    const d = drivers.all()[0];
    const before = d.paidUntil;
    drivers.confirmPayment(drivers.reportPayment(d, 'IB-EARLY', 500).id);
    h.eq(d.paidUntil - before, 30 * 86400000);
  });
  h.test('$10 buys two months', () => {
    const d = drivers.all()[0];
    const before = d.paidUntil;
    drivers.confirmPayment(drivers.reportPayment(d, 'IB-TWO', 1000).id);
    h.eq(d.paidUntil - before, 60 * 86400000);
  });
});
