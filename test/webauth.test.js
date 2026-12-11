/**
 * Famba - WhatsApp-verified web access and the join links.
 */
'use strict';

const h = require('./harness');
h.sandbox('webauth');
process.env.WHATSAPP_NUMBER = '+263 77 123 4500';

const db = require('../lib/store');
const drivers = require('../lib/drivers');
const webauth = require('../lib/webauth');
const join = require('../lib/join');
const conv = require('../lib/conversation');

async function atest(name, fn) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  h.test(name, () => { if (err) throw err; });
}
async function say(phone, text) {
  return [h.texts(await conv.handle({ from: phone, type: 'text', text, at: Date.now() }))];
}

const good = { name: 'Tapiwa Moyo', phone: '0771550001', vehicle: 'Toyota Aqua', plate: 'AEB 1234', city: 'harare', place: 'Avondale' };

h.run('Famba WhatsApp web access', async () => {
  h.group('join links');

  h.test('the wa.me link opens a chat with "driver" typed', () => {
    h.ok(join.configured());
    h.eq(join.link('driver'), 'https://wa.me/263771234500?text=driver');
  });

  await atest('a QR code is generated for the driver link', async () => {
    const svg = await join.qrSvg('driver');
    h.ok(svg.startsWith('<svg'));
  });

  h.group('login codes');

  h.test('a code works once and only for its own number', () => {
    const code = webauth.issue('+263771550002', '1.1.1.1');
    h.ok(/^\d{6}$/.test(code));
    h.ok(!webauth.check('+263771550003', code));
    h.ok(webauth.check('+263771550002', code));
    h.ok(!webauth.check('+263771550002', code));
  });

  h.test('five wrong guesses kill the code', () => {
    const code = webauth.issue('+263771550004', '1.1.1.2');
    for (let i = 0; i < 5; i++) webauth.check('+263771550004', '000000');
    h.ok(!webauth.check('+263771550004', code));
  });

  h.test('code requests are rate limited per number', () => {
    for (let i = 0; i < 3; i++) webauth.issue('+263771550005', null);
    h.throws(() => webauth.issue('+263771550005', null));
  });

  h.test('a proof is single use and tied to its number', () => {
    const p = webauth.makeProof('+263771550006');
    h.ok(!webauth.consumeProof('+263771550007', p));
    h.ok(webauth.consumeProof('+263771550006', p));
    h.ok(!webauth.consumeProof('+263771550006', p));
  });

  h.group('driver accounts');

  h.test('a driver can register without a PIN', () => {
    const d = drivers.register(good);
    h.ok(d.token);
    h.eq(d.pinHash, '');
  });

  h.test('a registered number cannot be taken over by registering again', () => {
    h.throws(() => drivers.register({ ...good, name: 'Evil Person' }));
  });

  h.test('a driver with no token is no longer let in', () => {
    const d = drivers.byPhone('+263771550001');
    d.token = undefined;
    h.ok(!drivers.authorized(d, ''));
    h.ok(!drivers.authorized(d, undefined));
    drivers.openWebSession(d);
    h.ok(drivers.authorized(d, d.token));
    h.ok(!drivers.authorized(d, 'wrong'));
  });

  h.group('"web" in WhatsApp');

  await atest('a registered driver gets a login code that then works', async () => {
    const out = await say('+263771550001', 'web');
    const m = /\b(\d{6})\b/.exec(out.join(' '));
    h.ok(m);
    h.ok(webauth.check('+263771550001', m[1]));
  });

  await atest('someone who is not a driver does not get a code', async () => {
    const out = await say('+263771550099', 'web');
    h.ok(!/\b\d{6}\b/.test(out.join(' ')));
  });
});
