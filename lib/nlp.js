/**
 * Famba — the language layer.
 *
 * This is the part that makes WhatsApp a viable app. It reads a message the way
 * a Harare dispatcher would: intent first, then the pieces (where from, where
 * to, how much), then it resolves places against the gazetteer.
 *
 * It is deliberately rule-based rather than a model call:
 *   - a reply must come back in well under a second, on a $40 Android phone;
 *   - it must work when the user has no data left for anything but WhatsApp;
 *   - a fare bot that hallucinates a price is worse than one that says "sorry?".
 * An LLM can be layered on top later for the long tail; the deterministic path
 * has to be correct on its own.
 *
 * Shona and Ndebele are first-class: "ndoda kuenda", "ndiri ku", "ngifuna ukuya",
 * "ngise", "mangwanani", "sawubona", "ndapota", "ngicela".
 */
'use strict';

const geo = require('./geo');

/* ------------------------------------------------------------ vocabulary */

const GREETINGS = [
  'hi', 'hello', 'hey', 'hie', 'howzit', 'yo', 'mhoro', 'mhoroi', 'mangwanani',
  'masikati', 'manheru', 'sawubona', 'salibonani', 'ndeipi', 'zviri sei', 'zvirisei',
  'kunzima', 'good morning', 'good afternoon', 'good evening', 'start', 'menu',
];

const THANKS = ['thanks', 'thank you', 'tenda', 'ndatenda', 'tatenda', 'ngiyabonga', 'siyabonga', 'cheers', 'ta'];

const CANCEL_WORDS = ['cancel', 'stop', 'cancel ride', 'cancel trip', 'cancel my ride', 'khanzela', 'kanzela', 'kucancela', 'cancela', 'khansele', 'regai', 'yeka', 'susa'];

const ACCEPT_WORDS = ['yes', 'yep', 'yeah', 'ok', 'okay', 'sure', 'confirm', 'accept', 'take', 'deal', 'hongu', 'yebo', 'ewa', 'go', 'book', 'book it'];

const NO_WORDS = ['no', 'nope', 'nah', 'kwete', 'cha', 'hayi', 'not now'];

const HELP_WORDS = ['help', 'how does this work', 'how it works', 'how do i', 'what can you do', 'what do you do', 'instructions', 'guide', 'options', 'rubatsiro', 'usizo', 'ngicela usizo'];

const STATUS_WORDS = ['status', 'where is my driver', 'where is the driver', 'how far', 'track', 'tracking', 'eta', 'where are you'];

const DRIVER_WORDS = ['driver', 'i am a driver', 'become a driver', 'drive with', 'i want to drive', 'want to drive', 'drive for famba', 'earn with my car', 'register as driver', 'sign up driver', 'ndaida kuita driver', 'ngifuna ukuba umshayeli', 'driver signup'];

const ONLINE_WORDS = ['online', 'go online', 'available', 'i am available', 'start work', 'im online', "i'm online"];
const OFFLINE_WORDS = ['offline', 'go offline', 'stop work', 'unavailable', 'end shift'];

const ARRIVED_WORDS = ['arrived', 'i have arrived', 'im here', "i'm here", 'at pickup', 'ndasvika', 'ngifikile'];
const START_WORDS = ['start', 'started', 'start trip', 'begin', 'picked up', 'on board', 'ndatora', 'ngithathile'];
const DONE_WORDS = ['done', 'complete', 'completed', 'finish', 'finished', 'drop off', 'dropped', 'end trip', 'ndapedza', 'ngiqedile'];

const LOCATION_WORDS = ['my location', 'current location', 'share location', 'send location', 'location', 'here', 'where i am', 'pin'];

/* --------------------------------------------------------------- helpers */

function norm(s) {
  return geo.norm(s);
}

function hasAny(text, list) {
  const t = ' ' + norm(text) + ' ';
  for (const w of list) {
    const n = norm(w);
    if (!n) continue;
    if (t.includes(' ' + n + ' ')) return w;
  }
  return null;
}

function startsWithAny(text, list) {
  const t = norm(text);
  for (const w of list) {
    const n = norm(w);
    if (n && (t === n || t.startsWith(n + ' '))) return w;
  }
  return null;
}

/* ------------------------------------------------------------- fare parse */

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, fifty: 50,
  imwe: 1, mbiri: 2, nhatu: 3, ina: 4, shanu: 5, tanhatu: 6, nomwe: 7, sere: 8, pfumbamwe: 9, gumi: 10,
  kunye: 1, kubili: 2, kuthathu: 3, kune: 4, kuhlanu: 5,
};

/** A fare has to be a number a human would actually hand over in Harare. */
const FARE_MIN = 0.5;
const FARE_MAX = 500;

function saneFare(n) {
  if (typeof n !== 'number' || !isFinite(n)) return null;
  if (n < FARE_MIN || n > FARE_MAX) return null;
  return round2(n);
}

/** Pull a fare out of "$4", "4 usd", "four dollars", "4.50", "R4", "4 bond". */
function parseFare(text) {
  const t = String(text || '').toLowerCase();

  // Explicit currency marker first: $4, usd 4, 4 usd, 4 dollars, R4
  let m = /(?:\$|usd|us\$|r\$?)\s*(\d{1,3}(?:[.,]\d{1,2})?)/i.exec(t);
  if (m) return saneFare(parseFloat(m[1].replace(',', '.')));
  m = /(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:usd|dollars?|bucks?|bond|madollars?|rand)\b/i.exec(t);
  if (m) return saneFare(parseFloat(m[1].replace(',', '.')));

  /* ZiG is quoted in the hundreds for the same trip, so it must be converted
   * rather than read as dollars -- "100 zig" is about $3.77, not $100. */
  m = /(\d{1,6}(?:[.,]\d{1,2})?)\s*(?:zig|zwg|zimdollars?|zim\s*dollars?)\b/i.exec(t);
  if (m) return saneFare(parseFloat(m[1].replace(',', '.')) / ZIG_RATE);
  m = /(?:zig|zwg|zimdollars?)\s*(\d{1,6}(?:[.,]\d{1,2})?)/i.exec(t);
  if (m) return saneFare(parseFloat(m[1].replace(',', '.')) / ZIG_RATE);

  // "four dollars"
  for (const [word, val] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}\\b\\s*(?:dollars?|usd|bucks?)`, 'i').test(t)) return saneFare(val);
  }

  // A bare number is only a fare when the message is short and money-ish.
  const bare = /^\s*\$?\s*(\d{1,3}(?:[.,]\d{1,2})?)\s*$/.exec(t);
  if (bare) return saneFare(parseFloat(bare[1].replace(',', '.')));

  return null;
}

/* ZiG per USD. Kept here as well as in geo so the parser can convert without
 * a settings lookup on the hot path; the store's rate wins at quote time. */
const ZIG_RATE = 26.5;

function round2(n) {
  return Math.round(n * 100) / 100;
}

/* ------------------------------------------------------- location parse */

/**
 * Split a message into pickup and dropoff.
 * Handles the patterns people actually use:
 *   "from Avondale to Eastgate"
 *   "Avondale to Eastgate"
 *   "ndiri kuAvondale ndoda kuenda Eastgate"
 *   "pick me at Sam Levy, going to Joina City"
 *   "take me to Borrowdale"          (pickup = shared location)
 *   "to Eastgate"                    (pickup = shared location)
 */
function parseRoute(text) {
  const raw = String(text || '');
  const t = ' ' + raw.toLowerCase().replace(/[’']/g, "'") + ' ';

  // Shona and Ndebele attach the locative to the noun ("kuAvondale", "paJoina"),
  // so Bantu prefixes must tolerate a zero-width separator. English keywords
  // keep a mandatory space so "to" inside "tomato" never starts a route.
  const BANTU_FROM = ['ndiri\\s*ku', 'ndiri\\s*pa', 'ndinobva\\s*ku', 'ndobva\\s*ku', 'ngise', 'ngiphuma', 'ngisuka'];
  const BANTU_TO = ['ndoda\\s*kuenda', 'ndoda\\s*kuya', 'ndinoda\\s*kuenda', 'kuenda', 'kuya', 'ngifuna\\s*ukuya', 'ngiya\\s*ku'];
  const ENG_FROM = ['from', 'pick me (?:up )?(?:at|from)', 'pickup (?:at|from)', 'collect me (?:at|from)', 'i am at', 'im at', "i'm at", 'am at', 'at'];
  const ENG_TO = ['to', 'going to', 'towards', 'heading to', 'drop\\s*(?:me\\s*)?(?:at|off\\s*at)', 'dropoff\\s*(?:at)?', 'destination', 'take me to', 'drive me to'];
  const TO_LOOKAHEAD = ['to', 'going to', 'ndoda\\s*kuenda', 'ndoda\\s*kuya', 'ndinoda\\s*kuenda', 'kuenda', 'kuya', 'ngifuna\\s*ukuya', 'ngiya', 'towards', 'heading to', 'drop', 'dropoff', 'destination'];

  const fromAlts = BANTU_FROM.map((a) => `${a}\\s*`).concat(ENG_FROM.map((a) => `${a}\\s+`)).join('|');
  const toAlts = BANTU_TO.map((a) => `${a}\\s*`).concat(ENG_TO.map((a) => `${a}\\s+`)).join('|');

  const FROM_PAT = new RegExp(
    `(?:^|[\\s,])(${fromAlts})(.+?)(?=[\\s,]+(?:${TO_LOOKAHEAD.join('|')})\\b|$)`, 'i',
  );
  const TO_PAT = new RegExp(`(?:^|[\\s,])(?:${toAlts})(.+)$`, 'i');

  const fromM = FROM_PAT.exec(t);
  const toM = TO_PAT.exec(t);

  let pickupText = fromM ? fromM[2].trim() : '';
  let dropoffText = toM ? toM[1].trim() : '';

  // "A to B" with no keywords at all. Guarded by a verb stoplist so that
  // "take me to X" and "ndoda kuenda X" never yield a pickup of "take me".
  const VERB_NOISE = /^(?:take|drive|drop|going|go|i\s+want|i\s+wanna|ndoda|ndinoda|ngifuna|ngiya|kuenda|kuya|please|pls|hi|hello)\b/i;
  if (!pickupText) {
    const simple = /^(.{3,}?)\s*(?:,|\s)\s*(?:to|kuenda|kuya|->|→)\s+(.{3,})$/i.exec(raw.trim());
    if (simple && !VERB_NOISE.test(simple[1].trim())) {
      pickupText = simple[1].trim();
      if (!dropoffText) dropoffText = simple[2].trim();
    }
  }

  // Strip trailing noise from the dropoff ("... please", "... asap")
  dropoffText = dropoffText.replace(/\s+(please|pls|asap|now|urgently|ndapota|ngicela|bro|sir|madam)\s*$/i, '').trim();
  pickupText = pickupText.replace(/\s+(please|pls|ndapota|ngicela)\s*$/i, '').trim();

  // "kuBorrowdale" / "paJoina" / "kwaMbare" → the locative is grammar, not a name.
  const stripLocative = (s) => s.replace(/^(?:ku|pa|kwa)(?=[a-z])/i, '').trim();
  pickupText = stripLocative(pickupText);
  dropoffText = stripLocative(dropoffText);

  return { pickupText, dropoffText };
}

/* ------------------------------------------------------------- intents */

const INTENTS = [
  'driver_signup', 'driver_online', 'driver_offline', 'driver_arrived',
  'driver_start', 'driver_done', 'driver_accept', 'driver_counter',
  'passenger_request', 'passenger_accept_offer', 'passenger_cancel',
  'status', 'help', 'greeting', 'thanks', 'fare_question', 'location_share',
  'unknown',
];

/**
 * Classify a message. Returns { intent, confidence, entities }.
 * `ctx` carries the conversation state so short replies ("yes", "4.50")
 * are read in context rather than in isolation.
 */
function understand(text, ctx) {
  const raw = String(text || '').trim();
  const c = ctx || {};
  const t = norm(raw);

  const entities = {
    fare: parseFare(raw),
    route: parseRoute(raw),
    coords: geo.parseCoords(raw),
    phone: parsePhone(raw),
  };

  // A WhatsApp location pin arrives as coordinates and nothing else.
  if (entities.coords && raw.replace(/[\s,.\-0-9NSEWnsew]/g, '').length === 0) {
    return { intent: 'location_share', confidence: 0.99, entities };
  }

  // Driver lifecycle verbs are checked before generic ones.
  if (hasAny(t, ARRIVED_WORDS) && c.role === 'driver') return { intent: 'driver_arrived', confidence: 0.9, entities };
  if (hasAny(t, DONE_WORDS) && c.role === 'driver') return { intent: 'driver_done', confidence: 0.9, entities };
  if (hasAny(t, START_WORDS) && c.role === 'driver' && /accept|arrived/.test(c.state || '')) return { intent: 'driver_start', confidence: 0.85, entities };
  if (hasAny(t, OFFLINE_WORDS)) return { intent: 'driver_offline', confidence: 0.95, entities };
  if (hasAny(t, ONLINE_WORDS)) return { intent: 'driver_online', confidence: 0.95, entities };
  /* Cancel / status / help are checked before the broad "driver" keyword:
   * "where is my driver" is a status question, not a signup. */
  if (hasAny(t, CANCEL_WORDS)) return { intent: 'passenger_cancel', confidence: 0.9, entities };
  if (hasAny(t, STATUS_WORDS)) return { intent: 'status', confidence: 0.9, entities };
  if (hasAny(t, HELP_WORDS)) return { intent: 'help', confidence: 0.9, entities };
  if (hasAny(t, THANKS)) return { intent: 'thanks', confidence: 0.9, entities };
  if (startsWithAny(t, GREETINGS) && t.split(' ').length <= 3) return { intent: 'greeting', confidence: 0.9, entities };
  /* A registered driver typing "driver" is not signing up again -- that would
   * wipe their profile mid-shift. Onboarding is for people who are not one yet. */
  /* Not gated on role: a driver who types "driver" wants their dashboard, and
   * `handleDriverSignup` has a welcome-back branch for exactly that. Gating it
   * here sent registered drivers to "I didn't quite catch that". */
  if (hasAny(t, DRIVER_WORDS)) return { intent: 'driver_signup', confidence: 0.9, entities };
  if (hasAny(t, LOCATION_WORDS)) return { intent: 'location_share', confidence: 0.7, entities };

  // Driver answering a broadcast: "1" / "accept" means take it at the offered
  // price; anything with an explicit money marker (or a number above 1) is a
  // counter-offer. Order matters — a bare "1" must never read as "$1".
  if (c.role === 'driver' && c.state === 'offered') {
    const explicitMoney = /[$]|\busd\b|\bdollars?\b|\bzig\b/i.test(raw);
    const bareAccept = /^\s*(?:1|accept|accept\s*1|yes|ok|okay)\s*$/i.test(t) || hasAny(t, ACCEPT_WORDS);
    if (bareAccept && !explicitMoney) return { intent: 'driver_accept', confidence: 0.92, entities };
    if (entities.fare != null) return { intent: 'driver_counter', confidence: 0.85, entities };
  }

  // Passenger answering a set of driver offers: "2" or "accept 2"
  if (c.role === 'passenger' && c.state === 'choosing_offer') {
    const pick = /^\s*(?:accept\s*)?(\d{1,2})\s*$/.exec(t);
    if (pick) {
      entities.offerIndex = parseInt(pick[1], 10);
      return { intent: 'passenger_accept_offer', confidence: 0.9, entities };
    }
  }

  // Passenger confirming a quoted fare: "yes", "ok", "$4"
  if (c.role === 'passenger' && (c.state === 'confirm_ride' || c.state === 'awaiting_fare')) {
    if (entities.fare != null) return { intent: 'passenger_request', confidence: 0.85, entities };
    if (hasAny(t, ACCEPT_WORDS)) return { intent: 'passenger_accept_offer', confidence: 0.8, entities };
    if (hasAny(t, NO_WORDS)) return { intent: 'passenger_cancel', confidence: 0.8, entities };
  }

  // Anything with a route or a destination is a ride request.
  const r = entities.route;
  if ((r.pickupText && r.dropoffText) || r.dropoffText) {
    return { intent: 'passenger_request', confidence: 0.88, entities };
  }
  if (r.pickupText && c.state === 'awaiting_dropoff') {
    return { intent: 'passenger_request', confidence: 0.7, entities };
  }

  // A bare place name while we are collecting a pickup/dropoff.
  if (c.state === 'awaiting_pickup' || c.state === 'awaiting_dropoff') {
    const res = geo.resolve(raw, { city: c.city });
    if (res.ok || res.candidates.length) return { intent: 'passenger_request', confidence: 0.7, entities };
  }

  // Fare-only message ("4") with no context
  if (entities.fare != null && t.split(' ').length <= 2) {
    return { intent: 'fare_question', confidence: 0.5, entities };
  }

  return { intent: 'unknown', confidence: 0.2, entities };
}

function parsePhone(text) {
  const m = /(\+?263[\s-]?\d{2}[\s-]?\d{3}[\s-]?\d{4}|0[\s-]?7[1378][\s-]?\d{3}[\s-]?\d{4})/.exec(String(text || ''));
  if (!m) return null;
  return normalizePhone(m[1]);
}

/** Zimbabwe numbers: 0771234567 -> +263771234567 */
function normalizePhone(p) {
  let d = String(p || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+263')) d = d.slice(4);
  else if (d.startsWith('263')) d = d.slice(3);
  else if (d.startsWith('0')) d = d.slice(1);
  if (!/^7[1378]\d{7}$/.test(d)) return null;
  return '+263' + d;
}

/** True when the message contains no recognisable place at all. */
function hasPlace(text, city) {
  const r = parseRoute(text);
  const a = r.pickupText ? geo.resolve(r.pickupText, { city }) : { ok: false };
  const b = r.dropoffText ? geo.resolve(r.dropoffText, { city }) : { ok: false };
  return a.ok || b.ok;
}

module.exports = {
  understand, parseFare, parseRoute, parsePhone, normalizePhone,
  hasPlace, hasAny, norm, INTENTS,
  GREETINGS, THANKS,
};
