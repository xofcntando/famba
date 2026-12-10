/**
 * Famba — live location and voice alerts.
 *
 * Three small, separable pieces. The first two are pure functions so they can be
 * tested in Node (see test/live.test.js); the third touches the browser.
 *
 *   1. Geometry + arrival tracker   distance, ETA, "you have reached X" events
 *   2. Phrases                      what we say, in plain spoken English
 *   3. Voice + GPS watcher          speechSynthesis, wake lock, watchPosition
 *
 * Why arrival is judged on the phone and not the server: the phone has the best
 * and freshest fix, works the moment the driver is in range, and costs nothing
 * per ping. The server only needs to hear about the final "arrived" tap.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FambaLive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------------------------------------------------- geometry */

  const EARTH_M = 6371008.8;

  function distM(a, b) {
    if (!a || !b || a.lat == null || b.lat == null) return Infinity;
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_M * Math.asin(Math.sqrt(h));
  }

  /** Minutes to drive `metres` in a straight line. Roads wind (x1.32); never trust a crawl or a stop. */
  function etaMin(metres, speedKmh) {
    if (!isFinite(metres)) return null;
    const v = Math.max(18, Math.min(60, Number(speedKmh) || 0));
    return Math.max(1, Math.round(((metres * 1.32) / 1000 / v) * 60));
  }

  function fmtDist(m) {
    if (!isFinite(m)) return '';
    if (m < 950) return Math.max(10, Math.round(m / 10) * 10) + ' m';
    return (Math.round(m / 100) / 10) + ' km';
  }

  /* ----------------------------------------------------- arrival tracker */

  /**
   * How close counts as "arrived". Raw GPS wanders by its own accuracy, so the
   * radius grows with the reported error but is capped, or a bad fix on the
   * wrong street would claim an arrival.
   */
  function arriveRadius(accuracyM) {
    const a = isFinite(accuracyM) ? accuracyM : 30;
    return Math.min(150, Math.max(60, 40 + a));
  }

  const APPROACH_M = 500;

  /**
   * Which stop is the ride heading for? accepted → pickup, started → dropoff.
   * Once the driver has tapped "arrived" the pickup stage is over.
   */
  function targetFor(ride) {
    if (!ride) return null;
    if (ride.status === 'accepted') return { stage: 'pickup', point: ride.pickup };
    if (ride.status === 'started') return { stage: 'dropoff', point: ride.dropoff };
    return null;
  }

  /**
   * Fires each milestone once per ride: `approaching` at 500 m, `arrived` inside
   * the arrival radius. "Arrived" needs two fixes in a row so a single jittery
   * reading on a passing street cannot trigger it.
   *
   * `memory` is any {has, add} (a Set, or a thin sessionStorage wrapper) so a
   * page reload mid-trip does not repeat what was already announced.
   */
  function createTracker(memory) {
    const fired = memory || new Set();
    const streak = new Map();

    function fire(key) {
      if (fired.has(key)) return false;
      fired.add(key);
      return true;
    }

    function check(ride, pos) {
      const out = [];
      const t = targetFor(ride);
      if (!t || !t.point || !pos || pos.lat == null) return out;
      if (isFinite(pos.accuracy) && pos.accuracy > 150) return out; // a cell-tower fix proves nothing

      const m = distM(pos, t.point);
      const base = ride.id + ':' + t.stage;

      if (m <= APPROACH_M && fire(base + ':approaching')) {
        out.push({ level: 'approaching', stage: t.stage, metres: m });
      }

      if (m <= arriveRadius(pos.accuracy)) {
        const n = (streak.get(base) || 0) + 1;
        streak.set(base, n);
        if (n >= 2 && fire(base + ':arrived')) out.push({ level: 'arrived', stage: t.stage, metres: m });
      } else {
        streak.set(base, 0);
      }
      return out;
    }

    return { check, fired };
  }

  /**
   * Decide whether a GPS fix is worth sending to the server. Send when the
   * driver has moved, or as a heartbeat so presence does not expire while they
   * wait at a rank. Never send a fix that is clearly just noise.
   */
  function shouldSend(last, fix, now, cfg) {
    const c = Object.assign({ minGapMs: 4000, minMoveM: 12, heartbeatMs: 20000, maxAccuracyM: 300 }, cfg || {});
    if (!fix || fix.lat == null) return false;
    if (isFinite(fix.accuracy) && fix.accuracy > c.maxAccuracyM) return false;
    if (!last) return true;
    const gap = now - last.at;
    if (gap < c.minGapMs) return false;
    if (gap >= c.heartbeatMs) return true;
    return distM(last, fix) >= c.minMoveM;
  }

  /* ----------------------------------------------------------- phrases */

  /** TTS reads "5547" as "five thousand five hundred". Spell codes out digit by digit. */
  const digits = (s) => String(s || '').split('').join(' ');
  const money = (n) => {
    const v = Math.round((Number(n) || 0) * 100) / 100;
    const whole = Math.floor(v);
    const cents = Math.round((v - whole) * 100);
    return whole + (whole === 1 ? ' dollar' : ' dollars') + (cents ? ' ' + cents + ' cents' : '');
  };

  const phrases = {
    passenger: {
      matched: (r) => `Your driver ${r.driverName || ''} is on the way` +
        (r.vehicle ? ` in a ${r.vehicle}` : '') + (r.plate ? `, number plate ${r.plate}` : '') +
        (r.etaMinutes ? `. About ${r.etaMinutes} minutes away.` : '.'),
      approaching: (r, m) => `Your driver is almost here. About ${fmtDist(m)} away. Please get ready.`,
      arrived: (r) => `Your driver has arrived at ${r.pickup.name}. Your trip code is ${digits(r.code)}.`,
      started: (r) => `Your trip has started. Heading to ${r.dropoff.name}.`,
      nearDest: (r, m) => `You are almost at ${r.dropoff.name}. About ${fmtDist(m)} to go.`,
      atDest: (r) => `You have reached ${r.dropoff.name}.`,
      completed: (r) => `Trip complete. Your fare is ${money(r.fareUsd)}. Please rate your driver.`,
      cancelled: () => 'This ride was cancelled.',
    },
    driver: {
      request: (r) => `New ride request. ${r.pickup.name} to ${r.dropoff.name}. Offer ${money(r.fareUsd)}.`,
      accepted: (r) => `Passenger confirmed. Head to ${r.pickup.name}.`,
      approaching: (r, m) => `Approaching the pickup at ${r.pickup.name}. ${fmtDist(m)} to go.`,
      arrived: (r) => `You have reached the pickup, ${r.pickup.name}. Tap I have arrived.`,
      autoArrived: (r) => `You have reached ${r.pickup.name}. Passenger notified.`,
      started: (r) => `Trip started. Heading to ${r.dropoff.name}.`,
      nearDest: (r, m) => `Approaching ${r.dropoff.name}. ${fmtDist(m)} to go.`,
      atDest: (r) => `You have reached the destination, ${r.dropoff.name}. Tap complete trip.`,
      completed: (r) => `Trip complete. You earned ${money(r.fareUsd)}.`,
      cancelled: () => 'The passenger cancelled this ride.',
    },
  };

  /* ------------------------------------------------------------- voice */

  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined';
  const VOICE_KEY = 'famba_voice';
  let audioCtx = null;

  const voice = {
    supported() { return hasWindow && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'; },

    enabled() {
      if (!hasWindow) return false;
      try { return localStorage.getItem(VOICE_KEY) !== '0'; } catch (e) { return true; }
    },

    set(on) {
      try { localStorage.setItem(VOICE_KEY, on ? '1' : '0'); } catch (e) { /* private mode */ }
      if (!on && this.supported()) window.speechSynthesis.cancel();
    },

    /** Mobile browsers only allow sound after a tap. Call this from any user gesture. */
    prime() {
      if (!hasWindow) return;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) { audioCtx = audioCtx || new AC(); if (audioCtx.state === 'suspended') audioCtx.resume(); }
      } catch (e) { /* no audio */ }
      if (this.supported()) {
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        window.speechSynthesis.speak(u);
      }
    },

    chime() {
      if (!audioCtx) return;
      try {
        const t0 = audioCtx.currentTime;
        [[660, 0], [880, 0.14]].forEach(([f, dt]) => {
          const o = audioCtx.createOscillator();
          const g = audioCtx.createGain();
          o.type = 'sine';
          o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t0 + dt);
          g.gain.exponentialRampToValueAtTime(0.25, t0 + dt + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.22);
          o.connect(g); g.connect(audioCtx.destination);
          o.start(t0 + dt); o.stop(t0 + dt + 0.25);
        });
      } catch (e) { /* ignore */ }
    },

    pickVoice() {
      const list = window.speechSynthesis.getVoices() || [];
      const rank = (v) => {
        const l = (v.lang || '').toLowerCase();
        if (l === 'en-za') return 0;
        if (l === 'en-gb') return 1;
        if (l.startsWith('en')) return 2;
        return 9;
      };
      return list.slice().sort((a, b) => rank(a) - rank(b))[0] || null;
    },

    /**
     * Say it, buzz, and chime. `interrupt` cuts off whatever is being said, which is
     * right for an arrival ("you have reached...") that makes the earlier line stale.
     */
    speak(text, opts) {
      const o = opts || {};
      if (!hasWindow || !this.enabled() || !text) return false;
      if (navigator.vibrate) { try { navigator.vibrate(o.urgent ? [250, 120, 250] : [120]); } catch (e) { /* ignore */ } }
      this.chime();
      if (!this.supported()) return false;
      try {
        if (o.interrupt) window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        const v = this.pickVoice();
        if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-GB';
        u.rate = 0.95;
        u.pitch = 1;
        u.volume = 1;
        window.speechSynthesis.speak(u);
        return true;
      } catch (e) { return false; }
    },
  };

  /* --------------------------------------------------------------- gps */

  /**
   * watchPosition with the three things a taxi app actually needs: throttling
   * (so a 1 Hz GPS does not melt the server), a screen wake lock (a locked phone
   * stops giving fixes), and honest error reporting.
   *
   *   onFix(fix)   every usable fix      → local map, arrival checks
   *   onSend(fix)  only when worth upload → POST to the server
   *   onState(s)   'starting' | 'live' | 'denied' | 'unavailable' | 'stopped'
   */
  function createWatcher(handlers) {
    const h = handlers || {};
    let id = null;
    let last = null;
    let wake = null;
    let running = false;

    async function takeWake() {
      try {
        if (hasWindow && 'wakeLock' in navigator && document.visibilityState === 'visible') {
          wake = await navigator.wakeLock.request('screen');
        }
      } catch (e) { /* denied or unsupported — fine */ }
    }

    function onVisible() {
      if (running && document.visibilityState === 'visible') takeWake();
    }

    function start() {
      if (running) return true;
      if (!hasWindow || !navigator.geolocation) { if (h.onState) h.onState('unavailable'); return false; }
      running = true;
      if (h.onState) h.onState('starting');
      document.addEventListener('visibilitychange', onVisible);
      takeWake();

      id = navigator.geolocation.watchPosition((pos) => {
        const c = pos.coords;
        const fix = {
          lat: c.latitude, lng: c.longitude, accuracy: c.accuracy,
          heading: c.heading, speed: c.speed, at: Date.now(),
        };
        if (h.onState) h.onState('live');
        if (h.onFix) h.onFix(fix);
        if (h.onSend && shouldSend(last, fix, fix.at)) { last = fix; h.onSend(fix); }
      }, (err) => {
        if (h.onState) h.onState(err && err.code === 1 ? 'denied' : 'unavailable');
        if (err && err.code === 1) stop(true);
      }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 25000 });
      return true;
    }

    function stop(silent) {
      if (id != null && hasWindow && navigator.geolocation) navigator.geolocation.clearWatch(id);
      id = null;
      running = false;
      last = null;
      if (hasWindow) document.removeEventListener('visibilitychange', onVisible);
      if (wake) { try { wake.release(); } catch (e) { /* ignore */ } wake = null; }
      if (!silent && h.onState) h.onState('stopped');
    }

    return { start, stop, running: () => running };
  }

  return {
    distM, etaMin, fmtDist, arriveRadius, targetFor, createTracker, shouldSend,
    phrases, voice, createWatcher, APPROACH_M,
  };
});
