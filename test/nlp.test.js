/**
 * Famba — language tests.
 *
 * The bot has to understand a Harare passenger who types in Shona, a Bulawayo
 * driver who types in Ndebele, and a tourist who types English with a typo —
 * on the same phone number, in the same chat. These tests are the contract.
 */
'use strict';

const h = require('./harness');
h.sandbox('nlp');

const nlp = require('../lib/nlp');

const asPassenger = (text, state) => nlp.understand(text, { role: 'passenger', state: state || 'idle', city: 'harare' });
const asDriver = (text, state) => nlp.understand(text, { role: 'driver', state: state || 'driver_idle', city: 'harare' });

h.run('nlp — language', async () => {
  h.group('greetings and small talk');

  h.test('English greeting', () => {
    h.eq(asPassenger('hi').intent, 'greeting');
    h.eq(asPassenger('Hello there').intent, 'greeting');
  });

  h.test('Shona greeting', () => {
    h.eq(asPassenger('mhoro').intent, 'greeting');
    h.eq(asPassenger('mangwanani').intent, 'greeting');
  });

  h.test('Ndebele greeting', () => {
    h.eq(asPassenger('sawubona').intent, 'greeting');
  });

  h.test('thanks is its own intent, not a request', () => {
    h.eq(asPassenger('thank you').intent, 'thanks');
    h.eq(asPassenger('ndatenda').intent, 'thanks');
  });

  h.group('route extraction — English');

  h.test('"Avondale to Eastgate"', () => {
    const u = asPassenger('Avondale to Eastgate');
    h.eq(u.intent, 'passenger_request');
    h.has(u.entities.route.pickupText, 'avondale');
    h.has(u.entities.route.dropoffText, 'eastgate');
  });

  h.test('"from Avondale to Eastgate"', () => {
    const u = asPassenger('from Avondale to Eastgate');
    h.has(u.entities.route.pickupText, 'avondale');
    h.has(u.entities.route.dropoffText, 'eastgate');
  });

  h.test('"pick me up at Joina City, going to Borrowdale"', () => {
    const u = asPassenger('pick me up at Joina City, going to Borrowdale');
    h.has(u.entities.route.pickupText, 'joina');
    h.has(u.entities.route.dropoffText, 'borrowdale');
  });

  h.test('"take me to Borrowdale" leaves the pickup empty for the bot to ask', () => {
    const u = asPassenger('take me to Borrowdale');
    h.eq(u.intent, 'passenger_request');
    h.eq(u.entities.route.pickupText, '');
    h.has(u.entities.route.dropoffText, 'borrowdale');
  });

  h.test('"take me" is never mistaken for a place name', () => {
    const u = asPassenger('take me to Borrowdale');
    h.lacks(u.entities.route.pickupText, 'take');
  });

  h.test('the word "to" inside another word does not split the route', () => {
    const u = asPassenger('tomato');
    h.ok(!u.entities.route.dropoffText, 'matched "to" inside "tomato"');
  });

  h.group('route extraction — Shona and Ndebele');

  h.test('"ndiri kuAvondale, ndoda kuenda Eastgate"', () => {
    const u = asPassenger('ndiri kuAvondale, ndoda kuenda Eastgate');
    h.eq(u.intent, 'passenger_request');
    h.has(u.entities.route.pickupText, 'avondale');
    h.has(u.entities.route.dropoffText, 'eastgate');
  });

  h.test('locative prefixes are grammar, not part of the place name', () => {
    const u = asPassenger('ndiri kuAvondale, ndoda kuenda Eastgate');
    h.lacks(u.entities.route.pickupText, 'ku');
    h.lacks(u.entities.route.dropoffText, 'ku');
  });

  h.test('"ndinobva kuGlen View ndoda kuenda Mbare"', () => {
    const u = asPassenger('ndinobva kuGlen View ndoda kuenda Mbare');
    h.has(u.entities.route.pickupText, 'glen');
    h.has(u.entities.route.dropoffText, 'mbare');
  });

  h.test('Ndebele: "ngiseBelvedere, ngifuna ukuya Eastgate"', () => {
    const u = asPassenger('ngiseBelvedere, ngifuna ukuya Eastgate');
    h.has(u.entities.route.pickupText, 'belvedere');
    h.has(u.entities.route.dropoffText, 'eastgate');
  });

  h.test('"kwa" and "pa" prefixes are stripped too', () => {
    const u = asPassenger('ndiri paJoina City, ndoda kuenda kwaBorrowdale');
    h.has(u.entities.route.pickupText, 'joina');
    h.has(u.entities.route.dropoffText, 'borrowdale');
    h.lacks(u.entities.route.dropoffText, 'kwa');
  });

  h.test('trailing politeness is stripped from the destination', () => {
    const u = asPassenger('Avondale to Eastgate please');
    h.lacks(u.entities.route.dropoffText, 'please');
    h.has(u.entities.route.dropoffText, 'eastgate');
  });

  h.group('fares');

  h.test('plain numbers are fares', () => {
    h.eq(nlp.parseFare('5'), 5);
    h.eq(nlp.parseFare('5.50'), 5.5);
    h.eq(nlp.parseFare('$7'), 7);
    h.eq(nlp.parseFare('usd 4'), 4);
  });

  h.test('dollar words and ZiG are both understood', () => {
    h.eq(nlp.parseFare('5 dollars'), 5);
    h.eq(nlp.parseFare('$6.50'), 6.5);
    /* ZiG is quoted in the hundreds for the same trip, so the parser converts
     * it to USD instead of reading "100" as a hundred dollars. */
    h.near(nlp.parseFare('zig 100'), 3.77, 0.02);
    h.near(nlp.parseFare('100 zig'), 3.77, 0.02);
  });

  h.test('absurd numbers are rejected', () => {
    h.eq(nlp.parseFare('0'), null);
    h.eq(nlp.parseFare('99999'), null);
    h.eq(nlp.parseFare('hello'), null);
  });

  h.group('passenger intents');

  h.test('cancel', () => {
    h.eq(asPassenger('cancel').intent, 'passenger_cancel');
    h.eq(asPassenger('cancel my ride').intent, 'passenger_cancel');
    h.eq(asPassenger('ndoda kucancela').intent, 'passenger_cancel');
  });

  h.test('status', () => {
    h.eq(asPassenger('status').intent, 'status');
    h.eq(asPassenger('where is my driver').intent, 'status');
  });

  h.test('help', () => {
    h.eq(asPassenger('help').intent, 'help');
    h.eq(asPassenger('what can you do').intent, 'help');
  });

  h.group('driver intents');

  h.test('a bare "1" from a driver holding an offer is an ACCEPT, not a $1 bid', () => {
    const u = asDriver('1', 'offered');
    h.eq(u.intent, 'driver_accept');
  });

  h.test('"accept" and "yes" also accept', () => {
    h.eq(asDriver('accept', 'offered').intent, 'driver_accept');
    h.eq(asDriver('yes', 'offered').intent, 'driver_accept');
  });

  h.test('a number with a currency marker is a counter-offer', () => {
    const u = asDriver('$6.50', 'offered');
    h.eq(u.intent, 'driver_counter');
    h.eq(u.entities.fare, 6.5);
  });

  h.test('a bare number above 1 is a counter-offer', () => {
    const u = asDriver('7', 'offered');
    h.eq(u.intent, 'driver_counter');
    h.eq(u.entities.fare, 7);
  });

  h.test('arrived, in English and Shona', () => {
    h.eq(asDriver('arrived', 'driver_accepted').intent, 'driver_arrived');
    h.eq(asDriver('ndasvika', 'driver_accepted').intent, 'driver_arrived');
    h.eq(asDriver('ngifikile', 'driver_accepted').intent, 'driver_arrived');
  });

  h.test('start trip only counts once the driver has accepted', () => {
    h.eq(asDriver('start', 'driver_accepted').intent, 'driver_start');
    h.eq(asDriver('ndatora', 'driver_arrived').intent, 'driver_start');
  });

  h.test('complete trip', () => {
    h.eq(asDriver('done', 'driver_started').intent, 'driver_done');
    h.eq(asDriver('ndapedza', 'driver_started').intent, 'driver_done');
  });

  h.test('online and offline', () => {
    h.eq(asDriver('offline').intent, 'driver_offline');
    h.eq(asDriver('online').intent, 'driver_online');
  });

  h.test('"driver" from a passenger starts onboarding', () => {
    h.eq(asPassenger('driver').intent, 'driver_signup');
    h.eq(asPassenger('I want to drive').intent, 'driver_signup');
  });

  /* "driver" from someone who already drives for us is a request for their
   * dashboard, not a new profile. The intent is the same; the conversation
   * layer branches on `verified` and answers "Welcome back". What must never
   * happen is the intent disappearing into "unknown". */
  h.test('"driver" from a registered driver still resolves to the driver flow', () => {
    h.eq(asDriver('driver', 'driver_idle').intent, 'driver_signup');
    h.eq(asDriver('driver', 'offered').intent, 'driver_signup');
  });

  h.group('phone numbers');

  h.test('local Zimbabwean numbers normalise to +263', () => {
    h.eq(nlp.normalizePhone('0771234567'), '+263771234567');
    h.eq(nlp.normalizePhone('077 123 4567'), '+263771234567');
    h.eq(nlp.normalizePhone('+263 77 123 4567'), '+263771234567');
    h.eq(nlp.normalizePhone('263771234567'), '+263771234567');
  });

  h.test('a number buried in a sentence is found', () => {
    h.eq(nlp.parsePhone('my number is 0771234567'), '+263771234567');
  });

  h.test('nonsense is not turned into a phone number', () => {
    h.eq(nlp.parsePhone('I live at number 12'), null);
    h.eq(nlp.parsePhone('12345'), null);
  });

  h.group('robustness');

  h.test('empty and whitespace input never throws', () => {
    for (const t of ['', '   ', null, undefined]) {
      const u = nlp.understand(t, { role: 'passenger', state: 'idle' });
      h.ok(u && typeof u.intent === 'string');
    }
  });

  h.test('emoji-only input is handled', () => {
    const u = asPassenger('\ud83d\ude97\ud83d\udccd');
    h.ok(u && typeof u.intent === 'string');
  });

  h.test('a very long message does not hang the matcher', () => {
    const long = 'Avondale to Eastgate '.repeat(80);
    const started = Date.now();
    const u = asPassenger(long);
    h.ok(Date.now() - started < 500, 'matcher took too long');
    h.eq(u.intent, 'passenger_request');
  });

  h.test('every intent returned is a known intent', () => {
    const samples = ['hi', 'Avondale to Eastgate', '5', 'cancel', 'status', 'help', 'driver', 'offline', 'arrived'];
    for (const s of samples) {
      const u = asPassenger(s);
      h.ok(nlp.INTENTS.indexOf(u.intent) >= 0, 'unknown intent string: ' + u.intent);
    }
  });
});
