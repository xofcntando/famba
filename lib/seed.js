/**
 * Famba — demo seed.
 *
 * A marketplace with nobody in it looks broken. On first boot we drop eight
 * verified drivers around Harare so the map has pins, the dispatch radius has
 * something to find, and the WhatsApp simulator has real people to bid.
 *
 * This is deliberately idempotent: it only runs when the driver table is empty,
 * so a restart never duplicates anyone. Set SEED=0 to skip it entirely.
 */
'use strict';

const db = require('./store');
const geo = require('./geo');
const drivers = require('./drivers');

const PEOPLE = [
  { name: 'Tapiwa Moyo',      phone: '+263771100101', vehicle: 'Toyota Wish',  plate: 'AEB 4471', at: 'Avondale Shopping Centre', rating: 4.9, trips: 1284 },
  { name: 'Blessing Ncube',   phone: '+263771100102', vehicle: 'Honda Fit',    plate: 'ACD 8823', at: 'Eastgate Mall',            rating: 4.8, trips: 967  },
  { name: 'Farai Chikafu',    phone: '+263771100103', vehicle: 'Toyota Aqua',  plate: 'AFG 2210', at: 'Borrowdale Sam Levy',      rating: 5.0, trips: 2103 },
  { name: 'Simbarashe Dube',  phone: '+263771100104', vehicle: 'Nissan Note',  plate: 'ABX 6604', at: 'Joina City',               rating: 4.7, trips: 512  },
  { name: 'Nomsa Sibanda',    phone: '+263771100105', vehicle: 'Mazda Demio',  plate: 'ADK 1187', at: 'Glen View 1',              rating: 4.9, trips: 1740 },
  { name: 'Kudzai Mutasa',    phone: '+263771100106', vehicle: 'Toyota Noah',  plate: 'AEM 9932', at: 'Mbare Musika',             rating: 4.6, trips: 388  },
  { name: 'Tinashe Banda',    phone: '+263771100107', vehicle: 'Honda CR-V',   plate: 'AFC 3355', at: 'Belvedere',                rating: 4.8, trips: 1451 },
  { name: 'Rudo Chirwa',      phone: '+263771100108', vehicle: 'Toyota Hiace', plate: 'ABZ 7719', at: 'Waterfalls',               rating: 4.5, trips: 274  },
];

function run() {
  if (String(process.env.SEED || '1') === '0') return 0;
  if (db.data.drivers.length > 0) return 0;

  let made = 0;
  for (const p of PEOPLE) {
    const res = geo.resolve(p.at, { city: 'harare' });
    if (!res.ok) continue;

    const d = {
      id: 'drv_' + p.phone.slice(-6),
      phone: p.phone,
      name: p.name,
      city: 'harare',
      vehicle: p.vehicle,
      plate: p.plate,
      verified: true,
      online: true,
      step: 'done',
      rating: p.rating,
      ratingCount: Math.max(12, Math.round(p.trips / 8)),
      trips: p.trips,
      earningsCents: 0,
      location: null,
      locationSource: null,
      locationAt: null,
      lastSeenAt: Date.now(),
      createdAt: Date.now(),
      whatsappLinked: true,
      /* Simulated fleet. The presence sweeper keeps these alive instead of
       * timing them out, so the demo map doesn't empty itself after 12 min. */
      demo: true,
    };

    db.data.drivers.push(d);
    drivers.touchLocation(d, res.place, 'seed');

    // A little scatter so the pins don't all sit on one street corner.
    const jitter = 0.004;
    d.location.lat += (Math.random() - 0.5) * jitter;
    d.location.lng += (Math.random() - 0.5) * jitter;
    made += 1;
  }

  db.save();
  return made;
}

module.exports = { run, PEOPLE };
