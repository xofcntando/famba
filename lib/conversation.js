/**
 * Famba — the conversation engine.
 *
 * This file is the product. Everything else is plumbing. It takes one inbound
 * WhatsApp message and decides what a good dispatcher would say back.
 *
 * Design rules:
 *
 *  - ONE question at a time. A WhatsApp user on a $2 bundle will not answer a
 *    four-part form. Ask for the drop-off, then the price, then confirm.
 *  - NEVER invent a place. If the gazetteer is unsure, offer the candidates and
 *    let the person pick. A wrong pickup is a lost ride and a bad review.
 *  - ALWAYS be interruptible. "cancel", "status", "help" work at any point in
 *    any flow, because people type them mid-conversation.
 *  - The driver never installs anything. Their location arrives as a pin or as
 *    words, and `drivers.touchLocation()` records it either way.
 *
 * Both sides of the marketplace live here: passengers requesting, drivers
 * bidding. They share one session table keyed by phone number.
 */
'use strict';

const db = require('./store');
const geo = require('./geo');
const nlp = require('./nlp');
const drivers = require('./drivers');
const rides = require('./rides');
const wa = require('./whatsapp');
const events = require('./events');
const features = require('./features');
const licence = require('./licence');
const kyc = require('./kyc');
const webauth = require('./webauth');
const reverse = require('./reverse');

/* --------------------------------------------------------------- helpers */

function now() { return Date.now(); }

function fmtUsd(n) {
  const v = Number(n) || 0;
  return '$' + (Math.round(v * 100) / 100).toFixed(2);
}

/* "1 driver" / "3 drivers" -- small thing, but "3 driver(s)" reads like a bug. */
function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function fmtKm(n) {
  return (Math.round(Number(n || 0) * 10) / 10) + ' km';
}

function session(phone) {
  const key = String(phone);
  const s = db.data.sessions;
  if (!s[key]) {
    s[key] = {
      phone: key,
      role: 'unknown',
      state: 'idle',
      city: 'harare',
      draft: {},
      rideId: null,
      driverId: null,
      offerMap: [],
      lastLocation: null,
      updatedAt: now(),
      createdAt: now(),
    };
  }
  return s[key];
}

function saveSession(s) {
  s.updatedAt = now();
  db.save();
}

function setState(s, state) {
  s.state = state;
  s.updatedAt = now();
  db.save();
}

function firstName(name) {
  return String(name || '').trim().split(' ')[0] || '';
}

function greetingName(s) {
  if (s.driverId) {
    const d = drivers.byId(s.driverId);
    if (d && d.name) return firstName(d.name);
  }
  if (s.name) return firstName(s.name);
  return '';
}

/* --------------------------------------------------------------- outbound */

async function say(phone, text, rideId) {
  return wa.send(phone, text, { rideId });
}

/**
 * WhatsApp pins usually arrive nameless ("Your location"). Name them after the
 * real road and suburb so a driver reads "Enterprise Road, Highlands", not a pin.
 */
async function pinName(loc, city) {
  const given = String((loc && loc.name) || '').trim();
  if (given && !/^(?:my |your |shared |current )?location$/i.test(given)) return given;
  return reverse.nameFor({ lat: loc.lat, lng: loc.lng }, city);
}

/* ------------------------------------------------------- place resolution */

/**
 * Turn a fragment of text into a place, or ask a clarifying question.
 * Returns { place } on success or { ask } with the reply to send.
 */
function resolvePlace(text, city) {
  const res = geo.resolve(text, { city });
  if (res.ok) return { place: res.place, confidence: res.confidence, how: res.how };
  if (res.reason === 'ambiguous' && res.candidates.length) {
    return {
      ask: 'I found a few places called that:\n\n' +
        res.candidates.map((c, i) => `*${i + 1}.* ${c.name}`).join('\n') +
        '\n\nReply with the number.',
      candidates: res.candidates,
    };
  }
  return {
    ask: `I couldn't find *${text}* on my map. 🤔\n\n` +
      'Try a suburb, a landmark or a mall — for example _Avondale_, _Sam Levy\'s Village_, _Eastgate_, _Joina City_.\n\n' +
      'Or tap 📎 → *Location* and send your pin.',
  };
}

/* ------------------------------------------------------ passenger: request */

async function handlePassengerRequest(s, msg, u) {
  const city = s.city || 'harare';
  const r = u.entities.route || { pickupText: '', dropoffText: '' };

  /* A bare place name -- "Eastgate" -- is the answer to whichever question we
   * just asked. Without this the bot repeats "where should the driver pick you
   * up?" at someone who just told it, which is the fastest way to lose a user. */
  if (!r.pickupText && !r.dropoffText && msg.type !== 'location' && msg.text) {
    const bare = geo.resolve(msg.text, { city });
    if (bare.ok) {
      if (!s.draft.pickup) r.pickupText = msg.text;
      else if (!s.draft.dropoff) r.dropoffText = msg.text;
    }
  }

  // A location pin in the middle of a request is the pickup.
  if (msg.type === 'location' && msg.location) {
    s.lastLocation = { lat: msg.location.lat, lng: msg.location.lng, name: await pinName(msg.location, city) };
    if (!s.draft.pickup) {
      s.draft.pickup = { ...s.lastLocation, city, kind: 'pin' };
      saveSession(s);
      if (s.draft.dropoff) return finishDraft(s);
      setState(s, 'awaiting_dropoff');
      return say(s.phone, `📍 Got your pin: *${s.lastLocation.name}*\n\nWhere are you going?`);
    }
  }

  // Pickup
  if (r.pickupText) {
    const got = resolvePlace(r.pickupText, city);
    if (got.ask) return say(s.phone, got.ask);
    s.draft.pickup = got.place;
    if (got.confidence < 0.75) {
      s.draft.pickupPending = got.place;
      s.draft.pickup = null;
      setState(s, 'confirm_pickup');
      return say(s.phone, `Just to be sure — pickup at *${got.place.name}*? Reply *yes* or type the place again.`);
    }
  }

  // Drop-off
  if (r.dropoffText) {
    const got = resolvePlace(r.dropoffText, city);
    if (got.ask) return say(s.phone, got.ask);
    s.draft.dropoff = got.place;
  }

  // Pickup from the last shared pin
  if (!s.draft.pickup && s.lastLocation) {
    s.draft.pickup = { ...s.lastLocation, city, kind: 'pin' };
  }

  saveSession(s);

  if (!s.draft.pickup) {
    setState(s, 'awaiting_pickup');
    return say(s.phone,
      'Where should the driver pick you up? 🚗\n\n' +
      'Send a 📍 *location pin*, or type a place — e.g. _Avondale_, _Sam Levy\'s Village_, _Joina City_.');
  }
  if (!s.draft.dropoff) {
    setState(s, 'awaiting_dropoff');
    return say(s.phone, `Pickup: *${s.draft.pickup.name}* ✅\n\nWhere are you going?`);
  }
  return finishDraft(s);
}

/** Both ends known: quote a fare and ask the passenger to name theirs. */
async function finishDraft(s) {
  const p = s.draft.pickup;
  const d = s.draft.dropoff;
  if (!p || !d) {
    setState(s, 'awaiting_dropoff');
    return say(s.phone, 'Where are you going?');
  }
  const q = geo.quote(p, d);
  s.draft.quote = q;
  setState(s, 'confirm_ride');

  const zig = geo.toZig(q.suggestedUsd, db.data.settings.usdToZig);
  const surgeNote = q.surge > 1 ? `\n_Peak time ×${q.surge} — drivers are busy._` : '';

  return say(s.phone,
    `*Your trip* 🚗\n\n` +
    `📍 From: *${p.name}*\n` +
    `🏁 To: *${d.name}*\n` +
    `📏 About ${fmtKm(q.km)} · ~${q.minutes} min\n\n` +
    `A fair price is around *${fmtUsd(q.suggestedUsd)}* (${zig} ZiG).${surgeNote}\n\n` +
    `You set the price — what will you offer?\n` +
    `Reply with an amount, e.g. *${Math.max(2, q.suggestedUsd - 1).toFixed(0)}*, or *yes* to accept ${fmtUsd(q.suggestedUsd)}.`);
}

/* ------------------------------------------------------- passenger: create */

async function createRideFromDraft(s, fareUsd) {
  const p = s.draft.pickup;
  const d = s.draft.dropoff;
  if (!p || !d) return say(s.phone, 'Something went missing — let us start again. Where are you?');

  let ride;
  try {
    ride = rides.create({
      pickup: p,
      dropoff: d,
      fareUsd: fareUsd != null ? fareUsd : (s.draft.quote && s.draft.quote.suggestedUsd),
      passengerPhone: s.phone,
      passengerName: s.name || 'Passenger',
      city: p.city || s.city,
    });
  } catch (e) {
    return say(s.phone, '⚠️ ' + e.message);
  }

  s.rideId = ride.id;
  s.draft = {};
  setState(s, 'waiting_drivers');

  const offers = rides.broadcast(ride);

  const reply = await say(s.phone,
    `✅ *Request sent!* Your code is *${ride.code}*.\n\n` +
    `📍 ${ride.pickup.name}\n🏁 ${ride.dropoff.name}\n💰 Your offer: *${fmtUsd(ride.fareUsd)}*\n\n` +
    (offers.length
      ? `I've pinged *${offers.length} driver${offers.length === 1 ? '' : 's'}* near you. I'll message you the moment one replies.`
      : `No drivers are close right now — I'm still looking. You can raise your offer to get attention.`),
    ride.id);

  for (const offer of offers) await notifyDriverOffer(offer, ride);
  /* Return the outbound record, not the ride. `handle()` hands this array back
   * to the API as the reply list, and a ride object has no `.text` -- the
   * simulator would print "undefined" for a perfectly successful request. */
  return reply;
}

/* --------------------------------------------------- passenger: offers in */

/** Called when a driver counters. Rebuilds the passenger's numbered menu. */
async function notifyPassengerOffers(ride) {
  const live = ride.offers.filter((o) => ['sent', 'countered', 'bid'].includes(o.status));
  if (!live.length) return;

  const s = session(ride.passengerPhone);
  s.offerMap = live.map((o) => o.id);
  s.rideId = ride.id;
  setState(s, 'choosing_offer');

  const lines = live.map((o, i) => {
    const price = fmtUsd(o.priceUsd);
    const tag = o.kind === 'counter' ? ' _(counter-offer)_' : '';
    return `*${i + 1}.* ${o.driverName || 'Driver'} · ${o.rating || '5.0'}★ · ${o.vehicle || 'Car'}\n` +
      `    ${price}${tag} · ${fmtKm(o.distanceToPickupKm)} away · ~${o.etaMinutes} min`;
  });

  return say(ride.passengerPhone,
    `🚗 *Drivers are replying!*\n\n${lines.join('\n\n')}\n\n` +
    `Reply with the number of the driver you want.`,
    ride.id);
}

async function handleChooseOffer(s, u) {
  const ride = s.rideId ? rides.byId(s.rideId) : null;
  if (!ride) {
    setState(s, 'idle');
    return say(s.phone, 'That ride has closed. Send a new request any time.');
  }
  const idx = u.entities.offerIndex;
  const offerId = s.offerMap[idx - 1];
  if (!offerId) {
    return say(s.phone, `Please reply with a number from 1 to ${s.offerMap.length}.`);
  }
  let updated;
  try { updated = rides.chooseOffer(ride.id, offerId); }
  catch (e) { return say(s.phone, '⚠️ ' + e.message); }

  // Everyone else who bid needs to know the ride is gone, or they sit waiting.
  for (const o of updated.offers) {
    if (o.id === offerId || o.status !== 'lost' || !o.driverPhone) continue;
    await say(o.driverPhone, '\u2139\ufe0f The passenger picked another driver this time. Stay online \u2014 the next request is usually minutes away.');
  }

  setState(s, 'ride_accepted');
  await notifyDriverAccepted(updated);
  return notifyPassengerAccepted(updated);
}

/* ------------------------------------------------------ driver: onboarding */

async function handleDriverSignup(s, msg) {
  const existing = drivers.byPhone(s.phone);
  if (existing && existing.verified) {
    s.role = 'driver';
    s.driverId = existing.id;
    saveSession(s);
    return say(s.phone,
      `Welcome back, ${firstName(existing.name)}! 🚗\n\n` +
      `You're *${drivers.isAvailable(existing) ? 'online' : 'offline'}*.\n` +
      `Rating ${Number(existing.rating).toFixed(1)}★ · ${existing.trips} trips\n\n` +
      `Reply *online* to start taking rides.`);
  }

  const { driver } = drivers.startSignup(s.phone, s.city);
  s.role = 'driver';
  s.driverId = driver.id;
  setState(s, 'driver_signup');
  saveSession(s);

  if (msg && msg.name && !driver.name) driver.name = '';

  return say(s.phone,
    `*Become a Famba driver* 🚗💨\n\n` +
    `No app to download — this WhatsApp chat is your driver app.\n` +
    `You keep *100%* of every fare. Famba charges a flat *${fmtUsd(db.data.settings.subscriptionCents / 100)} per month* (first ${db.data.settings.trialDays} days free), paid by InnBucks.\n\n` +
    drivers.signupPrompt(driver));
}

/* ----------------------------------------------- driver: web login code */

/** `web` -- a one-time code for the website, sent to the number that asked. */
async function handleWebCode(s) {
  let code;
  try { code = webauth.issue(s.phone, null); } catch (e) { return say(s.phone, '\u26a0\ufe0f ' + e.message); }
  const base = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');
  return wa.send(s.phone,
    `*Your Famba web login code:* ${code} 🔐\n\n` +
    `Open ${base ? base + '/#driver' : 'the Famba website'}, choose *Drive*, enter this number and the code. It works for 10 minutes.\n` +
    `Never share it with anyone, Famba will never ask you for it.`, { otpCode: code, inChat: true });
}

/* ---------------------------------------------------------- driver: KYC */

/** `kyc` -- start, resume or check identity verification. */
async function handleKycCommand(s) {
  const d = drivers.byId(s.driverId) || drivers.byPhone(s.phone);
  if (!d) return say(s.phone, 'Type *driver* to register first.');
  const st = kyc.status(d);
  if (st === 'approved') return say(s.phone, '✅ You are *verified*. Nothing more to do.');
  if (st === 'pending') return say(s.phone, '⏳ ' + kyc.blockMessage(d));
  s.role = 'driver';
  s.driverId = d.id;
  kyc.begin(d);
  setState(s, 'driver_signup');
  return say(s.phone,
    `*Driver verification* 🪪\n\nSend your ID number and 4 photos: ID, driving licence, selfie and your car. Takes 2 minutes.\n\n` +
    kyc.prompt(d));
}

async function handleKycStep(s, d, text, msg, inbound) {
  const step = d.step;
  if (step === 'kyc_review') {
    setState(s, 'driver_idle');
    return say(s.phone, kyc.prompt(d));
  }
  if (step === 'kyc_idnumber') {
    if (!text) return say(s.phone, kyc.prompt(d));
    /* The public message log must never hold a national ID number. */
    if (inbound) { inbound.text = '[ID number hidden]'; db.save(); }
    try { kyc.setIdNumber(d, text); } catch (e) { return say(s.phone, '⚠️ ' + e.message); }
    d.step = kyc.nextStep(d);
    db.save();
    return say(s.phone, `✅ ID number saved (ending ${d.kyc.idNumber.slice(-5)}).\n\n` + kyc.prompt(d));
  }
  const doc = kyc.DOCS.find((x) => x.step === step);
  if (!doc) { d.step = kyc.nextStep(d); db.save(); return say(s.phone, kyc.prompt(d)); }
  if (msg.type !== 'image') return say(s.phone, '📷 I need a *photo* for this step.\n\n' + kyc.prompt(d));
  try {
    const buf = await wa.downloadMedia(msg.media);
    kyc.saveImage(d, doc.kind, buf);
  } catch (e) {
    return say(s.phone, '⚠️ ' + e.message + '\n\n' + kyc.prompt(d));
  }
  d.step = kyc.nextStep(d);
  db.save();
  if (kyc.complete(d)) {
    kyc.submit(d);
    setState(s, 'driver_idle');
    return say(s.phone,
      `✅ *${doc.label} received. That's everything!*\n\n` +
      `Our team will review your documents${db.data.settings.trialDays ? `, then your *${db.data.settings.trialDays} free days* start` : ''}. ` +
      `I'll message you here as soon as you're approved.`);
  }
  return say(s.phone, `✅ *${doc.label} received.*\n\n` + kyc.prompt(d));
}

async function handleDriverSignupStep(s, text, msg, inbound) {
  const d = drivers.byId(s.driverId);
  if (!d) { setState(s, 'idle'); return say(s.phone, 'Type *driver* to start again.'); }
  if (/^kyc_/.test(d.step || '')) return handleKycStep(s, d, text, msg || {}, inbound);

  const r = drivers.advanceSignup(d, text);
  if (r.error) return say(s.phone, '⚠️ ' + r.error + '\n\n' + r.prompt);
  if (r.kyc) {
    return say(s.phone,
      `✅ Details saved: ${d.vehicle} · ${d.plate}.\n\n` +
      `One more thing: every Famba driver is *verified* for passenger safety. You'll send your ID number and 4 photos.\n\n` + r.prompt);
  }
  if (r.done) {
    setState(s, 'driver_idle');
    return say(s.phone,
      `🎉 *You're approved, ${firstName(d.name)}!*\n\n` +
      `🚗 ${d.vehicle} · ${d.plate}\n` +
      `📍 ${d.location ? d.location.name : 'Location saved'}\n` +
      `🏙️ ${geo.CITIES[d.city] ? geo.CITIES[d.city].name : d.city}\n\n` +
      `You are *online* now. I'll send you ride requests as they come in.\n\n` +
      `Commands:\n` +
      `• *offline* — stop receiving rides\n` +
      `• *online* — start again\n` +
      `• *location* — update where you are\n` +
      `• *earnings* — today's total\n` +
      `• *web* — a login code if you want the website too`);
  }
  return say(s.phone, r.prompt);
}

/* ------------------------------------------------------------ driver: live */

async function handleDriverOnline(s) {
  const d = drivers.byId(s.driverId) || drivers.byPhone(s.phone);
  if (!d) return handleDriverSignup(s, null);
  s.role = 'driver';
  s.driverId = d.id;
  try { drivers.setOnline(d, true); } catch (e) { return say(s.phone, '\u26a0\ufe0f ' + e.message); }
  setState(s, 'driver_idle');
  saveSession(s);
  return say(s.phone,
    `🟢 You're *online*.\n\n` +
    (d.location
      ? `Last known spot: *${d.location.name}*.\nSend a 📍 pin if you've moved.`
      : `Send a 📍 *location pin* so I can match you with nearby rides.`));
}

async function handleDriverOffline(s) {
  const d = drivers.byId(s.driverId) || drivers.byPhone(s.phone);
  if (!d) return say(s.phone, 'You are not registered yet. Type *driver* to join.');
  drivers.setOnline(d, false);
  setState(s, 'driver_idle');
  return say(s.phone, `🔴 You're *offline*. No new requests will come through.\n\nReply *online* when you're ready.`);
}

/** A driver sent a pin or a place name — record it, then keep them moving. */
async function handleDriverLocation(s, msg) {
  const d = drivers.byId(s.driverId) || drivers.byPhone(s.phone);
  if (!d) return say(s.phone, 'Type *driver* to register first.');

  let place = null;
  if (msg.type === 'location' && msg.location) {
    place = {
      lat: msg.location.lat, lng: msg.location.lng,
      name: await pinName(msg.location, d.city), city: d.city,
    };
  } else {
    const got = geo.resolve(msg.text, { city: d.city });
    if (got.ok) place = got.place;
  }

  if (!place) {
    return say(s.phone, 'Send a 📍 *location pin* (tap the paperclip), or type the suburb you are in.');
  }

  drivers.touchLocation(d, place, msg.type === 'location' ? 'pin' : 'text');
  if (!d.online) { try { drivers.setOnline(d, true); } catch (e) { return say(s.phone, '\u26a0\ufe0f ' + e.message); } }

  const near = drivers.available(d.city, place, 50, 99).length;
  return say(s.phone,
    `📍 Location updated: *${place.name}*\n\n` +
    `You're online and visible to passengers. ${near > 1 ? `${near - 1} other driver${near - 1 === 1 ? '' : 's'} nearby.` : ''}`);
}

/* --------------------------------------------------- driver: ride offers in */

/** Outbound: tell one driver about one ride. */
async function notifyDriverOffer(offer, ride) {
  const d = drivers.byId(offer.driverId);
  if (!d) return null;
  const s = session(d.phone);
  s.role = 'driver';
  s.driverId = d.id;
  s.rideId = ride.id;
  s.ratePassengerRideId = null; // a new request replaces any unanswered rating prompt
  setState(s, 'offered');

  return say(d.phone,
    `🔔 *New ride request*\n\n` +
    `📍 Pickup: *${ride.pickup.name}* (${fmtKm(offer.distanceToPickupKm)} from you)\n` +
    `🏁 Drop-off: *${ride.dropoff.name}*\n` +
    `📏 Trip: ${fmtKm(ride.distanceKm)} · ~${ride.quote.minutes} min\n` +
    `💰 Passenger offers: *${fmtUsd(ride.fareUsd)}*\n` +
    `👤 ${ride.passengerName || 'Passenger'} · ${features.passengerBadge(ride.passengerPhone)}\n\n` +
    `Reply *1* to accept at ${fmtUsd(ride.fareUsd)}, or send your price (e.g. *${(ride.fareUsd + 1).toFixed(0)}*).`,
    ride.id);
}

async function handleDriverAccept(s) {
  const ride = s.rideId ? rides.byId(s.rideId) : null;
  if (!ride) { setState(s, 'driver_idle'); return say(s.phone, "That ride is gone. I'll send the next one."); }
  let out;
  try { out = rides.acceptOffer(ride.id, s.driverId); }
  catch (e) { setState(s, 'driver_idle'); return say(s.phone, '\u26a0\ufe0f ' + e.message); }

  const updated = out.ride;
  setState(s, 'driver_bid');
  await notifyPassengerOffers(updated);

  return say(s.phone,
    `\u2705 *Your offer is in.*\n\n` +
    `\ud83d\udccd Pickup: *${updated.pickup.name}* (${fmtKm(out.offer.distanceToPickupKm)} away)\n` +
    `\ud83c\udfc1 Drop-off: *${updated.dropoff.name}*\n` +
    `\ud83d\udcb0 Your price: *${fmtUsd(updated.fareUsd)}* \u2014 you keep *${fmtUsd(updated.fareUsd * (100 - (db.data.settings.commissionPct || 0)) / 100)}*\n\n` +
    `The passenger is comparing drivers. I'll message you the moment they pick you.`,
    updated.id);
}

async function handleDriverCounter(s, price) {
  const ride = s.rideId ? rides.byId(s.rideId) : null;
  if (!ride) { setState(s, 'driver_idle'); return say(s.phone, 'That ride is gone.'); }
  let offer;
  try { offer = rides.counterOffer(ride.id, s.driverId, price); }
  catch (e) { return say(s.phone, '⚠️ ' + e.message); }
  setState(s, 'offered');
  await notifyPassengerOffers(ride);
  return say(s.phone,
    `💬 Sent your price *${fmtUsd(price)}* to the passenger.\n\n` +
    `I'll message you as soon as they answer.`,
    ride.id);
}

/* ------------------------------------------------------- driver: trip flow */

async function handleDriverArrived(s) {
  const ride = rides.activeForDriver(s.driverId);
  if (!ride) return say(s.phone, 'You have no active ride.');
  rides.transition(ride.id, 'arrived', 'Driver at pickup');
  setState(s, 'driver_arrived');
  await say(ride.passengerPhone,
    `🚗 *Your driver has arrived!*\n\n` +
    `${ride.driverName} is waiting at *${ride.pickup.name}* in a ${ride.vehicle} (${ride.plate}).`,
    ride.id);
  return say(s.phone, `👍 Passenger notified that you've arrived.\n\nReply *start* when they get in.`, ride.id);
}

async function handleDriverStart(s) {
  const ride = rides.activeForDriver(s.driverId);
  if (!ride) return say(s.phone, 'You have no active ride.');
  rides.transition(ride.id, 'started', 'Trip started');
  setState(s, 'driver_started');
  await say(ride.passengerPhone,
    `🛣️ *Trip started.*\n\nOn the way to *${ride.dropoff.name}*. About ${ride.quote.minutes} min.`,
    ride.id);
  return say(s.phone, `🛣️ Trip started. Drive safely!\n\nReply *done* when you drop the passenger.`, ride.id);
}

async function handleDriverDone(s) {
  const ride = rides.activeForDriver(s.driverId);
  if (!ride) return say(s.phone, 'You have no active ride.');
  const done = rides.transition(ride.id, 'completed', 'Trip completed');
  setState(s, 'driver_idle');
  s.rideId = null;

  const payout = (done.driverPayoutCents || 0) / 100;
  const d = drivers.byId(s.driverId);
  const today = d ? (d.earningsCents || 0) / 100 : payout;

  await say(done.passengerPhone,
    `✅ *You've arrived at ${done.dropoff.name}.*\n\n` +
    `Fare: *${fmtUsd(done.fareUsd)}* · paid by ${done.payment}\n` +
    (done.payment === 'innbucks' && d && d.innbucks ? `Pay the driver by InnBucks: *${d.innbucks}*\n` : '') +
    `Driver: ${done.driverName} (${done.plate})\n\n` +
    `Please rate your driver — reply *1* to *5* stars. ⭐`,
    done.id);
  const ps = session(done.passengerPhone);
  ps.state = 'rate_driver';
  ps.rideId = done.id;
  db.save();

  return say(s.phone,
    `🎉 *Trip complete!*\n\n` +
    `Fare: ${fmtUsd(done.fareUsd)}\n` +
    (done.commissionCents ? `Commission (${db.data.settings.commissionPct}%): -${fmtUsd(done.commissionCents / 100)}\n` : `Commission: none - you keep the whole fare\n`) +
    `*You earned: ${fmtUsd(payout)}*\n\n` +
    `Today's total: *${fmtUsd(today)}*\n\n` +
    features.askToRatePassenger(s, done) + `\n\n` +
    (done.payment === 'innbucks' && done.passengerPhone ? `💳 Passenger pays you by InnBucks.\n` : '') +
    subscriptionNote(d) +
    `Stay online for the next one. 🚗`,
    done.id);
}

/** Short subscription reminder for the trip-complete message: quiet until renewal is near. */
function subscriptionNote(d) {
  if (!d) return '';
  const st = db.data.settings;
  const left = drivers.subscriptionDaysLeft(d);
  if (left > 3) return '';
  const how = `Pay *${fmtUsd(st.subscriptionCents / 100)}* by *InnBucks* to *${st.innbucksNumber}*, then send the reference on the website (Driver tab).\n\n`;
  if (left <= 0) return `\ud83e\uddfe Your Famba subscription has ended. ${how}`;
  return `\ud83e\uddfe Your Famba subscription ends in *${left} day${left === 1 ? '' : 's'}*. ${how}`;
}

/* ------------------------------------------------------- passenger: updates */

/** "🪪 Licence FAM-... verified" with the public check link, or nothing for an unlicensed driver. */
function licenceLine(ride) {
  const d = drivers.byId(ride.driverId);
  const v = d && licence.publicView(d);
  if (!v || v.status !== 'valid') return '';
  return `🪪 Famba licence *${v.number}* ✅ ${v.url}\n`;
}

async function notifyPassengerAccepted(ride) {
  const s = session(ride.passengerPhone);
  s.state = 'ride_accepted';
  s.rideId = ride.id;
  db.save();

  return say(ride.passengerPhone,
    `🎉 *Driver confirmed!*\n\n` +
    `👤 *${ride.driverName}* · ${ride.driverRating || '5.0'}★\n` +
    `🚗 ${ride.vehicle} · *${ride.plate}*\n` +
    licenceLine(ride) +
    `💰 Fare: *${fmtUsd(ride.fareUsd)}*\n` +
    `⏱️ Arriving in about *${ride.etaMinutes} min*\n\n` +
    `Your code: *${ride.code}* — give it to the driver if you like.\n\n` +
    `Reply *status* any time to see where they are.`,
    ride.id);
}

async function notifyDriverAccepted(ride) {
  const s = session(ride.driverPhone);
  s.role = 'driver';
  s.driverId = ride.driverId;
  s.rideId = ride.id;
  s.state = 'driver_accepted';
  db.save();
  return say(ride.driverPhone,
    `✅ *The passenger chose you!*\n\n` +
    `📍 Pick up at *${ride.pickup.name}*\n` +
    `🏁 Drop at *${ride.dropoff.name}*\n` +
    `💰 Agreed fare: *${fmtUsd(ride.fareUsd)}*\n` +
    (ride.contactPhone ? `📞 ${ride.passengerName || 'Passenger'}: *${ride.contactPhone}*\n` : '') +
    `\nReply *arrived* when you get there.`,
    ride.id);
}

/* ------------------------------------------------------------ status/help */

async function handleStatus(s) {
  const ride = s.rideId ? rides.byId(s.rideId) : null;
  // While drivers are bidding, "status" should re-send the menu, not a summary.
  if (ride && s.state === 'choosing_offer') {
    const bids = ride.offers.filter((o) => ['sent', 'bid', 'countered'].includes(o.status));
    if (bids.length) return notifyPassengerOffers(ride);
  }
  if (!ride) {
    const active = rides.activeForPassenger(s.phone) || (s.driverId ? rides.activeForDriver(s.driverId) : null);
    if (!active) return say(s.phone, 'You have no active ride right now.\n\nSend a destination to request one.');
    return describeRide(s, active);
  }
  return describeRide(s, ride);
}

function describeRide(s, ride) {
  const v = rides.view(ride);
  const d = v.driver;
  if (['requested', 'offered'].includes(v.status)) {
    return say(s.phone,
      `⏳ *Looking for a driver*\n\n` +
      `📍 ${v.pickup.name} → 🏁 ${v.dropoff.name}\n` +
      `💰 Your offer: *${fmtUsd(v.fareUsd)}*\n` +
      `👀 ${plural(v.offers.filter((o) => ['sent', 'countered'].includes(o.status)).length, 'driver')} notified\n\n` +
      `Still searching. You can raise your offer any time.`);
  }
  if (v.status === 'accepted') {
    return say(s.phone,
      `🚗 *${v.driverName} is on the way*\n\n` +
      `🚙 ${v.vehicle} · *${v.plate}*\n` +
      `⏱️ About *${v.etaMinutes} min* away\n` +
      `📍 Heading to ${v.pickup.name}\n\n` +
      (d && d.location ? `Driver is near *${d.location.name}*.` : 'Driver location updating…'));
  }
  if (v.status === 'arrived') {
    return say(s.phone, `📍 *${v.driverName} is at the pickup point* — ${v.pickup.name}. Look for ${v.vehicle}, ${v.plate}.`);
  }
  if (v.status === 'started') {
    return say(s.phone, `🛣️ *On the way to ${v.dropoff.name}.* About ${v.quote.minutes} min left.`);
  }
  return say(s.phone, `This ride is *${v.status}*.`);
}

async function handleHelp(s) {
  if (s.role === 'driver') {
    return say(s.phone,
      `*Famba driver help* 🚗\n\n` +
      `*online* / *offline* — start or stop receiving rides\n` +
      `*location* — update where you are (or send a 📍 pin)\n` +
      `*1* — accept a ride at the offered price\n` +
      `*5* — counter-offer $5\n` +
      `*arrived* — you're at the pickup\n` +
      `*start* — passenger is in the car\n` +
      `*done* — trip finished\n` +
      `*earnings* — today's total\n` +
      `*licence* — your Famba driver licence\n` +
      `*web* — a login code for the website\n` +
      `*history* — your last trips\n` +
      `*sos* — alert Famba if you are in danger\n\n` +
      `You keep 100% of every fare. Subscription: ${fmtUsd(db.data.settings.subscriptionCents / 100)}/month.`);
  }
  return say(s.phone,
    `*Famba help* 🚗\n\n` +
    `*To ride:* just tell me where you're going.\n` +
    `_e.g. "Avondale to Eastgate"_\n` +
    `_e.g. "ndiri kuSam Levy ndoda kuenda Joina"_\n\n` +
    `*Commands:*\n` +
    `• *status* — where is my driver\n` +
    `• *share trip* — a live link for family\n` +
    `• *sos* — alert Famba if you feel unsafe\n` +
    `• *save home Avondale* — then _home to Eastgate_\n` +
    `• *history* / *receipt* — your past trips\n` +
    `• *cancel* — cancel the ride\n` +
    `• *driver* — become a driver\n` +
    `• *help* — this message\n\n` +
    `You name the price. Drivers accept or counter. No surge surprises.`);
}

/* ------------------------------------------------------------ rate driver */

async function handleRating(s, text) {
  const n = parseInt(String(text).replace(/[^\d]/g, ''), 10);
  const ride = s.rideId ? rides.byId(s.rideId) : null;
  setState(s, 'idle');
  if (!ride || !ride.driverId) return say(s.phone, 'Thanks! Send a destination whenever you need a ride.');
  if (!(n >= 1 && n <= 5)) return say(s.phone, 'Reply with a number from 1 to 5. ⭐');
  const rating = drivers.rate(ride.driverId, n);
  await say(ride.driverPhone, `⭐ The passenger rated you *${n}/5*. Your average is now *${rating}★*.`);
  return say(s.phone, `Thank you! ${'⭐'.repeat(n)}\n\nSend a destination whenever you need another ride.`);
}

/* ------------------------------------------------------------------ entry */

/**
 * The single entry point. Takes a normalised inbound message, returns the
 * replies that were sent (useful for tests).
 */
async function handle(msg) {
  if (!msg || !msg.from) return [];
  const inbound = wa.recordInbound(msg);

  const s = session(msg.from);
  if (msg.name && !s.name) s.name = msg.name;
  s.role = s.role || 'unknown';

  let text = msg.type === 'location'
    ? (msg.location && msg.location.name) || 'location'
    : String(msg.text || '').trim();

  /* Saved places, trip sharing, SOS, history and receipts live in features.js. */
  const feature = features.intercept(s, text, msg);
  if (feature) return [await feature];
  if (msg.type !== 'location') {
    const expanded = features.expandAliases(s, text);
    if (expanded !== text) { text = expanded; msg = Object.assign({}, msg, { text }); }
  }

  // A location pin is never ambiguous — record it first, always.
  if (msg.type === 'location' && msg.location) {
    s.lastLocation = { lat: msg.location.lat, lng: msg.location.lng, name: msg.location.name || 'Your location' };
    if (s.driverId) {
      const d = drivers.byId(s.driverId);
      if (d) drivers.touchLocation(d, { ...s.lastLocation, city: d.city }, 'pin');
    }
    db.save();
  }

  const u = nlp.understand(text, { role: s.role, state: s.state, city: s.city });

  // Global interrupts work in every state.
  if (u.intent === 'help') return [await handleHelp(s)];
  if (u.intent === 'thanks') return [await say(s.phone, 'You\'re welcome! 🙌')];
  if (u.intent === 'driver_signup') return [await handleDriverSignup(s, msg)];
  if (u.intent === 'passenger_cancel') return [await handleCancel(s)];
  if (u.intent === 'status') return [await handleStatus(s)];
  if (u.intent === 'driver_offline') return [await handleDriverOffline(s)];
  if (u.intent === 'driver_online') return [await handleDriverOnline(s)];

  if (/^\s*(?:web|website|web login|login|dashboard|log ?in code|my code)\s*$/i.test(text) && (s.driverId || drivers.byPhone(s.phone))) {
    return [await handleWebCode(s)];
  }

  if (/^\s*(?:my\s+)?(?:licen[cs]e|licen[cs]e card|my badge|badge)\s*$/i.test(text) && (s.driverId || s.role === 'driver' || drivers.byPhone(s.phone))) {
    const dd = drivers.byId(s.driverId) || drivers.byPhone(s.phone);
    if (dd) licence.ensure(dd);
    return [await say(s.phone, licence.message(dd))];
  }

  {
    const vm = text.match(/^\s*(?:check|verify)\s+(?:licen[cs]e\s+)?(fam[\s-]?[a-z0-9]{4}[\s-]?[a-z0-9]{4})\s*$/i);
    if (vm) {
      const dd = licence.byNumber(vm[1]);
      const v = dd && licence.publicView(dd);
      if (!v) return [await say(s.phone, `❌ No Famba licence matches *${licence.normalise(vm[1]) || vm[1]}*. If a driver cannot show a valid one, do not get in.`)];
      return [await say(s.phone, `${v.status === 'valid' ? '✅' : '⚠️'} *${v.number}* is *${v.status}*\n${v.name} · ${v.vehicle} · ${v.plate}\nFull details: ${v.url}`)];
    }
  }

  if (/^\s*(?:kyc|verify|verify me|verification|my documents|documents)\s*$/i.test(text) && (s.driverId || s.role === 'driver' || drivers.byPhone(s.phone))) {
    return [await handleKycCommand(s)];
  }

  // Driver onboarding steps
  if (s.state === 'driver_signup') return [await handleDriverSignupStep(s, text, msg, inbound)];

  // Rating
  if (s.state === 'rate_driver') return [await handleRating(s, text)];

  // Driver trip verbs
  if (s.role === 'driver' || s.driverId) {
    if (u.intent === 'driver_arrived') return [await handleDriverArrived(s)];
    if (u.intent === 'driver_start') return [await handleDriverStart(s)];
    if (u.intent === 'driver_done') return [await handleDriverDone(s)];
    if (u.intent === 'driver_accept') return [await handleDriverAccept(s)];
    if (u.intent === 'driver_counter') return [await handleDriverCounter(s, u.entities.fare)];
    if (u.intent === 'location_share' || msg.type === 'location') return [await handleDriverLocation(s, msg)];
    /* A driver typing a place name is telling us where they are, not booking a
     * ride. Without this, "ndiri kuAvondale" from a driver falls through to the
     * passenger path and starts a trip request in their own name. */
    if (text) {
      const dd = drivers.byId(s.driverId);
      const city = dd ? dd.city : s.city;
      if (geo.resolve(text, { city }).ok) return [await handleDriverLocation(s, msg)];
    }
  }

  /* A pin from someone with no ride in progress is them saying "pick me up
   * here". Passengers drop a pin before typing anything else all the time. */
  if (msg.type === 'location' && !s.driverId) {
    const active = rides.activeForPassenger(s.phone);
    if (!active && s.state !== 'choosing_offer' && s.state !== 'confirm_ride') {
      s.role = 'passenger';
      saveSession(s);
      return [await handlePassengerRequest(s, msg, u)];
    }
  }

  // Passenger choosing between offers
  if (s.state === 'choosing_offer') {
    if (u.intent === 'passenger_accept_offer') return [await handleChooseOffer(s, u)];
    if (u.entities.fare != null) {
      // They named a new price instead of picking — re-broadcast at that price.
      const ride = s.rideId ? rides.byId(s.rideId) : null;
      if (ride) {
        ride.fareUsd = u.entities.fare;
        ride.timeline.push({ at: now(), status: ride.status, note: `Passenger raised offer to $${u.entities.fare.toFixed(2)}` });
        db.save();
        const offers = rides.broadcast(ride);
        for (const o of offers) await notifyDriverOffer(o, ride);
        return [await say(s.phone, `💰 New offer sent: *${fmtUsd(u.entities.fare)}* to ${plural(offers.length, 'driver')}.`, ride.id)];
      }
    }
  }

  // Passenger confirming a quoted ride
  if (s.state === 'confirm_ride') {
    if (u.intent === 'passenger_cancel') return [await handleCancel(s)];
    if (u.entities.fare != null) return [await createRideFromDraft(s, u.entities.fare)];
    if (u.intent === 'passenger_accept_offer') return [await createRideFromDraft(s, s.draft.quote && s.draft.quote.suggestedUsd)];
    /* A bare number too big to be dollars is almost certainly ZiG -- people
     * here quote a Harare trip in the hundreds. Say so, rather than
     * "I didn't quite catch that". */
    if (u.entities.fare == null && /^\s*\d{3,6}(?:[.,]\d{1,2})?\s*$/.test(text)) {
      const fair = Math.round((s.draft.quote && s.draft.quote.suggestedUsd) || 5);
      return [await say(s.phone,
        `That is outside my range in dollars. Reply in USD (e.g. *${fair}*), or write it as ZiG — e.g. *${text.trim()} ZiG*.`)];
    }
    // They typed a new destination instead of a price
    if (u.entities.route && u.entities.route.dropoffText) return [await handlePassengerRequest(s, msg, u)];
  }

  // Confirming a low-confidence pickup
  if (s.state === 'confirm_pickup') {
    const t = nlp.norm(text);
    if (/^(yes|yebo|hongu|ewa|y|correct|right|ok|okay)$/.test(t)) {
      s.draft.pickup = s.draft.pickupPending;
      s.draft.pickupPending = null;
      saveSession(s);
      if (s.draft.dropoff) return [await finishDraft(s)];
      setState(s, 'awaiting_dropoff');
      return [await say(s.phone, `Pickup: *${s.draft.pickup.name}* ✅\n\nWhere are you going?`)];
    }
    s.draft.pickupPending = null;
    setState(s, 'awaiting_pickup');
    return [await handlePassengerRequest(s, msg, u)];
  }

  // Ride requests (the main path)
  if (u.intent === 'passenger_request') {
    s.role = 'passenger';
    saveSession(s);
    return [await handlePassengerRequest(s, msg, u)];
  }

  // A bare place name while collecting
  if ((s.state === 'awaiting_pickup' || s.state === 'awaiting_dropoff') && text) {
    return [await handlePassengerRequest(s, msg, u)];
  }

  // Greeting / first contact
  if (u.intent === 'greeting') {
    const n = greetingName(s);
    return [await say(s.phone,
      `${n ? `Mhoro ${n}! ` : 'Mhoro! '}👋 Welcome to *Famba* — rides on WhatsApp.\n\n` +
      `Tell me where you're going, e.g.\n_Avondale to Eastgate_\n\n` +
      `Or type *driver* to earn with your car.\n` +
      `Type *help* for everything else.`)];
  }

  // Fallback: try to read it as a destination anyway
  if (text) {
    const maybe = geo.resolve(text, { city: s.city });
    if (maybe.ok) return [await handlePassengerRequest(s, msg, u)];
  }

  return [await say(s.phone,
    `I didn't quite catch that. 🤔\n\n` +
    `Try: _Avondale to Eastgate_\n` +
    `Or type *help* to see what I can do.`)];
}

async function handleCancel(s) {
  const ride = (s.rideId && rides.byId(s.rideId)) || rides.activeForPassenger(s.phone) || (s.driverId ? rides.activeForDriver(s.driverId) : null);
  if (!ride) {
    setState(s, 'idle');
    return say(s.phone, 'There is no active ride to cancel.');
  }
  rides.cancel(ride.id, s.role === 'driver' ? 'driver' : 'passenger', 'via WhatsApp');
  if (ride.driverPhone) await say(ride.driverPhone, '⚠️ The passenger cancelled this ride.');
  if (ride.passengerPhone && ride.passengerPhone !== s.phone) {
    await say(ride.passengerPhone, '⚠️ The driver cancelled. I\'ll find you another — reply *status* or send a new request.');
  }
  setState(s, 'idle');
  s.rideId = null;
  return say(s.phone, '❌ Ride cancelled.\n\nSend a destination whenever you need one.');
}

/* ---------------------------------------------------- proactive broadcasts */

/** Push a driver's new position to the passenger they are collecting. */
const lastLocationPush = new Map();
const LOCATION_PUSH_GAP_MS = 2 * 60 * 1000;

async function pushDriverLocation(driver) {
  const ride = rides.activeForDriver(driver.id);
  if (!ride || !['accepted', 'arrived'].includes(ride.status)) return;
  // Live GPS pings every few seconds. The passenger's WhatsApp must not.
  if (driver.locationSource === 'gps') {
    const t = Date.now();
    if (t - (lastLocationPush.get(ride.id) || 0) < LOCATION_PUSH_GAP_MS) return;
    lastLocationPush.set(ride.id, t);
  }
  const km = geo.haversineKm(driver.location, ride.pickup);
  const mins = geo.etaMinutes(driver.location, ride.pickup);
  await say(ride.passengerPhone,
    `📍 *${driver.name}* is near *${driver.location.name}* — ${fmtKm(km)} away, about *${mins} min* from you.`,
    ride.id);
}

module.exports = {
  handle, session, say,
  notifyDriverOffer, notifyPassengerOffers, notifyPassengerAccepted, notifyDriverAccepted,
  pushDriverLocation, handleCancel,
  fmtUsd,
};
