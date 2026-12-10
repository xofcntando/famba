/**
 * Famba — driver KYC: ID number, photo proof, admin approval, gating.
 */
'use strict';

const h = require('./harness');
const dir = h.sandbox('kyc');
process.env.KYC_DIR = require('path').join(dir, 'kyc-files');
process.env.ADMIN_PHONES = '+263770000888';

const db = require('../lib/store');
const geo = require('../lib/geo');
const drivers = require('../lib/drivers');
const kyc = require('../lib/kyc');
const conv = require('../lib/conversation');

db.data.settings.kycRequired = true;

async function atest(name, fn) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  h.test(name, () => { if (err) throw err; });
}
async function say(phone, text, extra) {
  const msg = Object.assign({ from: phone, type: 'text', text, at: Date.now() }, extra || {});
  return { text: h.texts(await conv.handle(msg)) };
}
/** A fake photo: real JPEG magic bytes, padded past the minimum size. */
function jpeg(n) { return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n || 3000, 7)]); }
async function photo(phone) {
  return say(phone, '', { type: 'image', media: { provider: 'sim', base64: jpeg().toString('base64') } });
}
function sentTo(phone) { return db.data.messages.filter((m) => m.direction === 'out' && m.to === phone); }

const DRV = '+263771440001';

h.run('Famba driver KYC', async () => {
  h.group('id number rules');

  h.test('a national ID is normalised', () => {
    h.eq(kyc.parseIdNumber('63 123456 k 42').value, '63-123456-K-42');
    h.eq(kyc.parseIdNumber('63-1234567-K-42').value, '63-1234567-K-42');
  });
  h.test('a passport number is accepted', () => h.eq(kyc.parseIdNumber('fn123456').type, 'passport'));
  h.test('nonsense is refused', () => {
    h.ok(!kyc.parseIdNumber('hello').ok);
    h.ok(!kyc.parseIdNumber('12345').ok);
    h.ok(!kyc.parseIdNumber('').ok);
  });
  h.test('only real images are accepted', () => {
    h.eq(kyc.sniff(jpeg()).mime, 'image/jpeg');
    h.eq(kyc.sniff(Buffer.from('%PDF-1.4 not an image at all')), null);
  });

  h.group('WhatsApp onboarding with KYC');

  await atest('a new driver is asked for documents after the basics', async () => {
    await say(DRV, 'driver');
    await say(DRV, 'Tendai Moyo');
    await say(DRV, 'Toyota Aqua, silver');
    await say(DRV, 'AEB 1234');
    await say(DRV, 'Harare');
    const r = await say(DRV, 'Avondale');
    h.has(r.text, 'verified');
    h.has(r.text, 'national ID number');
    h.lacks(r.text, "You're approved");
  });

  await atest('the driver is not verified or online yet', async () => {
    const d = drivers.byPhone(DRV);
    h.eq(d.verified, false);
    h.ok(!drivers.isAvailable(d));
    h.eq(d.kycStatus, 'incomplete');
  });

  await atest('a bad ID number is refused with an example', async () => {
    const r = await say(DRV, 'my id is lost');
    h.has(r.text, '63-123456-K-42');
  });

  await atest('a good ID number is saved and never lands in the public message log', async () => {
    const r = await say(DRV, '63 123456 k 42');
    h.has(r.text, 'ID number saved');
    h.has(r.text, 'photo of your national ID');
    const logged = db.data.messages.filter((m) => m.direction === 'in' && m.from === DRV).map((m) => m.text).join('|');
    h.lacks(logged, '123456');
  });

  await atest('text where a photo is needed gets a reminder', async () => {
    const r = await say(DRV, 'here it is');
    h.has(r.text, 'need a *photo*');
  });

  await atest('a file that is not a photo is rejected', async () => {
    const r = await say(DRV, '', { type: 'image', media: { provider: 'sim', base64: Buffer.from('%PDF-1.4 ' + 'x'.repeat(2000)).toString('base64') } });
    h.has(r.text, 'JPEG, PNG or WebP');
  });

  await atest('an empty/tiny photo is rejected', async () => {
    const r = await say(DRV, '', { type: 'image', media: { provider: 'sim', base64: jpeg(10).toString('base64') } });
    h.has(r.text, 'too small');
  });

  await atest('four photos walk through id, licence, selfie, car', async () => {
    let r = await photo(DRV);
    h.has(r.text, 'ID photo received');
    h.has(r.text, 'driving licence');
    r = await photo(DRV);
    h.has(r.text, 'Driving licence received');
    h.has(r.text, 'selfie');
    r = await photo(DRV);
    h.has(r.text, 'Selfie received');
    h.has(r.text, 'number plate');
    r = await photo(DRV);
    h.has(r.text, "That's everything");
  });

  await atest('the application is pending and the admin was alerted', async () => {
    const d = drivers.byPhone(DRV);
    h.eq(d.kycStatus, 'pending');
    h.ok(sentTo('+263770000888').some((m) => /KYC to review/.test(m.text)));
    h.eq(kyc.queue('pending').length, 1);
  });

  await atest('files are stored privately and can be read back', async () => {
    const d = drivers.byPhone(DRV);
    for (const k of kyc.KINDS) {
      const img = kyc.readImage(d, k);
      h.ok(img && img.buf.length > 3000, 'missing ' + k);
    }
    h.ok(!process.env.KYC_DIR.includes('public'));
  });

  await atest('a pending driver cannot go online and is told why', async () => {
    const r = await say(DRV, 'online');
    h.has(r.text, 'reviewed');
    h.ok(!drivers.isAvailable(drivers.byPhone(DRV)));
    h.throws(() => drivers.setOnline(drivers.byPhone(DRV), true));
  });

  await atest('the driver cannot be matched while pending', async () => {
    const d = drivers.byPhone(DRV);
    d.online = true; d.locationAt = Date.now();
    h.ok(!drivers.isAvailable(d));
    d.online = false;
  });

  await atest('public views never leak KYC data', async () => {
    const d = drivers.byPhone(DRV);
    const json = JSON.stringify(drivers.safeView(d)) + JSON.stringify(drivers.publicView(d));
    h.lacks(json, '123456');
    h.lacks(json, 'idphoto');
    h.lacks(JSON.stringify(drivers.safeView(d)), 'kycStatus');
  });

  await atest('approval verifies the driver, starts the trial and notifies them', async () => {
    const d = drivers.byPhone(DRV);
    kyc.approve(d, 'admin');
    h.eq(d.kycStatus, 'approved');
    h.eq(d.verified, true);
    h.ok(d.paidUntil > Date.now());
    h.ok(sentTo(DRV).some((m) => /You're verified/.test(m.text)));
    const r = await say(DRV, 'online');
    h.has(r.text, "You're *online*");
    h.ok(drivers.isAvailable(d));
  });

  h.group('rejection and resubmission');

  const D2 = '+263771440002';
  await atest('a second driver submits, then is rejected for one photo', async () => {
    for (const t of ['driver', 'Rudo Chikwanha', 'Honda Fit', 'ACD 5521', 'Harare', 'Borrowdale', '48-234567-A-12']) await say(D2, t);
    for (let i = 0; i < 4; i++) await photo(D2);
    const d = drivers.byPhone(D2);
    h.eq(d.kycStatus, 'pending');
    kyc.reject(d, 'Selfie is too dark', ['selfie'], 'admin');
    h.eq(d.kycStatus, 'rejected');
    h.eq(d.step, 'kyc_selfie');
    h.ok(d.kyc.docs.idphoto && !d.kyc.docs.selfie, 'only the selfie is dropped');
    h.ok(sentTo(D2).some((m) => /Selfie is too dark/.test(m.text)));
  });

  await atest('a rejected driver cannot go online', async () => {
    const r = await say(D2, 'online');
    h.has(r.text, 'not accepted');
  });

  await atest('"kyc" resumes at the missing selfie and resubmits', async () => {
    let r = await say(D2, 'kyc');
    h.has(r.text, 'selfie');
    r = await photo(D2);
    h.has(r.text, "That's everything");
    h.eq(drivers.byPhone(D2).kycStatus, 'pending');
  });

  await atest('the same ID number cannot be used by two drivers', async () => {
    const D3 = '+263771440003';
    for (const t of ['driver', 'Farai Dube', 'Toyota Wish', 'ADE 9911', 'Harare', 'Avondale']) await say(D3, t);
    const r = await say(D3, '63-123456-K-42');
    h.has(r.text, 'already registered');
  });

  h.group('drivers who joined before KYC');

  await atest('an existing verified driver keeps working', async () => {
    const p = geo.resolve('Avondale').place;
    const d = { id: 'drv_legacy1', phone: '+263771440009', name: 'Old Hand', city: 'harare', vehicle: 'Toyota', plate: 'AAA 1111',
      verified: true, online: true, step: 'done', rating: 5, trips: 3, earningsCents: 0, paidUntil: Date.now() + 86400000,
      location: { lat: p.lat, lng: p.lng, name: p.name, city: 'harare' }, locationAt: Date.now() };
    db.data.drivers.push(d);
    h.eq(kyc.status(d), 'legacy');
    h.ok(drivers.isAvailable(d));
  });

  await atest('they can add documents without being switched off', async () => {
    const d = drivers.byId('drv_legacy1');
    const r = await say(d.phone, 'kyc');
    h.has(r.text, 'national ID number');
    h.ok(kyc.ok(d), 'still allowed while submitting');
  });

  await atest('a grandfathered driver whose documents are rejected is blocked', async () => {
    const d = drivers.byId('drv_legacy1');
    d.kyc.idNumber = '12-345678-B-34';
    for (const k of kyc.KINDS) kyc.saveImage(d, k, jpeg());
    kyc.submit(d);
    kyc.reject(d, 'Licence expired', ['licence'], 'admin');
    h.ok(!kyc.ok(d));
  });

  h.group('web registration');

  await atest('a web signup is unverified until approved', async () => {
    const d = drivers.register({
      name: 'Nyasha Bvute', phone: '0772440010', innbucks: '0772440010', vehicle: 'Toyota Axio', plate: 'AGE 4455',
      city: 'harare', place: 'Avondale', pin: '1234',
    });
    h.eq(d.verified, false);
    h.eq(d.kycStatus, 'incomplete');
    h.throws(() => drivers.setOnline(d, true));
  });

  await atest('an unverified web account cannot be hijacked by re-registering', async () => {
    h.throws(() => drivers.register({
      name: 'Evil Person', phone: '0772440010', innbucks: '0772440010', vehicle: 'Car', plate: 'ZZZ 9999',
      city: 'harare', place: 'Avondale', pin: '9999',
    }));
  });

  await atest('approval frees the web driver to go online', async () => {
    const d = drivers.byPhone('+263772440010');
    kyc.setIdNumber(d, '75-111222-C-05');
    for (const k of kyc.KINDS) kyc.saveImage(d, k, jpeg());
    kyc.submit(d);
    kyc.approve(d, 'admin');
    drivers.setOnline(d, true);
    h.ok(d.online);
  });

  await atest('deleting a driver removes their files', async () => {
    const d = drivers.byId('drv_legacy1');
    const folder = require('path').join(process.env.KYC_DIR, d.id);
    h.ok(require('fs').existsSync(folder));
    kyc.purge(d);
    h.ok(!require('fs').existsSync(folder));
  });
});
