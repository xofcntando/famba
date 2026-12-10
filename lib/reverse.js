/**
 * Famba - turn coordinates into names people recognise.
 *
 * The gazetteer only knows ~190 places, so a GPS fix 3 km from the nearest one
 * used to be labelled "Near Ascot" no matter where the driver really was. This
 * asks OpenStreetMap (Nominatim) for the real road and suburb, e.g.
 * "Enterprise Road, Highlands", and falls back to the gazetteer, with a distance
 * and compass direction, when the lookup is offline or slow.
 *
 * Etiquette for the free Nominatim server (usage policy): one request a second,
 * a real User-Agent, cache results. All three are enforced here. Set
 * REVERSE_URL to a self-hosted Nominatim or a paid provider for real volume,
 * REVERSE_CONTACT to an email address, and REVERSE_DISABLED=1 to switch it off.
 */
'use strict';

const geo = require('./geo');

const URL_BASE = process.env.REVERSE_URL || 'https://nominatim.openstreetmap.org/reverse';
const CONTACT = process.env.REVERSE_CONTACT || process.env.ADMIN_EMAIL || 'https://github.com/xofcntando/famba';
const MIN_GAP_MS = 1100;
const TIMEOUT_MS = 3000;
const CACHE_MAX = 3000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const QUEUE_MAX = 6;

const cache = new Map(); // "lat,lng" at ~110 m -> { at, value }
let lastCall = 0;
let queue = Promise.resolve();
let waiting = 0;

function disabled() { return process.env.REVERSE_DISABLED === '1' || process.env.REVERSE_DISABLED === 'true'; }
function key(lat, lng) { return lat.toFixed(3) + ',' + lng.toFixed(3); }

/* --------------------------------------------------------- offline fallback */

const DIRS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

function bearing(a, b) {
  const r = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

/**
 * "Highlands" when within 400 m of a known place, otherwise "2.4 km NE of
 * Highlands". Always says where the place is relative to the point, never just
 * "near", because "near" hides whether it is 300 m or 8 km.
 */
function fallbackLabel(point, city) {
  const near = geo.nearby(point, 25, city)[0];
  if (!near) return 'On the road';
  const km = geo.haversineKm(point, near);
  if (km < 0.4) return near.name;
  const dir = DIRS[Math.round(bearing(near, point) / 45) % 8];
  const dist = km < 10 ? (Math.round(km * 10) / 10) + ' km' : Math.round(km) + ' km';
  return dist + ' ' + dir + ' of ' + near.name;
}

/* ----------------------------------------------------------- label builder */

/** Suburb first, then progressively larger areas. Skips an area that merely repeats the city. */
function labelFromAddress(a) {
  if (!a) return null;
  const area = a.suburb || a.neighbourhood || a.quarter || a.residential || a.hamlet || a.village
    || (a.city_district && a.city_district !== a.city ? a.city_district : '') || a.town || a.city || '';
  const road = a.road || a.pedestrian || a.footway || '';
  if (road && area && road !== area) return road + ', ' + area;
  return area || road || null;
}

/* ----------------------------------------------------------------- lookup */

/** Cached label or null, never touches the network. */
function cached(lat, lng) {
  const hit = cache.get(key(lat, lng));
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  return null;
}

function remember(lat, lng, value) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key(lat, lng), { at: Date.now(), value });
}

async function fetchLabel(lat, lng) {
  const url = URL_BASE + '?format=jsonv2&zoom=17&addressdetails=1&accept-language=en&lat=' + lat + '&lon=' + lng;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Famba/1.0 (' + CONTACT + ')', Accept: 'application/json' } });
    if (!r.ok) return null;
    const j = await r.json();
    return labelFromAddress(j && j.address);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Real-world name for a point, or null when unavailable. Requests are queued so
 * the server never exceeds one a second, and a queue that is already long drops
 * the request instead of piling up (the next GPS fix will ask again).
 */
function lookup(lat, lng) {
  if (disabled() || !isFinite(lat) || !isFinite(lng)) return Promise.resolve(null);
  const hit = cached(lat, lng);
  if (hit) return Promise.resolve(hit);
  if (waiting >= QUEUE_MAX) return Promise.resolve(null);
  waiting += 1;
  const run = queue.then(async () => {
    try {
      const again = cached(lat, lng);
      if (again) return again;
      const wait = lastCall + MIN_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastCall = Date.now();
      const value = await fetchLabel(lat, lng);
      if (value) remember(lat, lng, value);
      return value;
    } finally { waiting -= 1; }
  });
  queue = run.catch(() => {});
  return run;
}

/**
 * A name for a point, always. Waits up to `waitMs` for OpenStreetMap, then uses
 * the gazetteer so a slow lookup never holds up a ride request.
 */
async function nameFor(point, city, waitMs) {
  const lat = Number(point.lat), lng = Number(point.lng);
  const hit = cached(lat, lng);
  if (hit) return hit;
  const timeout = new Promise((r) => setTimeout(() => r(null), waitMs == null ? 2500 : waitMs));
  const got = await Promise.race([lookup(lat, lng), timeout]);
  return got || fallbackLabel({ lat, lng }, city);
}

module.exports = { lookup, cached, nameFor, fallbackLabel, labelFromAddress, bearing };
