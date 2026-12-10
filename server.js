/**
 * Famba — server entry point.
 *
 * Wires the six backend modules to HTTP. Two front doors:
 *
 *   1. WhatsApp webhooks (Meta Cloud API / Twilio) — the real product.
 *   2. A JSON API + SSE stream — what the web console and the simulator use.
 *
 * There is no build step, no bundler, no native dependency. `node server.js`.
 */
'use strict';

require('dotenv').config();

const path = require('path');
const express = require('express');
const compression = require('compression');

const db = require('./lib/store');
const events = require('./lib/events');
const geo = require('./lib/geo');
const nlp = require('./lib/nlp');
const drivers = require('./lib/drivers');
const rides = require('./lib/rides');
const wa = require('./lib/whatsapp');
const conversation = require('./lib/conversation');
const seed = require('./lib/seed');

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.disable('x-powered-by');
app.use(compression());
app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: false }));

/* ------------------------------------------------------------------ static */

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

/* ------------------------------------------------------------------ health */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'famba',
    version: require('./package.json').version,
    uptimeSec: Math.round(process.uptime()),
    provider: wa.providerName(),
    providerConfigured: wa.configured(),
    streamClients: events.count(),
    city: db.data.meta.city,
  });
});

app.get('/api/config', (req, res) => {
  const s = db.data.settings;
  res.json({
    brand: { name: 'Famba', by: 'NK-Brands / NtandoKelly-Mods', tagline: 'Name your fare. Ride in minutes.' },
    provider: wa.providerName(),
    providerConfigured: wa.configured(),
    settings: s,
    fare: geo.FARE,
    cities: Object.keys(geo.CITIES).map((k) => ({ key: k, name: geo.CITIES[k].name })),
    placeCount: geo.allPlaces().length,
    presenceTtlMin: Math.round(drivers.PRESENCE_TTL_MS / 60000),
  });
});

/* --------------------------------------------------------------------- map */

app.get('/api/map', (req, res) => {
  res.json(geo.mapData((req.query.city || 'harare').toLowerCase()));
});

/* ----------------------------------------------------------------- drivers */

app.get('/api/drivers', (req, res) => {
  const city = (req.query.city || '').toLowerCase();
  const list = drivers.all()
    .filter((d) => d.verified && (!city || d.city === city))
    .map((d) => ({ ...drivers.publicView(d), available: drivers.isAvailable(d) }))
    .sort((a, b) => (b.available ? 1 : 0) - (a.available ? 1 : 0) || b.trips - a.trips);
  res.json({ count: list.length, drivers: list });
});

app.post('/api/drivers/:id/online', (req, res) => {
  const d = drivers.byId(req.params.id);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  drivers.setOnline(d, true);
  events.emit('driver:online', drivers.publicView(d));
  res.json({ ok: true, driver: drivers.publicView(d) });
});

app.post('/api/drivers/:id/offline', (req, res) => {
  const d = drivers.byId(req.params.id);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  drivers.setOnline(d, false);
  events.emit('driver:offline', drivers.publicView(d));
  res.json({ ok: true, driver: drivers.publicView(d) });
});

/**
 * The "AI got my location" endpoint. Accepts either a place name or raw
 * coordinates and normalises both through the same gazetteer the WhatsApp bot
 * uses, so the console and the chat can never disagree about where a driver is.
 */
app.post('/api/drivers/:id/location', (req, res) => {
  const d = drivers.byId(req.params.id);
  if (!d) return res.status(404).json({ error: 'Driver not found' });

  const { lat, lng, name, place } = req.body || {};
  let resolved = null;

  if (lat != null && lng != null) {
    resolved = { name: name || 'Shared location', lat: Number(lat), lng: Number(lng), city: d.city };
    drivers.touchLocation(d, resolved, 'pin');
  } else {
    const q = place || name || '';
    const r = geo.resolve(q, { city: d.city });
    if (!r.ok) return res.status(422).json({ error: 'Could not resolve that place', reason: r.reason, candidates: r.candidates || [] });
    resolved = r.place;
    drivers.touchLocation(d, r.place, r.how === 'coords' ? 'pin' : 'text');
  }

  conversation.pushDriverLocation(d).catch(() => {});
  res.json({ ok: true, resolved, driver: drivers.publicView(d) });
});

/* ------------------------------------------------------------------- quote */

app.get('/api/quote', (req, res) => {
  const city = (req.query.city || 'harare').toLowerCase();
  const a = geo.resolve(req.query.from || '', { city });
  const b = geo.resolve(req.query.to || '', { city });
  if (!a.ok) return res.status(422).json({ error: 'Pickup not understood', field: 'from', candidates: a.candidates || [] });
  if (!b.ok) return res.status(422).json({ error: 'Drop-off not understood', field: 'to', candidates: b.candidates || [] });
  const q = geo.quote(a.place, b.place);
  res.json({ from: a.place, to: b.place, quote: q, zig: geo.toZig(q.suggestedUsd) });
});

app.get('/api/resolve', (req, res) => {
  const r = geo.resolve(req.query.q || '', { city: (req.query.city || 'harare').toLowerCase() });
  res.json(r);
});

/* ------------------------------------------------------------------- rides */

app.get('/api/rides', (req, res) => {
  res.json({ rides: rides.list({ status: req.query.status, city: req.query.city, limit: Number(req.query.limit || 50) }) });
});

app.get('/api/rides/:id', (req, res) => {
  const r = rides.byId(req.params.id);
  if (!r) return res.status(404).json({ error: 'Ride not found' });
  res.json(rides.view(r));
});

app.post('/api/rides', async (req, res) => {
  try {
    const b = req.body || {};
    const city = (b.city || 'harare').toLowerCase();
    const a = b.pickup && b.pickup.lat != null ? { ok: true, place: b.pickup } : geo.resolve(b.from || b.pickup || '', { city });
    const z = b.dropoff && b.dropoff.lat != null ? { ok: true, place: b.dropoff } : geo.resolve(b.to || b.dropoff || '', { city });
    if (!a.ok) return res.status(422).json({ error: 'Pickup not understood', field: 'from', candidates: a.candidates || [] });
    if (!z.ok) return res.status(422).json({ error: 'Drop-off not understood', field: 'to', candidates: z.candidates || [] });

    const ride = rides.create({
      pickup: a.place,
      dropoff: z.place,
      passengerPhone: b.passengerPhone || null,
      passengerName: b.passengerName || 'Passenger',
      fareUsd: b.fareUsd,
      payment: b.payment || 'cash',
      note: b.note || '',
    });

    const offers = rides.broadcast(ride);
    for (const o of offers) await conversation.notifyDriverOffer(o, ride);

    res.status(201).json({ ride: rides.view(ride), offersSent: offers.length });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

function rideAction(fn) {
  return async (req, res) => {
    const r = rides.byId(req.params.id);
    if (!r) return res.status(404).json({ error: 'Ride not found' });
    try {
      const out = await fn(r, req.body || {});
      res.json({ ok: true, ride: rides.view(out || rides.byId(r.id)) });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  };
}

app.post('/api/rides/:id/accept', rideAction(async (r, b) => {
  const d = drivers.byId(b.driverId);
  if (!d) throw new Error('Driver not found');
  const out = rides.acceptOffer(r.id, d.id);
  await conversation.notifyPassengerOffers(out.ride);
  return out.ride;
}));

app.post('/api/rides/:id/counter', rideAction(async (r, b) => {
  const d = drivers.byId(b.driverId);
  if (!d) throw new Error('Driver not found');
  rides.counterOffer(r.id, d.id, Number(b.priceUsd));
  await conversation.notifyPassengerOffers(rides.byId(r.id));
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/choose', rideAction(async (r, b) => {
  const offer = rides.chooseOffer(r.id, b.offerId);
  const d = drivers.byId(offer.driverId);
  await conversation.notifyPassengerAccepted(rides.byId(r.id), d);
  await conversation.notifyDriverAccepted(rides.byId(r.id), d);
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/cancel', rideAction(async (r, b) => {
  rides.cancel(r.id, b.by || 'passenger', b.reason || 'via console');
  if (r.passengerPhone) await conversation.say(r.passengerPhone, '\u274c This ride was cancelled.');
  if (r.driverPhone) await conversation.say(r.driverPhone, '\u274c This ride was cancelled.');
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/arrive', rideAction(async (r) => {
  rides.transition(r.id, 'arrived', 'Driver at pickup');
  if (r.passengerPhone) await conversation.say(r.passengerPhone, `\ud83d\ude97 Your driver has arrived at *${r.pickup.name}*. Code *${r.code}*.`);
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/start', rideAction(async (r) => {
  rides.transition(r.id, 'started', 'Trip started');
  if (r.passengerPhone) await conversation.say(r.passengerPhone, '\u25b6\ufe0f Trip started. Enjoy the ride.');
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/complete', rideAction(async (r) => {
  rides.transition(r.id, 'completed', 'Trip completed');
  if (r.passengerPhone) {
    await conversation.say(r.passengerPhone,
      `\u2705 You have arrived at *${r.dropoff.name}*.\n\nTotal: *$${r.fareUsd.toFixed(2)}* (ZiG ${geo.toZig(r.fareUsd)}).\n\nReply with a rating 1\u20135 for your driver.`);
  }
  return rides.byId(r.id);
}));

/* ------------------------------------------------------------------- stats */

app.get('/api/stats', (req, res) => {
  res.json({ rides: rides.stats(), drivers: drivers.stats(), settings: db.data.settings });
});

/* ---------------------------------------------------------------- messages */

app.get('/api/messages', (req, res) => {
  const phone = req.query.phone;
  const list = phone ? wa.history(phone, Number(req.query.limit || 100)) : wa.recent(Number(req.query.limit || 120));
  res.json({ messages: list });
});

/* ------------------------------------------------------------ live stream */

app.get('/api/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  events.subscribe(res);
});

/* --------------------------------------------------- whatsapp webhook (Meta) */

app.get('/api/whatsapp/webhook', (req, res) => {
  const challenge = wa.verifyMeta(req.query);
  if (challenge == null) return res.status(403).send('Verification failed');
  res.status(200).send(String(challenge));
});

app.post('/api/whatsapp/webhook', async (req, res) => {
  // Meta retries aggressively on non-200, so acknowledge before we work.
  res.status(200).send('EVENT_RECEIVED');
  try {
    const msgs = wa.parseMeta(req.body || {});
    for (const m of msgs) await conversation.handle(m);
  } catch (e) {
    console.error('[famba] webhook error:', e.message);
  }
});

app.post('/api/whatsapp/twilio', async (req, res) => {
  res.type('text/xml').send('<Response></Response>');
  try {
    const msgs = wa.parseTwilio(req.body || {});
    for (const m of msgs) await conversation.handle(m);
  } catch (e) {
    console.error('[famba] twilio error:', e.message);
  }
});

/* --------------------------------------------------------------- simulator */

/**
 * The demo door. Feeds a message straight into the real conversation engine,
 * exactly as a webhook would, and hands back the replies so the browser can
 * render the chat. No mocking — this is the shipping bot.
 */
app.post('/api/sim/message', async (req, res) => {
  const b = req.body || {};
  const from = nlp.normalizePhone(b.from || '+263771234567');
  if (!from) return res.status(400).json({ error: 'A phone number is required' });

  const msg = {
    id: 'sim_' + Date.now().toString(36),
    from,
    name: b.name || '',
    type: b.type === 'location' ? 'location' : 'text',
    text: b.text || '',
    location: b.type === 'location' && b.location
      ? { lat: Number(b.location.lat), lng: Number(b.location.lng), name: b.location.name || 'Shared location' }
      : null,
    at: Date.now(),
  };

  try {
    const replies = await conversation.handle(msg);
    const s = conversation.session(from);
    res.json({
      ok: true,
      replies: (replies || []).filter((r) => r && r.text).map((r) => ({ text: r.text, at: r.at, id: r.id })),
      session: { role: s.role, state: s.state, rideId: s.rideId, driverId: s.driverId },
    });
  } catch (e) {
    console.error('[famba] sim error:', e.stack);
    res.status(500).json({ error: e.message });
  }
});

/* ------------------------------------------------------------------ errors */

app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint' }));

app.use((err, req, res, next) => {
  console.error('[famba] unhandled:', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal error' });
});

/* ------------------------------------------------------------------ timers */

function startTimers() {
  const sweep = setInterval(() => {
    const gone = drivers.sweepPresence();
    if (gone) events.emit('presence:sweep', { offline: gone, at: Date.now() });
  }, 30 * 1000);

  const expire = setInterval(() => {
    const n = rides.expireStale();
    if (n) events.emit('rides:expired', { count: n });
  }, 15 * 1000);

  sweep.unref();
  expire.unref();
}

/* -------------------------------------------------------------------- boot */

function boot() {
  const made = seed.run();
  if (made) console.log(`[famba] seeded ${made} demo drivers around Harare`);

  startTimers();

  const server = app.listen(PORT, () => {
    console.log('');
    console.log('  \u2588\u2588\u2588 Famba \u2014 WhatsApp ride-hailing for Zimbabwe');
    console.log(`  \u2588\u2588\u2588 listening on http://localhost:${PORT}`);
    console.log(`  \u2588\u2588\u2588 whatsapp provider: ${wa.providerName()}${wa.configured() ? ' (live)' : ' (simulator)'}`);
    console.log(`  \u2588\u2588\u2588 gazetteer: ${geo.allPlaces().length} places across ${Object.keys(geo.CITIES).length} cities`);
    console.log('');
  });

  const shutdown = () => {
    console.log('\n[famba] shutting down, flushing store…');
    db.persistNow();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}

if (require.main === module) boot();

module.exports = { app, boot };
