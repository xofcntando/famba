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
const admin = require('./lib/admin');
const routing = require('./lib/routing');
const features = require('./lib/features');
const kyc = require('./lib/kyc');
const webauth = require('./lib/webauth');
const join = require('./lib/join');
const licence = require('./lib/licence');
const reverse = require('./lib/reverse');

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.disable('x-powered-by');
app.use(compression());

/* Baseline security headers. No CSP on purpose: the pages use inline scripts and Google Fonts. */
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=()',
    'Strict-Transport-Security': 'max-age=15552000',
  });
  next();
});

/* Webhook signatures are computed over the exact bytes sent, so keep them. */
const keepRaw = (req, res, buf) => { if (req.originalUrl.startsWith('/api/whatsapp/')) req.rawBody = buf; };
app.use(express.json({ limit: '256kb', verify: keepRaw }));
app.use(express.urlencoded({ extended: false, verify: keepRaw }));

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
    storage: db.useMongo() ? 'mongodb' : 'file',
  });
});

app.get('/api/config', (req, res) => {
  const s = db.data.settings;
  res.json({
    brand: { name: 'Famba', by: 'NK-Brands / NtandoKelly-Mods', tagline: 'Name your fare. Ride in minutes.' },
    provider: wa.providerName(),
    providerConfigured: wa.configured(),
    settings: s,
    platform: { feePct: s.commissionPct, subscriptionUsd: s.subscriptionCents / 100, subscriptionDays: s.subscriptionDays, trialDays: s.trialDays, innbucksNumber: s.innbucksNumber },
    fare: geo.FARE,
    whatsapp: join.info(),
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
    .map((d) => ({ ...drivers.publicView(d), phone: maskPhone(d.phone), innbucks: undefined, feeOwedCents: undefined, available: drivers.isAvailable(d) }))
    .sort((a, b) => (b.available ? 1 : 0) - (a.available ? 1 : 0) || b.trips - a.trips);
  res.json({ count: list.length, drivers: list });
});

function maskPhone(p) {
  const x = String(p || '');
  return x.length > 6 ? x.slice(0, 6) + '***' + x.slice(-2) : '***';
}

/** Driver-only actions need the token issued at registration/login. */
function driverAuth(req, res, next) {
  const d = drivers.byId(req.params.id);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  if (!drivers.authorized(d, req.get('x-driver-token'))) return res.status(401).json({ error: 'Please log in again' });
  req.driver = d;
  next();
}

const adminAuth = admin.middleware;

/** Is this request from an admin, or from a verified driver who may see exact pickups? */
function isAdminReq(req) {
  return admin.enabled() && admin.valid(req.get('x-admin-token'));
}
function isWorkingDriverReq(req) {
  const tok = req.get('x-driver-token');
  if (!tok) return false;
  return drivers.all().some((d) => d.verified && kyc.ok(d) && drivers.authorized(d, tok));
}

/* The live stream is public, so only coarse, non-personal events go out on it. */
events.setFilter((type, p) => {
  if (type.startsWith('ride:') || type === 'rides:expired') {
    const v = (p && p.ride) || p || {};
    return { id: v.id, status: v.status, city: v.city };
  }
  if (type === 'driver:online' || type === 'driver:offline' || type === 'driver:location' || type === 'driver:presence' || type === 'driver:joined') {
    return p && p.id ? { id: p.id, name: p.name, city: p.city, location: p.location, locationAt: p.locationAt,
      locationSource: p.locationSource, heading: p.heading, speedKmh: p.speedKmh, accuracyM: p.accuracyM } : null;
  }
  if (type === 'presence:sweep') return p;
  /* The simulator chat window is the only consumer of message events, and it only exists in simulator mode. */
  if ((type === 'wa:out' || type === 'wa:in') && wa.providerName() === 'famba') return p;
  return null; // sos, payments, kyc, licence...: never on a public stream
});

app.post('/api/admin/login', (req, res) => {
  try {
    const b = req.body || {};
    res.json({ ok: true, token: admin.login(req.ip, String(b.username || ''), String(b.password || '')) });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post('/api/admin/logout', (req, res) => {
  admin.logout(req.get('x-admin-token'));
  res.json({ ok: true });
});

/* ------------------------------------------------- join on WhatsApp (QR) */

app.get('/api/whatsapp/join', (req, res) => res.json(join.info()));

app.get('/api/whatsapp/qr.svg', async (req, res) => {
  const svg = await join.qrSvg(req.query.kind === 'passenger' ? 'passenger' : 'driver');
  if (!svg) return res.status(404).json({ error: 'WHATSAPP_NUMBER is not set' });
  res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
});

/* ----------------- web access proven by a code sent to the driver's WhatsApp */

/**
 * Always answers the same way, so it cannot be used to find out which numbers
 * are drivers. The website then asks for the code.
 */
app.post('/api/drivers/whatsapp/code', async (req, res) => {
  try {
    const phone = drivers.normPhone((req.body || {}).phone);
    const code = webauth.issue(phone, req.ip);
    const text = `Your Famba code is *${code}*. It works for 10 minutes. If you did not ask for it, ignore this message.`;
    const r = await wa.send(phone, text, { otpCode: code });
    res.json({ ok: true, delivered: r.ok !== false, provider: wa.providerName(), minutes: Math.round(webauth.CODE_TTL_MS / 60000) });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

/**
 * A right code for a registered number logs the driver in. A right code for a
 * new number returns a one-use proof that /api/drivers/register insists on.
 */
app.post('/api/drivers/whatsapp/verify', (req, res) => {
  const b = req.body || {};
  const phone = drivers.normPhone(b.phone);
  if (!phone || !webauth.check(phone, b.code)) return res.status(401).json({ error: 'That code is wrong or has expired. Ask for a new one.' });
  const d = drivers.byPhone(phone);
  if (d && (d.verified || d.pinHash)) {
    drivers.openWebSession(d);
    return res.json({ ok: true, status: 'logged_in', token: d.token, driver: drivers.publicView(d) });
  }
  res.json({ ok: true, status: 'new', phone, proof: webauth.makeProof(phone), draft: d ? { name: d.name, vehicle: d.vehicle, plate: d.plate, city: d.city } : null });
});

/** Register a real driver. The WhatsApp number must be proven first (see above). */
app.post('/api/drivers/register', (req, res) => {
  try {
    const b = req.body || {};
    const phone = drivers.normPhone(b.phone);
    if (!phone || !webauth.consumeProof(phone, b.proof)) {
      return res.status(403).json({ error: 'Confirm your WhatsApp number first: we send you a code.' });
    }
    const d = drivers.register(b);
    res.json({ ok: true, token: d.token, driver: drivers.publicView(d) });
  } catch (e) { res.status(422).json({ error: e.message }); }
});

const pinFails = new Map(); // phone -> [timestamps]
app.post('/api/drivers/login', (req, res) => {
  const phone = drivers.normPhone((req.body || {}).phone) || 'x';
  const t = Date.now();
  const recent = (pinFails.get(phone) || []).filter((x) => t - x < 15 * 60000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Too many wrong PINs. Log in with a WhatsApp code instead.' });
  try {
    const d = drivers.login((req.body || {}).phone, (req.body || {}).pin);
    pinFails.delete(phone);
    res.json({ ok: true, token: d.token, driver: drivers.publicView(d) });
  } catch (e) { recent.push(t); pinFails.set(phone, recent); res.status(401).json({ error: e.message }); }
});

/** The driver's own account, including what they owe the platform. */
app.get('/api/drivers/:id/me', driverAuth, (req, res) => {
  const d = req.driver;
  const s = db.data.settings;
  res.json({
    driver: drivers.publicView(d),
    subscription: { priceUsd: s.subscriptionCents / 100, days: s.subscriptionDays, paidUntil: d.paidUntil || 0, daysLeft: drivers.subscriptionDaysLeft(d), active: drivers.subscriptionActive(d), payTo: s.innbucksNumber },
    payments: db.data.payments.filter((p) => p.driverId === d.id).slice(-10).reverse(),
  });
});

app.post('/api/drivers/:id/pay', driverAuth, (req, res) => {
  try {
    const p = drivers.reportPayment(req.driver, req.body.reference, Math.round(Number(req.body.amountUsd) * 100));
    res.json({ ok: true, payment: p });
  } catch (e) { res.status(422).json({ error: e.message }); }
});

app.post('/api/drivers/:id/online', driverAuth, (req, res) => {
  const d = req.driver;
  try { drivers.setOnline(d, true); } catch (e) { return res.status(402).json({ error: e.message }); }
  events.emit('driver:online', drivers.safeView(d));
  res.json({ ok: true, driver: drivers.publicView(d) });
});

app.post('/api/drivers/:id/offline', driverAuth, (req, res) => {
  const d = req.driver;
  drivers.setOnline(d, false);
  events.emit('driver:offline', drivers.safeView(d));
  res.json({ ok: true, driver: drivers.publicView(d) });
});

/* Admin: confirm InnBucks fee payments (check your InnBucks wallet, then confirm). */
app.get('/api/admin/payments', adminAuth, (req, res) => {
  res.json({ payments: db.data.payments.slice().reverse(), drivers: drivers.all().map((d) => ({ id: d.id, name: d.name, phone: d.phone, city: d.city, paidUntil: d.paidUntil || 0, subscriptionActive: drivers.subscriptionActive(d), daysLeft: drivers.subscriptionDaysLeft(d), trips: d.trips })) });
});
app.post('/api/admin/payments/:id/confirm', adminAuth, (req, res) => {
  try { res.json({ ok: true, payment: drivers.confirmPayment(req.params.id) }); } catch (e) { res.status(422).json({ error: e.message }); }
});
app.post('/api/admin/payments/:id/reject', adminAuth, (req, res) => {
  try { res.json({ ok: true, payment: drivers.rejectPayment(req.params.id) }); } catch (e) { res.status(422).json({ error: e.message }); }
});
app.delete('/api/admin/drivers/:id', adminAuth, (req, res) => {
  const i = drivers.all().findIndex((d) => d.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Driver not found' });
  kyc.purge(drivers.all()[i]);
  drivers.all().splice(i, 1);
  db.save();
  res.json({ ok: true });
});

const GENERIC_PIN = /^(?:my |your |shared |current )?location$|^shared pin$/i;
const refinedAt = new WeakMap();

/** Replace a rough GPS label with the real road and suburb once OpenStreetMap answers. */
function refineName(d, lat, lng, known) {
  if (known) return;
  const last = refinedAt.get(d) || 0;
  if (Date.now() - last < 15000) return; // one lookup per driver per 15 s is plenty
  refinedAt.set(d, Date.now());
  reverse.lookup(lat, lng).then((label) => {
    if (!label || !d.location || d.locationSource !== 'gps') return;
    if (geo.haversineKm(d.location, { lat, lng }) > 0.3) return; // they have moved on, the next fix will name it
    d.location.name = label;
    db.save();
    events.emit('driver:location', drivers.safeView(d));
  }).catch(() => {});
}

/**
 * The "AI got my location" endpoint. Accepts either a place name or raw
 * coordinates and normalises both through the same gazetteer the WhatsApp bot
 * uses, so the console and the chat can never disagree about where a driver is.
 */
app.post('/api/drivers/:id/location', driverAuth, async (req, res) => {
  const d = req.driver;

  const { lat, lng, name, place, live, accuracy, heading, speed } = req.body || {};
  let resolved = null;

  if (lat != null && lng != null) {
    const la = Number(lat);
    const ln = Number(lng);
    // Reject junk, and the (0,0) "null island" some phones report before they have a fix.
    if (!isFinite(la) || !isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180 || (la === 0 && ln === 0)) {
      return res.status(422).json({ error: 'That location is not valid' });
    }

    if (live) {
      // Real GPS from the driver's phone. Phones can fire several fixes a second, so
      // drop anything that arrives faster than we could usefully show it.
      const gap = Date.now() - (d.locationAt || 0);
      if (d.locationSource === 'gps' && gap < 1500) return res.json({ ok: true, throttled: true, driver: drivers.publicView(d) });
      /* Name it from what we already know right now, then upgrade the label from
       * OpenStreetMap in the background so a slow lookup never delays a GPS fix. */
      const known = reverse.cached(la, ln);
      resolved = { name: known || reverse.fallbackLabel({ lat: la, lng: ln }, d.city), lat: la, lng: ln, city: d.city };
      drivers.touchLocation(d, resolved, 'gps', {
        accuracyM: accuracy != null ? Number(accuracy) : null,
        heading: heading != null && heading !== '' ? Number(heading) : null,
        speedMps: speed != null && speed !== '' ? Number(speed) : null,
      });
      refineName(d, la, ln, known);
    } else {
      const given = String(name || '').trim();
      resolved = { name: given && !GENERIC_PIN.test(given) ? given : await reverse.nameFor({ lat: la, lng: ln }, d.city), lat: la, lng: ln, city: d.city };
      drivers.touchLocation(d, resolved, 'pin');
    }
  } else {
    const q = place || name || '';
    const r = geo.resolve(q, { city: d.city });
    if (!r.ok) return res.status(422).json({ error: 'Could not resolve that place', reason: r.reason, candidates: r.candidates || [] });
    resolved = r.place;
    drivers.touchLocation(d, r.place, r.how === 'coords' ? 'pin' : 'text');
  }

  conversation.pushDriverLocation(d).catch(() => {});

  // Tell the driver's own phone how close they are to the current stop, so arrival
  // is judged on the same numbers the passenger sees.
  const ride = rides.activeForDriver(d.id);
  let proximity = null;
  if (ride && ['accepted', 'arrived', 'started'].includes(ride.status)) {
    const target = ride.status === 'started' ? ride.dropoff : ride.pickup;
    proximity = { rideId: ride.id, stage: ride.status === 'started' ? 'dropoff' : 'pickup', metres: Math.round(geo.haversineKm(resolved, target) * 1000) };
  }
  res.json({ ok: true, resolved, proximity, driver: drivers.publicView(d) });
});

/**
 * Turn-by-turn route for the driver's current leg: to the pickup once the
 * passenger has chosen them, then to the drop-off once the trip starts. The
 * server picks both ends itself, so this cannot be used as an open routing proxy.
 */
const routeLog = new Map();
app.post('/api/drivers/:id/route', driverAuth, async (req, res) => {
  const d = req.driver;
  try {
    const last = routeLog.get(d.id) || 0;
    if (Date.now() - last < 5000) return res.status(429).json({ error: 'Slow down' });
    routeLog.set(d.id, Date.now());

    const ride = rides.activeForDriver(d.id);
    if (!ride || !['accepted', 'started'].includes(ride.status)) return res.status(409).json({ error: 'No trip to navigate' });
    if (!d.location) return res.status(409).json({ error: 'Share your location first' });
    const stage = ride.status === 'started' ? 'dropoff' : 'pickup';
    const target = stage === 'dropoff' ? ride.dropoff : ride.pickup;

    const out = await routing.route({ lat: d.location.lat, lng: d.location.lng }, { lat: target.lat, lng: target.lng });
    res.json({ ok: true, rideId: ride.id, stage, target: { name: target.name, lat: target.lat, lng: target.lng }, route: out });
  } catch (e) {
    res.status(502).json({ error: 'Directions are unavailable right now' });
  }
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
  const precise = isAdminReq(req) || isWorkingDriverReq(req);
  const list = rides.list({ status: req.query.status, city: req.query.city, limit: Math.min(100, Number(req.query.limit || 50)) });
  res.json({ rides: list.map((v) => rides.redact(v, precise)) });
});

app.get('/api/rides/:id', (req, res) => {
  const r = rides.byId(req.params.id);
  if (!r) return res.status(404).json({ error: 'Ride not found' });
  /* The full ride (pickup code, exact points) goes only to its own passenger, an admin,
   * or a verified driver. Anyone else gets the redacted public view. */
  const own = rides.passengerAuthorized(r, req.get('x-passenger-token'));
  if (own || isAdminReq(req)) return res.json(rides.view(r));
  res.json(rides.redact(rides.view(r), isWorkingDriverReq(req)));
});

/* ------------------------------------------------------- driver KYC (web) */

/* KYC documents are sensitive. WhatsApp-only drivers have no web token, and the
 * generic driverAuth lets those through, so KYC requires a real token. */
function driverTokenAuth(req, res, next) {
  const d = drivers.byId(req.params.id);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  const t = String(req.get('x-driver-token') || '');
  if (!d.token || t.length !== d.token.length || !require('crypto').timingSafeEqual(Buffer.from(t), Buffer.from(d.token))) {
    return res.status(401).json({ error: 'Please log in again' });
  }
  req.driver = d;
  next();
}

function kycSelf(d) {
  const sum = kyc.publicSummary(d);
  const id = (d.kyc && d.kyc.idNumber) || '';
  sum.idNumberMasked = id ? '***' + id.slice(-5) : '';
  sum.docsInfo = kyc.DOCS.map((x) => ({ kind: x.kind, label: x.label, done: sum.docs.includes(x.kind) }));
  sum.message = ['pending', 'rejected', 'incomplete'].includes(sum.status) ? kyc.blockMessage(d) : '';
  return sum;
}

app.get('/api/drivers/:id/kyc', driverTokenAuth, (req, res) => res.json(kycSelf(req.driver)));

app.post('/api/drivers/:id/kyc/idnumber', driverTokenAuth, (req, res) => {
  const d = req.driver;
  if (kyc.status(d) === 'approved' || kyc.status(d) === 'pending') return res.status(409).json({ error: 'Your documents are already submitted' });
  try {
    if (!d.kycStatus || d.kycStatus === 'legacy' || d.kycStatus === 'rejected') kyc.begin(d);
    kyc.setIdNumber(d, (req.body || {}).idNumber);
    res.json(kycSelf(d));
  } catch (e) { res.status(422).json({ error: e.message }); }
});

app.post('/api/drivers/:id/kyc/submit', driverTokenAuth, (req, res) => {
  const d = req.driver;
  if (kyc.status(d) === 'approved' || kyc.status(d) === 'pending') return res.status(409).json({ error: 'Your documents are already submitted' });
  try { kyc.submit(d); res.json(kycSelf(d)); } catch (e) { res.status(422).json({ error: e.message }); }
});

/* The image itself is the request body (Content-Type image/jpeg|png|webp). */
app.post('/api/drivers/:id/kyc/:kind', driverTokenAuth,
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '8mb' }), (req, res) => {
    const d = req.driver;
    if (kyc.status(d) === 'approved' || kyc.status(d) === 'pending') return res.status(409).json({ error: 'Your documents are already submitted' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(415).json({ error: 'Send the photo as a JPEG, PNG or WebP image' });
    try {
      if (!d.kycStatus || d.kycStatus === 'legacy' || d.kycStatus === 'rejected') kyc.begin(d);
      kyc.saveImage(d, req.params.kind, req.body);
      res.json(kycSelf(d));
    } catch (e) { res.status(422).json({ error: e.message }); }
  });

/* Admin review queue. Images are streamed only to a logged-in admin. */
app.get('/api/admin/kyc', adminAuth, (req, res) => {
  res.json({ drivers: kyc.queue(String(req.query.status || 'pending')) });
});
app.get('/api/admin/kyc/:id/:kind', adminAuth, (req, res) => {
  const d = drivers.byId(req.params.id);
  const img = d && kyc.KINDS.includes(req.params.kind) ? kyc.readImage(d, req.params.kind) : null;
  if (!img) return res.status(404).json({ error: 'Document not found' });
  res.set({ 'Content-Type': img.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.send(img.buf);
});
app.post('/api/admin/kyc/:id/approve', adminAuth, (req, res) => {
  try { res.json({ ok: true, driver: kyc.adminView(kyc.approve(drivers.byId(req.params.id), 'admin')) }); } catch (e) { res.status(422).json({ error: e.message }); }
});
app.post('/api/admin/kyc/:id/reject', adminAuth, (req, res) => {
  const b = req.body || {};
  if (!String(b.reason || '').trim()) return res.status(422).json({ error: 'Say why, so the driver knows what to fix' });
  try { res.json({ ok: true, driver: kyc.adminView(kyc.reject(drivers.byId(req.params.id), b.reason, b.redo, 'admin')) }); } catch (e) { res.status(422).json({ error: e.message }); }
});

/* Shared trip: what a family member sees. No phone numbers, no earnings. */
app.get('/api/track/:token', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  const v = features.trackView(req.params.token);
  if (!v) return res.status(404).json({ error: 'This trip link has expired or does not exist.' });
  res.json(v);
});
app.get('/t/:token', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  res.sendFile(path.join(__dirname, 'public', 'track.html'));
});

/* ------------------------------------------------------------ driver licence */

/* Public check: 60 lookups a minute per address, so numbers cannot be guessed at speed. */
const licenceHits = new Map();
function licenceThrottled(ip) {
  const t = Date.now();
  const hits = (licenceHits.get(ip) || []).filter((x) => t - x < 60000);
  hits.push(t);
  licenceHits.set(ip, hits);
  if (licenceHits.size > 5000) for (const [k, v] of licenceHits) if (!v.length || t - v[v.length - 1] > 60000) licenceHits.delete(k);
  return hits.length > 60;
}

app.get('/api/licence/:number', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  if (licenceThrottled(req.ip)) return res.status(429).json({ error: 'Too many lookups. Try again in a minute.' });
  const d = licence.byNumber(req.params.number);
  const v = d && licence.publicView(d);
  if (!v) return res.status(404).json({ error: 'No Famba licence matches that number.' });
  res.json(v);
});
app.get('/api/licence/:number/qr.svg', async (req, res) => {
  const d = licence.byNumber(req.params.number);
  if (!d) return res.status(404).end();
  const svg = await require('qrcode').toString(licence.url(d.licence.number), { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#08081A', light: '#FFFFFF' } });
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
});
app.get('/l/:number', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  res.sendFile(path.join(__dirname, 'public', 'licence.html'));
});

/* A driver's own licence. Verified drivers from before licences existed get theirs on first look. */
app.get('/api/drivers/:id/licence', driverAuth, (req, res) => {
  licence.ensure(req.driver);
  res.json({ licence: licence.ownerView(req.driver) });
});

app.get('/api/admin/licences', adminAuth, (req, res) => res.json({ licences: licence.list() }));
function licenceAdmin(fn) {
  return (req, res) => {
    const d = drivers.byId(req.params.id);
    if (!d) return res.status(404).json({ error: 'Driver not found' });
    try { fn(d, req.body || {}); res.json({ ok: true, licence: licence.ownerView(d) }); }
    catch (e) { res.status(422).json({ error: e.message }); }
  };
}
app.post('/api/admin/licence/:id/issue', adminAuth, licenceAdmin((d) => licence.issue(d, 'admin')));
app.post('/api/admin/licence/:id/renew', adminAuth, licenceAdmin((d) => licence.renew(d, 'admin')));
app.post('/api/admin/licence/:id/revoke', adminAuth, licenceAdmin((d, b) => licence.revoke(d, b.reason, 'admin')));
app.post('/api/admin/licence/:id/reinstate', adminAuth, licenceAdmin((d) => licence.reinstate(d, 'admin')));

/* Admin: SOS alerts raised from WhatsApp. */
app.get('/api/admin/sos', adminAuth, (req, res) => {
  res.json({ alerts: features.sosAll().slice().reverse().slice(0, 100) });
});
app.post('/api/admin/sos/:id/resolve', adminAuth, (req, res) => {
  try { res.json({ ok: true, alert: features.resolveSos(req.params.id) }); } catch (e) { res.status(404).json({ error: e.message }); }
});

/* A tiny in-memory throttle: every booking pings real drivers on WhatsApp, so
 * one address must not be able to spam them. */
const bookingLog = new Map();
function bookingThrottled(ip) {
  const t = Date.now();
  const recent = (bookingLog.get(ip) || []).filter((x) => t - x < 15 * 60 * 1000);
  if (recent.length >= 6) { bookingLog.set(ip, recent); return true; }
  recent.push(t);
  bookingLog.set(ip, recent);
  return false;
}

/** Passenger booking from the website. No WhatsApp account needed. */
app.post('/api/rides', async (req, res) => {
  try {
    const b = req.body || {};
    if (bookingThrottled(req.ip)) return res.status(429).json({ error: 'Too many requests. Please wait a few minutes and try again.' });

    const name = String(b.passengerName || '').trim().slice(0, 40);
    if (name.length < 2) return res.status(422).json({ error: 'Enter your name', field: 'name' });
    const phone = drivers.normPhone(b.passengerPhone);
    if (!phone) return res.status(422).json({ error: 'Enter a valid Zimbabwe mobile number, e.g. 0771234567', field: 'phone' });
    const open = rides.activeForContact(phone);
    if (open) return res.status(409).json({ error: 'You already have a ride in progress', rideId: open.id });

    const city = (b.city || 'harare').toLowerCase();
    let a;
    if (b.pickup && b.pickup.lat != null) {
      const la = Number(b.pickup.lat), ln = Number(b.pickup.lng);
      if (!isFinite(la) || !isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180 || (la === 0 && ln === 0)) {
        return res.status(422).json({ error: 'Pickup location is not valid', field: 'from' });
      }
      // A real GPS pin has no name. Tell the driver which area it is in.
      const label = 'My location (' + (await reverse.nameFor({ lat: la, lng: ln }, city)) + ')';
      a = { ok: true, place: { name: label, lat: la, lng: ln, city } };
    } else {
      a = geo.resolve(b.from || '', { city });
    }
    const z = geo.resolve(b.to || '', { city });
    if (!a.ok) return res.status(422).json({ error: 'Pickup not understood', field: 'from', candidates: a.candidates || [] });
    if (!z.ok) return res.status(422).json({ error: 'Drop-off not understood', field: 'to', candidates: z.candidates || [] });
    if (!isFinite(a.place.lat) || !isFinite(a.place.lng)) return res.status(422).json({ error: 'Pickup location is not valid', field: 'from' });

    const ride = rides.create({
      channel: 'web',
      pickup: a.place,
      dropoff: z.place,
      contactPhone: phone,
      passengerName: name,
      fareUsd: b.fareUsd,
      payment: ['cash', 'zig', 'innbucks', 'ecocash'].includes(b.payment) ? b.payment : 'cash',
      note: String(b.note || '').slice(0, 140),
    });

    const offers = rides.broadcast(ride);
    for (const o of offers) await conversation.notifyDriverOffer(o, ride);

    // The token is shown once, here. Only this browser can choose, cancel or rate the ride.
    res.status(201).json({ ride: rides.view(ride), offersSent: offers.length, passengerToken: ride.passengerToken });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** Passenger-only actions need the secret token issued when the ride was booked. */
function passengerRide(fn) {
  return rideAction(async (r, b, req) => {
    if (!rides.passengerAuthorized(r, req.get('x-passenger-token') || b.passengerToken)) {
      const e = new Error('This ride belongs to another browser. Book a new ride.');
      e.status = 403;
      throw e;
    }
    return fn(r, b, req);
  });
}

function rideAction(fn) {
  return async (req, res) => {
    const r = rides.byId(req.params.id);
    if (!r) return res.status(404).json({ error: 'Ride not found' });
    try {
      const out = await fn(r, req.body || {}, req);
      res.json({ ok: true, ride: rides.view(out || rides.byId(r.id)) });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  };
}

/** Driver-side ride actions need that driver's own login token (or the admin key). */
function driverActs(r, driver, req) {
  if (process.env.ADMIN_KEY && req.get('x-admin-key') === process.env.ADMIN_KEY) return;
  const tok = req.get('x-driver-token');
  if (!driver || !driver.token || !tok || driver.token !== tok) {
    const e = new Error('Please log in again as the driver');
    e.status = 401;
    throw e;
  }
}

app.post('/api/rides/:id/accept', rideAction(async (r, b, req) => {
  const d = drivers.byId(b.driverId);
  if (!d) throw new Error('Driver not found');
  driverActs(r, d, req);
  const out = rides.acceptOffer(r.id, d.id);
  await conversation.notifyPassengerOffers(out.ride);
  return out.ride;
}));

app.post('/api/rides/:id/counter', rideAction(async (r, b, req) => {
  const d = drivers.byId(b.driverId);
  if (!d) throw new Error('Driver not found');
  driverActs(r, d, req);
  rides.counterOffer(r.id, d.id, Number(b.priceUsd));
  await conversation.notifyPassengerOffers(rides.byId(r.id));
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/choose', passengerRide(async (r, b) => {
  const offer = rides.chooseOffer(r.id, b.offerId);
  const d = drivers.byId(offer.driverId);
  await conversation.notifyPassengerAccepted(rides.byId(r.id), d);
  await conversation.notifyDriverAccepted(rides.byId(r.id), d);
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/cancel', rideAction(async (r, b, req) => {
  const isAdmin = !!process.env.ADMIN_KEY && req.get('x-admin-key') === process.env.ADMIN_KEY;
  if (!isAdmin && !rides.passengerAuthorized(r, req.get('x-passenger-token') || b.passengerToken)) {
    const e = new Error('Only the passenger who booked this ride can cancel it here');
    e.status = 403;
    throw e;
  }
  rides.cancel(r.id, isAdmin ? 'dispatch' : 'passenger', b.reason || 'via website');
  if (r.passengerPhone) await conversation.say(r.passengerPhone, '\u274c This ride was cancelled.');
  if (r.driverPhone) await conversation.say(r.driverPhone, '\u274c This ride was cancelled.');
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/rate', passengerRide(async (r, b) => {
  const out = rides.rateDriver(r.id, b.stars);
  if (r.driverPhone) await conversation.say(r.driverPhone, `\u2b50 The passenger rated you *${out.ride.passengerRating}/5*. Your average is now *${out.average}\u2605*.`);
  return out.ride;
}));

app.post('/api/rides/:id/arrive', rideAction(async (r, b, req) => {
  driverActs(r, drivers.byId(r.driverId), req);
  rides.transition(r.id, 'arrived', 'Driver at pickup');
  if (r.passengerPhone) await conversation.say(r.passengerPhone, `\ud83d\ude97 Your driver has arrived at *${r.pickup.name}*. Code *${r.code}*.`);
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/start', rideAction(async (r, b, req) => {
  driverActs(r, drivers.byId(r.driverId), req);
  rides.transition(r.id, 'started', 'Trip started');
  if (r.passengerPhone) await conversation.say(r.passengerPhone, '\u25b6\ufe0f Trip started. Enjoy the ride.');
  return rides.byId(r.id);
}));

app.post('/api/rides/:id/complete', rideAction(async (r, b, req) => {
  driverActs(r, drivers.byId(r.driverId), req);
  rides.transition(r.id, 'completed', 'Trip completed');
  if (r.passengerPhone) {
    await conversation.say(r.passengerPhone,
      `\u2705 You have arrived at *${r.dropoff.name}*.\n\nTotal: *$${r.fareUsd.toFixed(2)}* (ZiG ${geo.toZig(r.fareUsd)}).\n` +
      (r.payment === 'innbucks' && drivers.byId(r.driverId) && drivers.byId(r.driverId).innbucks ? `Pay your driver by InnBucks: *${drivers.byId(r.driverId).innbucks}*\n` : '') +
      `\nReply with a rating 1\u20135 for your driver.`);
  }
  return rides.byId(r.id);
}));

/* ------------------------------------------------------------------- stats */

app.get('/api/stats', (req, res) => {
  res.json({ rides: rides.stats(), drivers: drivers.stats(), settings: db.data.settings });
});

/* ---------------------------------------------------------------- messages */

app.get('/api/messages', adminAuth, (req, res) => {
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

/**
 * Meta signs every webhook with the app secret (X-Hub-Signature-256). With
 * WA_APP_SECRET set, unsigned or wrongly signed posts are refused, so nobody
 * can pose as a customer or driver by posting to this URL.
 */
function metaSignatureOk(req) {
  const secret = process.env.WA_APP_SECRET;
  if (!secret) {
    if (wa.providerName() === 'meta' && !metaSignatureOk.warned) {
      metaSignatureOk.warned = true;
      console.warn('[famba] WA_APP_SECRET is not set: WhatsApp webhooks are NOT signature-checked. Set it before going live.');
    }
    return true;
  }
  const given = String(req.get('x-hub-signature-256') || '');
  const want = 'sha256=' + require('crypto').createHmac('sha256', secret).update(req.rawBody || Buffer.alloc(0)).digest('hex');
  return given.length === want.length && require('crypto').timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

app.post('/api/whatsapp/webhook', async (req, res) => {
  if (!metaSignatureOk(req)) return res.status(401).send('Bad signature');
  // Meta retries aggressively on non-200, so acknowledge before we work.
  res.status(200).send('EVENT_RECEIVED');
  try {
    const msgs = wa.parseMeta(req.body || {});
    for (const m of msgs) await conversation.handle(m);
  } catch (e) {
    console.error('[famba] webhook error:', e.message);
  }
});

/** Twilio signs url + sorted POST params with the auth token (X-Twilio-Signature). */
function twilioSignatureOk(req) {
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!token) return true;
  const base = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '') + '/api/whatsapp/twilio';
  const body = req.body || {};
  const data = base + Object.keys(body).sort().map((k) => k + body[k]).join('');
  const want = require('crypto').createHmac('sha1', token).update(data).digest('base64');
  const given = String(req.get('x-twilio-signature') || '');
  return given.length === want.length && require('crypto').timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

app.post('/api/whatsapp/twilio', async (req, res) => {
  if (!twilioSignatureOk(req)) return res.status(401).send('Bad signature');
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
  /* The simulator lets the caller pose as ANY phone number. It exists for demos
   * and tests only: once a real WhatsApp provider is live it is switched off
   * (set SIM_ENABLED=true to override, e.g. on a staging copy). */
  if (wa.providerName() !== 'famba' && !/^(1|true|yes)$/i.test(String(process.env.SIM_ENABLED || ''))) {
    return res.status(404).json({ error: 'The simulator is disabled on this server.' });
  }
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
  /* Photos for the KYC flow, simulator only (real providers send media ids). */
  if (b.type === 'image' && typeof b.imageBase64 === 'string' && wa.providerName() === 'famba') {
    msg.type = 'image';
    msg.media = { provider: 'sim', base64: b.imageBase64.replace(/^data:[^,]*,/, '') };
  }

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

async function boot() {
  const backend = await db.init();
  console.log('[famba] storage: ' + backend.backend + (backend.db ? ' (' + backend.db + ')' : ''));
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
    db.close().finally(() => server.close(() => process.exit(0)));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}

if (require.main === module) boot().catch((e) => { console.error('[famba] failed to start:', e.message); process.exit(1); });

module.exports = { app, boot };
