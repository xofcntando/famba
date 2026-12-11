/**
 * Famba — driver licence: issue on KYC approval, public check, revoke/renew,
 * WhatsApp commands, and the privacy of the public view.
 */
'use strict';

const h = require('./harness');
h.sandbox('licence');
process.env.PUBLIC_URL = 'https://famba.test';

const db = require('../lib/store');
const geo = require('../lib/geo');
const drivers = require('../lib/drivers');
const kyc = require('../lib/kyc');
const licence = require('../lib/licence');
const conv = require('../lib/conversation');

async function atest(name, fn) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  h.test(name, () => { if (err) throw err; });
}
async function say(phone, text) {
  return { text: h.texts(await conv.handle({ from: phone, type: 'text', text, at: Date.now() })) };
}
function sentTo(phone) { return db.data.messages.filter((m) => m.direction === 'out' && m.to === phone); }

function mkDriver(id, phone, name, plate, extra) {
  const p = geo.resolve('Avondale').place;
  const d = Object.assign({
    id, phone, name, city: 'harare', vehicle: 'Toyota Wish', plate,
    verified: true, online: false, step: 'done', rating: 4.5, ratingCount: 10, trips: 12, earningsCents: 0,
    idNumber: '63-123456-K-42', token: 'secret-token-value',
    paidUntil: Date.now() + 7 * 86400000,
    location: { lat: p.lat, lng: p.lng, name: p.name, city: 'harare' }, locationAt: Date.now(), joinedAt: Date.now(),
  }, extra || {});
  db.data.drivers.push(d);
  return d;
}

const D1 = mkDriver('drv_lic1', '+263771550001', 'Tapiwa Moyo', 'AEB 4471');
const PAX = '+263772550001';

h.run('Famba driver licence', async () => {
  h.group('numbers');

  h.test('normalise accepts sloppy input', () => {
    h.eq(licence.normalise('fam k7q3 m9xd'), 'FAM-K7Q3-M9XD');
    h.eq(licence.normalise('FAMK7Q3M9XD'), 'FAM-K7Q3-M9XD');
    h.eq(licence.normalise('k7q3-m9xd'), 'FAM-K7Q3-M9XD');
  });
  h.test('normalise rejects things that cannot be licences', () => {
    h.eq(licence.normalise(''), '');
    h.eq(licence.normalise('FAM-1234'), '');
    h.eq(licence.normalise('drop table'), '');
  });

  h.group('issuing');

  h.test('a verified driver can be issued a licence', () => {
    const l = licence.issue(D1, 'test');
    h.ok(/^FAM-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(l.number));
    h.eq(licence.status(D1), 'valid');
    h.ok(l.validUntil > Date.now() + 360 * 86400000);
  });
  h.test('issuing again keeps the same number', () => {
    const n = D1.licence.number;
    h.eq(licence.issue(D1, 'test').number, n);
  });
  h.test('an unverified driver cannot be issued one', () => {
    const d = mkDriver('drv_lic2', '+263771550002', 'No Docs', 'ABC 1', { verified: false });
    let err = null; try { licence.issue(d); } catch (e) { err = e; }
    h.ok(err);
  });
  h.test('a driver verified before licences existed gets one on request', () => {
    const d = mkDriver('drv_lic3', '+263771550003', 'Old Hand', 'OLD 1');
    h.ok(!d.licence);
    h.ok(licence.ensure(d));
    h.eq(licence.status(d), 'valid');
  });

  h.group('KYC approval issues the licence');

  await atest('approving a driver issues a licence and tells them', async () => {
    db.data.settings.kycRequired = true;
    const d = mkDriver('drv_lic4', '+263771550004', 'New Driver', 'NEW 1', { verified: false, kycStatus: 'pending' });
    d.kyc = { idNumber: '63-654321-K-42', docs: { idphoto: 'a', licence: 'b', selfie: 'c', car: 'd' }, submittedAt: Date.now() };
    kyc.approve(d, 'admin');
    h.eq(licence.status(d), 'valid');
    const msg = sentTo(d.phone).map((m) => m.text).join('\n');
    h.has(msg, d.licence.number);
    h.has(msg, 'https://famba.test/l/' + d.licence.number);
  });

  h.group('public view');

  h.test('the public view hides everything private', () => {
    const v = licence.publicView(D1);
    h.eq(v.name, 'Tapiwa M.');
    h.eq(v.plate, 'AEB 4471');
    const json = JSON.stringify(v);
    h.lacks(json, '+263771550001');
    h.lacks(json, '63-123456');
    h.lacks(json, 'secret-token-value');
  });
  h.test('lookup works with sloppy casing and unknown numbers return nothing', () => {
    h.eq(licence.byNumber(D1.licence.number.toLowerCase().replace(/-/g, ' ')).id, D1.id);
    h.eq(licence.byNumber('FAM-ZZZZ-ZZZZ'), null);
  });

  h.group('revoke, suspend, renew');

  h.test('a revoked licence is not valid and blocks going online', () => {
    licence.revoke(D1, 'Complaint upheld', 'admin');
    h.eq(licence.status(D1), 'revoked');
    h.ok(!kyc.ok(D1));
    h.eq(licence.publicView(D1).status, 'revoked');
  });
  h.test('a revoked licence cannot be renewed until reinstated', () => {
    let err = null; try { licence.renew(D1); } catch (e) { err = e; }
    h.ok(err);
    licence.reinstate(D1);
    h.eq(licence.status(D1), 'valid');
    h.ok(kyc.ok(D1));
  });
  h.test('renewing extends from the later of now and the current expiry', () => {
    const before = D1.licence.validUntil;
    licence.renew(D1);
    h.ok(D1.licence.validUntil > before);
    h.eq(D1.licence.renewals, 1);
  });
  h.test('an expired licence shows as expired but only blocks when enforced', () => {
    const d = mkDriver('drv_lic5', '+263771550005', 'Late Renewer', 'LATE 1');
    licence.issue(d);
    d.licence.validUntil = Date.now() - 1000;
    h.eq(licence.status(d), 'expired');
    h.ok(licence.allows(d));
    process.env.LICENCE_ENFORCE_EXPIRY = 'true';
    h.ok(!licence.allows(d));
    delete process.env.LICENCE_ENFORCE_EXPIRY;
  });
  h.test('a rejected driver\'s licence is suspended, not revoked', () => {
    const d = mkDriver('drv_lic6', '+263771550006', 'Rejected', 'REJ 1');
    licence.issue(d);
    d.kycRejected = true;
    h.eq(licence.status(d), 'suspended');
  });

  h.group('WhatsApp');

  await atest('a driver sends "licence" and gets their number and link', async () => {
    const s = conv.session(D1.phone); s.role = 'driver'; s.driverId = D1.id;
    const r = await say(D1.phone, 'licence');
    h.has(r.text, D1.licence.number);
    h.has(r.text, 'https://famba.test/l/');
    h.has(r.text, 'Valid');
  });
  await atest('the American spelling works too', async () => {
    const r = await say(D1.phone, 'license');
    h.has(r.text, D1.licence.number);
  });
  await atest('a passenger can check a licence number', async () => {
    const r = await say(PAX, 'check ' + D1.licence.number);
    h.has(r.text, 'is *valid*');
    h.has(r.text, 'AEB 4471');
    h.lacks(r.text, '+263771550001');
  });
  await atest('an unknown number gets a clear warning', async () => {
    const r = await say(PAX, 'check FAM-ZZZZ-ZZZZ');
    h.has(r.text, 'No Famba licence');
  });
  await atest('the passenger is shown the licence when a driver is confirmed', async () => {
    const ride = { id: 'r1', driverId: D1.id, driverName: D1.name, vehicle: D1.vehicle, plate: D1.plate, passengerPhone: PAX, fareUsd: 5, etaMinutes: 4, code: '1234', driverRating: 4.5 };
    await conv.notifyPassengerAccepted(ride);
    const last = sentTo(PAX).pop();
    h.has(last.text, 'Driver confirmed');
    h.has(last.text, D1.licence.number);
  });
});
