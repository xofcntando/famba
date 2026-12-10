/**
 * Famba — JSON store.
 * No database server, no native modules: the whole city fits in one file and
 * survives a restart. Writes are debounced and atomic (tmp + rename), so a
 * crash mid-write cannot leave a half-written city behind.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'famba.json');

const DEFAULTS = () => ({
  meta: { createdAt: new Date().toISOString(), version: 4, city: 'Harare' },
  drivers: [],
  passengers: [],
  rides: [],
  offers: [],
  messages: [],
  sessions: {},
  otps: {},
  payments: [],
  sos: [],
  settings: {
    usdToZig: 26.5,
    commissionPct: 0,            // no per-trip commission: drivers pay a flat subscription
    subscriptionCents: 500,      // $5.00
    subscriptionDays: 30,        // per payment
    trialDays: 7,                // free days for a new driver
    innbucksNumber: process.env.INNBUCKS_NUMBER || '0771629199',
    currency: 'USD',
    surgePeak: 1.2,
    surgeNight: 1.4,
    broadcastRadiusKm: 6,
    broadcastMaxDrivers: 8,
    rideTimeoutSec: 180,
    kycRequired: true,           // new drivers must pass KYC before taking rides
  },
  counters: { rides: 0, completed: 0, cancelled: 0, gmvCents: 0 },
});

let data = null;
let timer = null;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function normalise() {
  const d = DEFAULTS();
  for (const k of Object.keys(d)) if (data[k] === undefined) data[k] = d[k];
  data.settings = Object.assign({}, d.settings, data.settings || {});
  data.counters = Object.assign({}, d.counters, data.counters || {});

  /* v2 migration: platform fee is 1% (was 12%), payouts go through InnBucks,
   * and the simulated demo fleet is removed -- only real, registered drivers. */
  if (!data.meta.version || data.meta.version < 2) {
    data.settings.commissionPct = d.settings.commissionPct;
    data.meta.version = 2;
  }
  /* v3 migration: platform fee is now 20% (was 1%). Because the fee is 20x
   * larger, the "pay before going online" ceiling moves from $5 to $10 unless
   * the operator already customised it. */
  if (data.meta.version < 3) {
    data.settings.commissionPct = d.settings.commissionPct;
    if (data.settings.maxFeeOwedCents === 500) data.settings.maxFeeOwedCents = d.settings.maxFeeOwedCents;
    data.meta.version = 3;
  }
  /* v4 migration: the percentage fee is replaced by a flat $5/month driver
   * subscription. Trips carry no commission any more, and every existing driver
   * gets the trial period starting now so nobody is locked out on deploy. */
  if (data.meta.version < 4) {
    data.settings.commissionPct = d.settings.commissionPct;
    data.settings.subscriptionCents = d.settings.subscriptionCents;
    data.settings.subscriptionDays = d.settings.subscriptionDays;
    data.settings.trialDays = d.settings.trialDays;
    delete data.settings.maxFeeOwedCents;
    const trialEnd = Date.now() + d.settings.trialDays * 86400000;
    for (const x of data.drivers) if (!x.paidUntil) x.paidUntil = trialEnd;
    data.meta.version = 4;
  }
  if (process.env.KYC_REQUIRED) data.settings.kycRequired = !/^(0|false|no|off)$/i.test(process.env.KYC_REQUIRED);
  data.settings.innbucksNumber = process.env.INNBUCKS_NUMBER || data.settings.innbucksNumber || d.settings.innbucksNumber;
  const before = data.drivers.length;
  data.drivers = data.drivers.filter((x) => !x.demo && x.locationSource !== 'seed');
  if (data.drivers.length !== before) console.log('[store] removed ' + (before - data.drivers.length) + ' demo drivers');
  return data;
}

function readFile() {
  ensureDir();
  if (!fs.existsSync(DB_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    console.error('[store] corrupt db file, ignoring:', e.message);
    return null;
  }
}

function load() {
  if (data) return data;
  data = readFile() || DEFAULTS();
  return normalise();
}

/* ------------------------------------------------------------------ MongoDB
 * Set MONGODB_URI (and optionally MONGODB_DB, default "famba") and the whole
 * platform persists to MongoDB instead of data/famba.json. Each collection
 * (drivers, rides, offers, passengers, messages, payments) is a real Mongo
 * collection with one document per record; only changed records are written.
 * Settings, counters, sessions and OTPs live in one small "meta" document.
 * Without MONGODB_URI nothing changes: the JSON file is used.
 */
const COLLECTIONS = ['drivers', 'passengers', 'rides', 'offers', 'messages', 'payments', 'sos'];
const META_KEYS = ['meta', 'settings', 'counters', 'sessions', 'otps'];

let mongo = null;      // { client, db }
let mongoCache = {};   // collection -> Map(_id -> json string) of what Mongo already has
let flushing = null;
let flushAgain = false;

function useMongo() { return !!mongo; }

function recordId(item) {
  if (item && item.id) return String(item.id);
  return 'h_' + crypto.createHash('sha1').update(JSON.stringify(item)).digest('hex').slice(0, 24);
}

async function init() {
  const uri = process.env.MONGODB_URI;
  if (!uri) return { backend: 'file' };
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  const mdb = client.db(process.env.MONGODB_DB || 'famba');
  mongo = { client, db: mdb };

  const metaDoc = await mdb.collection('meta').findOne({ _id: 'state' });
  if (metaDoc) {
    data = {};
    for (const k of META_KEYS) data[k] = metaDoc[k];
    for (const c of COLLECTIONS) {
      const docs = await mdb.collection(c).find({}).toArray();
      data[c] = docs.map((x) => x.doc);
      mongoCache[c] = new Map(docs.map((x) => [x._id, JSON.stringify(x.doc)]));
    }
    console.log('[store] loaded from MongoDB: ' + data.drivers.length + ' drivers, ' + data.rides.length + ' rides');
  } else {
    // First boot on this database: adopt the existing JSON file if there is one.
    data = readFile() || DEFAULTS();
    console.log('[store] MongoDB is empty, starting from ' + (fs.existsSync(DB_FILE) ? 'data/famba.json' : 'a fresh database'));
  }
  normalise();
  for (const c of COLLECTIONS) {
    await mdb.collection(c).createIndex({ 'doc.id': 1 });
  }
  await mdb.collection('drivers').createIndex({ 'doc.phone': 1 });
  await flushMongo();
  return { backend: 'mongodb', db: mdb.databaseName };
}

async function flushMongo() {
  if (!mongo || !data) return;
  if (flushing) { flushAgain = true; return flushing; }
  flushing = (async () => {
    do {
      flushAgain = false;
      try {
        for (const c of COLLECTIONS) {
          const cache = mongoCache[c] || (mongoCache[c] = new Map());
          const seen = new Set();
          const ops = [];
          for (const item of data[c] || []) {
            const _id = recordId(item);
            seen.add(_id);
            const json = JSON.stringify(item);
            if (cache.get(_id) !== json) {
              ops.push({ replaceOne: { filter: { _id }, replacement: { _id, doc: item }, upsert: true } });
              cache.set(_id, json);
            }
          }
          const gone = [];
          for (const _id of cache.keys()) if (!seen.has(_id)) { gone.push(_id); cache.delete(_id); }
          if (gone.length) ops.push({ deleteMany: { filter: { _id: { $in: gone } } } });
          if (ops.length) await mongo.db.collection(c).bulkWrite(ops, { ordered: false });
        }
        const metaDoc = { _id: 'state', savedAt: Date.now() };
        for (const k of META_KEYS) metaDoc[k] = data[k];
        await mongo.db.collection('meta').replaceOne({ _id: 'state' }, metaDoc, { upsert: true });
      } catch (e) {
        console.error('[store] MongoDB write failed:', e.message);
      }
    } while (flushAgain);
  })();
  try { await flushing; } finally { flushing = null; }
}

async function close() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (mongo) {
    await flushMongo();
    await mongo.client.close();
    mongo = null;
  } else if (data) persistNow();
}

function persistNow() {
  if (mongo) { flushMongo(); return; }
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
  save, reset, persistNow, init, close, useMongo,
  DB_FILE, DATA_DIR,
};
