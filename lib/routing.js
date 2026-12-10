/**
 * Famba — road routing for turn-by-turn voice directions.
 *
 * The hand-drawn map has no road graph, so real directions come from an OSRM
 * routing server over OpenStreetMap data. The browser never talks to it: drivers
 * ask Famba, Famba asks OSRM. That keeps one place to cache, rate-limit and swap
 * the provider.
 *
 *   ROUTING_URL   default https://router.project-osrm.org  (a free demo server:
 *                 fine to launch, but self-host OSRM or pay for a provider before
 *                 you carry real volume)
 */
'use strict';

const BASE = () => (process.env.ROUTING_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
const TTL_MS = 60 * 1000;
const cache = new Map();

/** Reduce an OSRM response to just what the voice guide needs. */
function parse(json) {
  const route = json && json.routes && json.routes[0];
  if (!route || !route.geometry || !Array.isArray(route.geometry.coordinates)) throw new Error('No route found');
  const leg = route.legs && route.legs[0];
  const steps = ((leg && leg.steps) || []).map((s) => ({
    type: s.maneuver && s.maneuver.type,
    modifier: s.maneuver && s.maneuver.modifier,
    exit: s.maneuver && s.maneuver.exit,
    name: s.name || s.ref || '',
    distanceM: Math.round(s.distance || 0),
    location: s.maneuver && s.maneuver.location,
  })).filter((s) => Array.isArray(s.location));
  return {
    distanceM: Math.round(route.distance),
    durationS: Math.round(route.duration),
    geometry: route.geometry.coordinates,
    steps,
  };
}

function key(a, b) {
  const r = (n) => n.toFixed(4);
  return [r(a.lat), r(a.lng), r(b.lat), r(b.lng)].join(',');
}

async function route(from, to, opts) {
  const o = opts || {};
  const doFetch = o.fetch || fetch;
  const k = key(from, to);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  const url = `${BASE()}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?steps=true&overview=full&geometries=geojson&continue_straight=false`;
  const res = await doFetch(url, { headers: { 'User-Agent': 'Famba/1.0 (ride-hailing; contact via famba site)' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('Routing service returned ' + res.status);
  const value = parse(await res.json());

  if (cache.size > 200) cache.delete(cache.keys().next().value);
  cache.set(k, { at: Date.now(), value });
  return value;
}

module.exports = { route, parse, key };
