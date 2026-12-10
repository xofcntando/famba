/**
 * Famba — tiny test harness.
 *
 * No mocha, no jest, no 400 MB of node_modules. The whole product runs on a
 * phone with 1 GB of RAM, so the test runner should not be heavier than the
 * thing it tests. `node test/x.test.js` and you get a pass/fail summary.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/* Every test file gets its own throwaway data directory, so a test run never
 * touches the demo database in data/famba.json. This must be set before any
 * lib module is required, which is why it lives at the top of the harness. */
function sandbox(name) {
  const dir = path.join(os.tmpdir(), 'famba-test-' + name + '-' + process.pid);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  process.env.DATA_DIR = dir;
  process.env.SEED = '0';
  process.env.WHATSAPP_PROVIDER = 'famba';
  process.env.REVERSE_DISABLED = '1'; // tests never call OpenStreetMap
  /* Older suites predate KYC and sign drivers up in one step. */
  process.env.KYC_REQUIRED = 'false';
  return dir;
}

const state = { pass: 0, fail: 0, failures: [], group: '' };

function group(name) {
  state.group = name;
  process.stdout.write('\n  ' + name + '\n');
}

function test(name, fn) {
  const label = state.group ? state.group + ' › ' + name : name;
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      throw new Error('test returned a promise — use await inside an async test()');
    }
    state.pass += 1;
    process.stdout.write('    \u2713 ' + name + '\n');
  } catch (e) {
    state.fail += 1;
    state.failures.push({ label, error: e });
    process.stdout.write('    \u2717 ' + name + '\n        ' + (e && e.message ? e.message : e) + '\n');
  }
}

/* ------------------------------------------------------------- assertions */

function ok(value, msg) {
  if (!value) throw new Error(msg || 'expected a truthy value, got ' + JSON.stringify(value));
}

function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error((msg ? msg + ': ' : '') + 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}

function near(actual, expected, tolerance, msg) {
  const tol = tolerance == null ? 0.001 : tolerance;
  if (typeof actual !== 'number' || Math.abs(actual - expected) > tol) {
    throw new Error((msg ? msg + ': ' : '') + 'expected ' + expected + ' \u00b1 ' + tol + ', got ' + actual);
  }
}

function between(actual, lo, hi, msg) {
  if (!(actual >= lo && actual <= hi)) {
    throw new Error((msg ? msg + ': ' : '') + 'expected ' + lo + '..' + hi + ', got ' + actual);
  }
}

function has(haystack, needle, msg) {
  const h = String(haystack == null ? '' : haystack);
  const n = String(needle);
  if (h.toLowerCase().indexOf(n.toLowerCase()) === -1) {
    throw new Error((msg ? msg + ': ' : '') + 'expected text to contain ' + JSON.stringify(n) + '\n        got: ' + JSON.stringify(h.slice(0, 220)));
  }
}

function lacks(haystack, needle, msg) {
  const h = String(haystack == null ? '' : haystack);
  if (h.toLowerCase().indexOf(String(needle).toLowerCase()) !== -1) {
    throw new Error((msg ? msg + ': ' : '') + 'expected text NOT to contain ' + JSON.stringify(needle));
  }
}

function throws(fn, msg) {
  let threw = false;
  try { fn(); } catch (e) { threw = true; }
  if (!threw) throw new Error(msg || 'expected the call to throw');
}

/* ----------------------------------------------------------------- runner */

async function run(title, body) {
  process.stdout.write('\n\u2500\u2500 ' + title + ' ' + '\u2500'.repeat(Math.max(4, 58 - title.length)) + '\n');
  try {
    await body();
  } catch (e) {
    state.fail += 1;
    state.failures.push({ label: title, error: e });
    process.stdout.write('    \u2717 suite crashed: ' + (e && e.stack ? e.stack : e) + '\n');
  }

  process.stdout.write('\n' + (state.fail ? '\u2717' : '\u2713') + ' ' + state.pass + ' passed, ' + state.fail + ' failed\n\n');
  if (state.fail) {
    for (const f of state.failures) {
      process.stdout.write('  FAIL ' + f.label + '\n    ' + (f.error && f.error.message) + '\n');
    }
    process.exitCode = 1;
  }
}

/* Handy: pull the plain text out of a conversation reply array. */
function texts(replies) {
  return (replies || []).map((r) => (r && r.text) || '').join('\n---\n');
}

module.exports = { sandbox, group, test, ok, eq, near, between, has, lacks, throws, run, texts };
