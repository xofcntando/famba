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


  /* ------------------------------------------------- turn-by-turn guidance */

  /** Metres from a point to the nearest spot on a polyline, and how far along it that spot is. */
  function snapToRoute(rt, pos) {
    const pts = rt.pts;
    const kx = Math.cos((pos.lat * Math.PI) / 180);
    const M = 111320;
    let best = { off: Infinity, along: 0 };
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = (pts[i].lng - pos.lng) * kx * M, ay = (pts[i].lat - pos.lat) * M;
      const bx = (pts[i + 1].lng - pos.lng) * kx * M, by = (pts[i + 1].lat - pos.lat) * M;
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = ax + t * dx, py = ay + t * dy;
      const off = Math.sqrt(px * px + py * py);
      if (off < best.off) best = { off, along: rt.cum[i] + t * Math.sqrt(len2) };
    }
    return best;
  }

  /** Turn the server's route into something we can measure progress along. */
  function buildRoute(r) {
    const pts = (r.geometry || []).map((c) => ({ lat: c[1], lng: c[0] }));
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + distM(pts[i - 1], pts[i]));
    const rt = { pts, cum, total: cum[cum.length - 1] || 0, steps: r.steps || [], durationS: r.durationS, distanceM: r.distanceM };
    rt.at = rt.steps.map((s) => (pts.length > 1 ? snapToRoute(rt, { lat: s.location[1], lng: s.location[0] }).along : 0));
    return rt;
  }

  const ORD = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth'];
  const onto = (s) => (s.name ? ' onto ' + s.name : '');

  /** What to say for a manoeuvre. Returns null for steps that need no spoken cue. */
  function describeStep(s) {
    const m = s.modifier || '';
    switch (s.type) {
      case 'depart': return 'Head out' + (s.name ? ' on ' + s.name : '');
      case 'arrive': return null; // arrival has its own announcement
      case 'roundabout':
      case 'rotary':
      case 'roundabout turn':
        return 'At the roundabout, take the ' + (ORD[s.exit] || 'next') + ' exit' + onto(s);
      case 'exit roundabout':
      case 'exit rotary':
        return null;
      case 'fork': return 'Keep ' + (m.includes('left') ? 'left' : 'right') + ' at the fork' + onto(s);
      case 'merge': return 'Merge' + onto(s);
      case 'on ramp': return 'Take the ramp' + onto(s);
      case 'off ramp': return 'Take the exit' + onto(s);
      case 'new name':
      case 'continue':
        return m && m !== 'straight' ? turnWord(m) + onto(s) : null;
      default: // turn, end of road, notification
        if (m === 'straight' || !m) return s.type === 'end of road' ? 'Continue straight' + onto(s) : null;
        return turnWord(m) + onto(s);
    }
  }

  function turnWord(m) {
    switch (m) {
      case 'left': return 'Turn left';
      case 'right': return 'Turn right';
      case 'slight left': return 'Bear left';
      case 'slight right': return 'Bear right';
      case 'sharp left': return 'Turn sharp left';
      case 'sharp right': return 'Turn sharp right';
      case 'uturn': return 'Make a U-turn';
      default: return 'Continue';
    }
  }

  function arrowFor(s) {
    if (!s) return '⬆';
    if (/roundabout|rotary/.test(s.type || '')) return '⟳';
    switch (s.modifier) {
      case 'left': case 'sharp left': return '⬅';
      case 'right': case 'sharp right': return '➡';
      case 'slight left': return '↖';
      case 'slight right': return '↗';
      case 'uturn': return '↩';
      default: return '⬆';
    }
  }

  function spokenDist(m) {
    if (m >= 1000) return (Math.round(m / 100) / 10) + ' kilometres';
    return Math.max(50, Math.round(m / 50) * 50) + ' metres';
  }

  /**
   * Follows a route. For each fix it works out how far along the road the driver
   * is, finds the next manoeuvre that still lies ahead, and says it three times:
   * early ("in 400 metres"), nearer ("in 150 metres") and "now". Thresholds grow
   * with speed so a car at 80 km/h gets the warning with room to act.
   *
   * It also notices when the driver has left the road (two fixes in a row off the
   * line) so the app can fetch a new route.
   */
  function createNav(routeData) {
    const rt = buildRoute(routeData);
    const rank = new Map(); // step index -> highest cue already given (1 far, 2 mid, 3 now)
    let offStreak = 0;
    let started = false;

    function update(pos) {
      if (!rt.pts.length || !pos || pos.lat == null) return null;
      const snap = snapToRoute(rt, pos);
      const limit = Math.max(50, (isFinite(pos.accuracy) ? pos.accuracy : 20) * 1.5);
      offStreak = snap.off > limit ? offStreak + 1 : 0;

      // Next manoeuvre still ahead (skip step 0, which is just "depart").
      let k = -1;
      for (let i = 1; i < rt.steps.length; i++) {
        if (rt.at[i] - snap.along > -15 && rt.steps[i].type !== 'arrive') { k = i; break; }
      }
      const out = { events: [], off: offStreak >= 2, remainingM: Math.max(0, rt.total - snap.along), next: null, started };
      out.etaS = rt.distanceM ? Math.round((rt.durationS || 0) * (out.remainingM / rt.distanceM)) : null;

      if (!started) {
        started = true;
        out.started = true;
        const d = describeStep(rt.steps[0] || {});
        out.events.push({ kind: 'start', text: 'Directions started. ' + (d || 'Follow the road') + '.' });
      }
      if (k < 0) return out;

      const step = rt.steps[k];
      const dist = rt.at[k] - snap.along;
      out.next = { step, metres: dist, text: describeStep(step), arrow: arrowFor(step), index: k };

      const text = describeStep(step);
      if (!text || out.off) return out;
      const v = isFinite(pos.speed) && pos.speed > 0 ? pos.speed : 8;
      const far = Math.min(800, Math.max(350, v * 30));
      const mid = Math.min(300, Math.max(130, v * 12));
      const now = Math.min(60, Math.max(30, v * 3));
      const have = rank.get(k) || 0;

      let want = 0;
      if (dist <= now) want = 3;
      else if (dist <= mid) want = 2;
      else if (dist <= far) want = 1;
      // Do not say "in 600 metres" about a turn that is only 90 metres after the last one.
      if (want > have) {
        rank.set(k, want);
        out.events.push({ kind: want === 3 ? 'now' : 'ahead', text: want === 3 ? text + ' now' : 'In ' + spokenDist(dist) + ', ' + text.charAt(0).toLowerCase() + text.slice(1), step: k });
      }
      return out;
    }

    return { update, route: rt };
  }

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
    buildRoute, snapToRoute, describeStep, createNav, arrowFor,
  };
});
