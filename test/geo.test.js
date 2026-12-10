/**
 * Famba — geography and fare tests.
 *
 * The gazetteer is the part of this product that has to be right in the real
 * world: if "Avondale" resolves to the wrong side of Harare, a passenger gets
 * a driver 20 km away and a fare that makes no sense. So these tests pin down
 * the actual coordinates, the actual distances, and the actual money.
 */
'use strict';

const h = require('./harness');
h.sandbox('geo');

const geo = require('../lib/geo');

h.run('geo — gazetteer', async () => {
  h.group('coverage');

  h.test('ten Zimbabwean cities are mapped', () => {
    h.eq(Object.keys(geo.CITIES).length, 10);
    for (const key of ['harare', 'bulawayo', 'mutare', 'gweru', 'masvingo', 'vicfalls']) {
      h.ok(geo.CITIES[key], 'missing city ' + key);
    }
  });

  h.test('every city has a centre inside its own bounding box', () => {
    for (const [key, c] of Object.entries(geo.CITIES)) {
      const [south, north, west, east] = c.bbox;
      h.ok(c.lat >= south && c.lat <= north, key + ' centre latitude outside bbox');
      h.ok(c.lng >= west && c.lng <= east, key + ' centre longitude outside bbox');
    }
  });

  h.test('the gazetteer holds a real gazetteer, not a handful of stubs', () => {
    const all = geo.allPlaces();
    h.ok(all.length > 120, 'expected 120+ entries, got ' + all.length);
    const places = all.filter((p) => p.kind === 'place');
    h.ok(places.length > 90, 'expected 90+ named places, got ' + places.length);
    h.ok(all.filter((p) => p.kind === 'road').length > 20, 'expected 20+ roads');
  });

  h.test('no place appears twice in the index', () => {
    const all = geo.allPlaces();
    const seen = new Set();
    for (const p of all) {
      const id = p.city + '|' + p.name + '|' + p.lat + '|' + p.lng;
      h.ok(!seen.has(id), 'duplicate index entry: ' + p.name + ' (' + p.city + ')');
      seen.add(id);
    }
  });

  h.test('every place has real coordinates and a city', () => {
    for (const p of geo.allPlaces()) {
      h.ok(typeof p.lat === 'number' && p.lat < -15 && p.lat > -23, p.name + ' has a bad latitude: ' + p.lat);
      h.ok(typeof p.lng === 'number' && p.lng > 25 && p.lng < 34, p.name + ' has a bad longitude: ' + p.lng);
      h.ok(!!p.city, p.name + ' has no city');
    }
  });

  h.test('Harare CBD sits where Harare CBD actually is', () => {
    const cbd = geo.allPlaces().find((p) => p.name === 'CBD' && p.city === 'harare');
    h.ok(cbd, 'no CBD in Harare');
    h.near(cbd.lat, -17.8292, 0.01);
    h.near(cbd.lng, 31.0522, 0.01);
  });

  h.group('distance');

  h.test('haversine matches a known Harare hop', () => {
    const avondale = { lat: -17.7975, lng: 31.0389 };
    const cbd = { lat: -17.8292, lng: 31.0522 };
    h.near(geo.haversineKm(avondale, cbd), 3.8, 0.2);
  });

  h.test('distance to self is zero', () => {
    const p = { lat: -17.8292, lng: 31.0522 };
    h.near(geo.haversineKm(p, p), 0, 0.0001);
  });

  h.test('road distance is never shorter than the straight line', () => {
    const a = { lat: -17.7975, lng: 31.0389 };
    const b = { lat: -17.9145, lng: 31.0921 };
    const straight = geo.haversineKm(a, b);
    const road = geo.roadKm(a, b);
    h.ok(road >= straight - 0.001, 'road ' + road + ' < straight ' + straight);
    h.ok(road < straight * 2, 'road detour looks absurd: ' + road + ' vs ' + straight);
  });

  h.group('traffic');

  h.test('Harare speeds reflect the actual rush hours', () => {
    h.eq(geo.avgSpeed(7), 19, 'morning peak should crawl');
    h.eq(geo.avgSpeed(17), 17, 'evening peak should crawl even more');
    h.eq(geo.avgSpeed(12), 26, 'midday should be normal');
    h.eq(geo.avgSpeed(23), 34, 'late night should fly');
  });

  h.test('an ETA is never under two minutes', () => {
    const p = { lat: -17.8292, lng: 31.0522 };
    h.ok(geo.etaMinutes(p, p, 12) >= 2);
  });

  h.test('surge is 1.0 at midday and higher at peak and at night', () => {
    h.eq(geo.surgeFor(12), 1.0);
    h.eq(geo.surgeFor(7), 1.2);
    h.eq(geo.surgeFor(17), 1.2);
    h.eq(geo.surgeFor(23), 1.4);
    h.eq(geo.surgeFor(3), 1.4);
  });

  h.test('rain adds a surcharge', () => {
    h.eq(geo.surgeFor(12, { rain: true }), 1.3);
  });

  h.group('fares');

  h.test('a short trip is charged the minimum, not the formula', () => {
    const q = geo.quote(
      { lat: -17.8292, lng: 31.0522 },
      { lat: -17.8300, lng: 31.0530 },
      { hour: 12 }
    );
    h.eq(q.suggestedUsd, geo.FARE.minimum);
    h.ok(q.rangeUsd[0] >= geo.FARE.minimum, 'range must not undercut the minimum');
  });

  h.test('a normal trip is base + distance + time', () => {
    const from = { lat: -17.8010, lng: 31.0470 };
    const to = { lat: -17.8292, lng: 31.0522 };
    const q = geo.quote(from, to, { hour: 12 });
    const b = q.breakdown;
    h.near(b.base, geo.FARE.base, 0.001);
    h.near(b.distance, q.km * geo.FARE.perKm, 0.01);
    h.near(b.time, q.minutes * geo.FARE.perMin, 0.01);
    h.near(b.surge, 1, 0.001);
    h.near(q.suggestedUsd, Math.max(geo.FARE.minimum, b.base + b.distance + b.time), 0.51);
  });

  h.test('the suggested fare always sits inside the quoted range', () => {
    const from = { lat: -17.7975, lng: 31.0389 };
    for (const to of [
      { lat: -17.8292, lng: 31.0522 },
      { lat: -17.7510, lng: 31.0900 },
      { lat: -17.9145, lng: 30.9800 },
    ]) {
      const q = geo.quote(from, to, { hour: 12 });
      h.ok(q.suggestedUsd >= q.rangeUsd[0] && q.suggestedUsd <= q.rangeUsd[1],
        'suggested ' + q.suggestedUsd + ' outside ' + q.rangeUsd);
    }
  });

  h.test('long trips get the distance discount', () => {
    const near = geo.quote({ lat: -17.8292, lng: 31.0522 }, { lat: -17.9000, lng: 31.1000 }, { hour: 12, surge: 1 });
    const far = geo.quote({ lat: -17.8292, lng: 31.0522 }, { lat: -19.4500, lng: 29.8200 }, { hour: 12, surge: 1 });
    h.ok(far.km > geo.FARE.longTripKm, 'test trip is not actually long');
    const perKmFar = far.breakdown.distance / far.km;
    h.ok(perKmFar < geo.FARE.perKm, 'long trip should cost less per km, got ' + perKmFar);
    h.ok(near.breakdown.distance / near.km <= geo.FARE.perKm + 0.0001);
  });

  h.test('surge multiplies the fare', () => {
    const from = { lat: -17.7975, lng: 31.0389 };
    const to = { lat: -17.8292, lng: 31.0522 };
    const calm = geo.quote(from, to, { hour: 12, surge: 1 });
    const peak = geo.quote(from, to, { hour: 12, surge: 1.4 });
    h.ok(peak.suggestedUsd > calm.suggestedUsd, 'surge did not raise the fare');
    h.near(peak.suggestedUsd / calm.suggestedUsd, 1.4, 0.06);
  });

  h.group('currency');

  h.test('USD converts to ZiG at the configured rate', () => {
    h.near(geo.toZig(1), 26.5, 0.001);
    h.near(geo.toZig(5), 132.5, 0.001);
    h.eq(geo.toZig(0), 0);
  });

  h.group('resolution');

  h.test('an exact suburb name resolves with full confidence', () => {
    const r = geo.resolve('Avondale');
    h.ok(r.ok, 'Avondale did not resolve');
    h.eq(r.place.name, 'Avondale');
    h.eq(r.how, 'exact');
    h.eq(r.confidence, 1);
  });

  h.test('case and padding do not matter', () => {
    const r = geo.resolve('   eAsTgAtE   ');
    h.ok(r.ok);
    h.has(r.place.name, 'Eastgate');
  });

  h.test('a typo still finds the suburb', () => {
    const r = geo.resolve('avondal');
    h.ok(r.ok, 'fuzzy match failed');
    h.eq(r.place.name, 'Avondale');
    h.eq(r.how, 'fuzzy');
    h.ok(r.confidence < 1 && r.confidence >= 0.7, 'fuzzy confidence should be cautious, got ' + r.confidence);
  });

  h.test('a street corner resolves to an intersection', () => {
    const r = geo.resolve('corner Samora and Nyerere');
    h.ok(r.ok, 'intersection did not resolve');
    h.eq(r.how, 'intersection');
    h.has(r.place.name, 'Samora');
    h.has(r.place.name, 'Nyerere');
  });

  h.test('a shared location pin resolves to its coordinates', () => {
    const r = geo.resolve('-17.83, 31.05');
    h.ok(r.ok);
    h.eq(r.how, 'coordinates');
    h.near(r.place.lat, -17.83, 0.0001);
    h.near(r.place.lng, 31.05, 0.0001);
  });

  h.test('a landmark inside a sentence is found', () => {
    const r = geo.resolve('I am at Joina City please');
    h.ok(r.ok, 'landmark in a sentence did not resolve');
    h.has(r.place.name, 'Joina');
  });

  h.test('nonsense does not silently resolve to somewhere real', () => {
    const r = geo.resolve('qwxz plorb 9931');
    h.ok(!r.ok, 'nonsense resolved to ' + JSON.stringify(r.place));
  });

  h.test('resolution is scoped to the city it is given', () => {
    const hre = geo.resolve('CBD', { city: 'harare' });
    const byo = geo.resolve('Bulawayo CBD', { city: 'bulawayo' });
    h.ok(hre.ok && byo.ok);
    h.eq(hre.place.city, 'harare');
    h.eq(byo.place.city, 'bulawayo');
    h.ok(Math.abs(hre.place.lat - byo.place.lat) > 1, 'the two CBDs are suspiciously close');
  });

  h.test('a same-named place in another city does not hijack a local lookup', () => {
    const local = geo.resolve('Hillside', { city: 'harare' });
    h.ok(local.ok);
    h.eq(local.place.city, 'harare');
    const other = geo.resolve('Hillside', { city: 'bulawayo' });
    h.ok(other.ok);
    h.eq(other.place.city, 'bulawayo');
  });

  h.group('map payload');

  h.test('mapData returns places, roads and the city list for the renderer', () => {
    const m = geo.mapData('harare');
    h.eq(m.city, 'harare');
    h.ok(m.places.length > 100, 'too few places to draw: ' + m.places.length);
    h.ok(m.roads.length > 10, 'too few roads to draw: ' + m.roads.length);
    h.eq(m.cities.length, 10);
    h.ok(m.centre && typeof m.centre.lat === 'number');
    h.ok(Array.isArray(m.bbox) && m.bbox.length === 4);
  });

  h.test('every drawn place lands inside the city bbox', () => {
    const m = geo.mapData('harare');
    const [south, north, west, east] = m.bbox;
    for (const p of m.places) {
      h.ok(p.lat >= south - 0.05 && p.lat <= north + 0.05, p.name + ' is off the map (lat)');
      h.ok(p.lng >= west - 0.05 && p.lng <= east + 0.05, p.name + ' is off the map (lng)');
    }
  });

  h.test('nearby returns the closest places first', () => {
    const list = geo.nearby({ lat: -17.8292, lng: 31.0522 }, 3);
    h.ok(list.length >= 3, 'expected at least 3 neighbours');
    for (let i = 1; i < list.length; i++) {
      h.ok(list[i].distanceKm >= list[i - 1].distanceKm, 'nearby results are not sorted');
    }
  });
});
