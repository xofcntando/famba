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

h.run('drivers — registration & InnBucks fee', async () => {
  h.group('no fake drivers');
  h.test('a fresh database has zero drivers', () => {
    h.eq(drivers.all().length, 0);
  });
  h.test('platform fee is 20% and paid to the InnBucks number', () => {
    h.eq(db.data.settings.commissionPct, 20);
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

  h.group('20% fee');
  h.test('each completed trip adds 20% to what the driver owes the platform', () => {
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
    h.eq(done.commissionCents, 200);
    h.eq(done.driverPayoutCents, 800);
    h.eq(d.feeOwedCents, 200);
  });
  h.test('a driver who owes too much cannot go online until paid', () => {
    const d = drivers.all()[0];
    d.feeOwedCents = 1100;
    h.throws(() => drivers.setOnline(d, true));
    h.ok(!drivers.isAvailable(d));
  });
  h.test('payment must be confirmed by the platform before the balance drops', () => {
    const d = drivers.all()[0];
    const p = drivers.reportPayment(d, 'IB123456', 1100);
    h.eq(d.feeOwedCents, 1100);
    drivers.confirmPayment(p.id);
    h.eq(d.feeOwedCents, 0);
    h.throws(() => drivers.confirmPayment(p.id));
    h.throws(() => drivers.reportPayment(d, 'ib123456', 100), 'duplicate reference');
  });
});
