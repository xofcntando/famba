/**
 * Famba - naming places from coordinates.
 */
'use strict';

const h = require('./harness');
h.sandbox('reverse');

const reverse = require('../lib/reverse');

h.run('Famba place names', async () => {
  h.group('OpenStreetMap address to label');

  h.test('road and suburb are joined', () => {
    h.eq(reverse.labelFromAddress({ road: 'Enterprise Road', suburb: 'Highlands', city: 'Harare' }), 'Enterprise Road, Highlands');
  });
  h.test('a district that only repeats the city is not used as the area', () => {
    h.eq(reverse.labelFromAddress({ road: 'ED Mnangagwa Road', city_district: 'Harare', city: 'Harare' }), 'ED Mnangagwa Road, Harare');
  });
  h.test('a suburb with no road still gives a name', () => {
    h.eq(reverse.labelFromAddress({ neighbourhood: 'Hillside' }), 'Hillside');
  });
  h.test('an empty address gives nothing', () => {
    h.eq(reverse.labelFromAddress({}), null);
    h.eq(reverse.labelFromAddress(null), null);
  });

  h.group('offline fallback');

  h.test('right on a known place it is just the name', () => {
    h.eq(reverse.fallbackLabel({ lat: -17.8292, lng: 31.0522 }, 'harare').length > 0, true);
  });
  h.test('away from one it says how far and which way, never just "near"', () => {
    const l = reverse.fallbackLabel({ lat: -20.19, lng: 28.61 }, 'bulawayo');
    h.ok(/^\d+(\.\d)? km (N|NE|E|SE|S|SW|W|NW) of .+/.test(l), l);
    h.ok(!/^near/i.test(l));
  });
  h.test('direction is a compass point from the place to the point', () => {
    h.eq(Math.round(reverse.bearing({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })), 0);
    h.eq(Math.round(reverse.bearing({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })), 90);
  });

  h.group('lookup');

  await (async () => {
    let r, err = null;
    try { r = await reverse.lookup(-17.8, 31.09); } catch (e) { err = e; }
    h.test('with lookups disabled it resolves to null without touching the network', () => { if (err) throw err; h.eq(r, null); });
    let n; try { n = await reverse.nameFor({ lat: -20.19, lng: 28.61 }, 'bulawayo'); } catch (e) { err = e; }
    h.test('nameFor always returns a name', () => { if (err) throw err; h.ok(n && n.length > 3); });
  })();
});
