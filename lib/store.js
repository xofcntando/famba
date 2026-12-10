/**
 * Famba — JSON store.
 * No database server, no native modules: the whole city fits in one file and
 * survives a restart. Writes are debounced and atomic (tmp + rename), so a
 * crash mid-write cannot leave a half-written city behind.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'famba.json');

const DEFAULTS = () => ({
  meta: { createdAt: new Date().toISOString(), version: 1, city: 'Harare' },
  drivers: [],
  passengers: [],
  rides: [],
  offers: [],
  messages: [],
  sessions: {},
  otps: {},
  settings: {
    usdToZig: 26.5,
    commissionPct: 12,
    currency: 'USD',
    surgePeak: 1.2,
    surgeNight: 1.4,
    broadcastRadiusKm: 6,
    broadcastMaxDrivers: 8,
    rideTimeoutSec: 180,
  },
  counters: { rides: 0, completed: 0, cancelled: 0, gmvCents: 0 },
});

let data = null;
let timer = null;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function load() {
  if (data) return data;
  ensureDir();
  if (fs.existsSync(DB_FILE)) {
    try {
      data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch (e) {
      console.error('[store] corrupt db, starting fresh:', e.message);
      data = DEFAULTS();
    }
  } else {
    data = DEFAULTS();
  }
  const d = DEFAULTS();
  for (const k of Object.keys(d)) if (data[k] === undefined) data[k] = d[k];
  data.settings = Object.assign({}, d.settings, data.settings || {});
  data.counters = Object.assign({}, d.counters, data.counters || {});
  return data;
}

function persistNow() {
  try {
    ensureDir();
    data.meta.savedAt = Date.now();
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    console.error('[store] write failed:', e.message);
  }
}

/** Debounced save: a busy dispatch loop should not thrash the disk. */
function save() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; persistNow(); }, 120);
}

function reset() {
  data = DEFAULTS();
  persistNow();
  return data;
}

module.exports = {
  get data() { return load(); },
  save, reset, persistNow,
  DB_FILE, DATA_DIR,
};
