/**
 * Famba — front-end.
 *
 * One file, no framework. Four views share one live state object fed by the
 * server's SSE stream. The WhatsApp panel is not a mock: it posts to the same
 * conversation engine a Meta webhook would hit.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------- helpers */

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const usd = (n) => '$' + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
  const km = (n) => (Math.round((Number(n) || 0) * 10) / 10) + ' km';
  const clock = (t) => {
    const d = t ? new Date(t) : new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  };
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  /* WhatsApp-flavoured markup: *bold* and _italic_ only. */
  const waFmt = (s) => esc(s)
    .replace(/\*([^*\n]+)\*/g, '<b>$1</b>')
    .replace(/_([^_\n]+)_/g, '<i>$1</i>');

  const initials = (name) => String(name || '?')
    .split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

  const debounce = (fn, ms) => {
    let t;
    return function () {
      clearTimeout(t);
      const args = arguments;
      t = setTimeout(() => fn.apply(null, args), ms || 300);
    };
  };

  const tok = () => localStorage.getItem('famba_token') || '';
  async function apiGet(path, extra) {
    const r = await fetch(path, { headers: Object.assign({ 'x-driver-token': tok() }, extra || {}) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Request failed');
    return d;
  }

  async function apiPost(path, body, extra) {
    const r = await fetch(path, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'x-driver-token': tok() }, extra || {}),
      body: JSON.stringify(body || {}),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Request failed');
    return d;
  }

  function toast(msg, kind) {
    const stack = $('#toasts');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .3s, transform .3s';
      el.style.opacity = '0';
      el.style.transform = 'translateX(20px)';
      setTimeout(() => el.remove(), 320);
    }, 3600);
  }

  /* --------------------------------------------------------------- state */

  const S = {
    cfg: null,
    mapData: null,
    drivers: [],
    rides: [],
    stats: null,
    messages: [],
    maps: { pax: null, drv: null, disp: null },
    pax: { rideId: null, token: '', quote: null, fare: 5, offerMap: [], busy: false, ride: null, gps: null },
    drv: { id: null, rideId: null, busy: false },
    wa: { phone: '+263771234567', busy: false, greeted: false, seen: [] },
    view: 'home',
  };

  /* ------------------------------------------------------------ app boot */

  async function boot() {
    $('#year').textContent = new Date().getFullYear();
    wireRouter();
    wireHeroChat();
    wireWhatsApp();
    wirePassenger();
    wireDriver();
    wireHome();

    try {
      S.cfg = await apiGet('/api/config');
      renderConfig();
    } catch (e) {
      toast('Could not reach the server: ' + e.message, 'err');
    }

    try {
      S.mapData = await apiGet('/api/map?city=harare');
    } catch (e) { /* map is decorative if it fails */ }

    await refresh();
    connectStream();
    setInterval(refreshStats, 20000);

    route();
  }

  function renderConfig() {
    const c = S.cfg;
    if (!c) return;
    const places = $('#stat-places');
    if (places) places.textContent = c.placeCount;
    const prov = $('#wa-provider');
    if (prov) prov.textContent = c.provider + (c.providerConfigured ? '' : ' (sim)');
    const fs = $('#footer-status');
    if (fs) fs.textContent = 'gazetteer ' + c.placeCount + ' places · ' + c.cities.length + ' cities · ' + c.provider;

    const pc = $('#pax-city');
    if (pc && !pc.options.length) pc.innerHTML = c.cities.map((x) => '<option value="' + x.key + '">' + esc(x.name) + '</option>').join('');
    paintAuth();
    const pills = $('#city-pills');
    if (pills) {
      pills.innerHTML = c.cities.map((city, i) =>
        '<span class="pill' + (i < 2 ? ' active' : '') + '">' + esc(city.name) +
        (i < 2 ? ' · live' : '') + '</span>').join('');
    }
  }

  /* -------------------------------------------------------------- router */

  const VIEWS = ['home', 'passenger', 'driver', 'dispatch', 'whatsapp'];

  function wireRouter() {
    window.addEventListener('hashchange', route);
  }

  function route() {
    const raw = (location.hash || '#home').replace('#', '');
    const name = VIEWS.includes(raw) ? raw : 'home';
    S.view = name;

    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === name));

    window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });

    if (name === 'passenger') initPassengerView();
    if (name === 'driver') initDriverView();
    if (name === 'dispatch') initDispatchView();
    if (name === 'whatsapp') initWhatsAppView();
  }

  /* ------------------------------------------------------------ live data */

  let refreshTimer = null;
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 350);
  }

  async function refresh() {
    try {
      const [d, r, st] = await Promise.all([
        apiGet('/api/drivers'),
        apiGet('/api/rides?limit=40'),
        apiGet('/api/stats'),
      ]);
      S.drivers = d.drivers || [];
      S.rides = r.rides || [];
      S.stats = st;
      if (S.pax.rideId) { try { S.pax.ride = await apiGet('/api/rides/' + S.pax.rideId); } catch (e) { if (/not found/i.test(e.message)) clearPaxRide(); } }
      paintAll();
    } catch (e) { /* transient */ }
  }

  async function refreshStats() {
    try {
      S.stats = await apiGet('/api/stats');
      paintKpis();
    } catch (e) { /* ignore */ }
  }

  function connectStream() {
    if (!window.EventSource) return;
    const es = new EventSource('/api/stream');

    es.addEventListener('open', () => {
      setConn(true);
    });
    es.addEventListener('error', () => setConn(false));

    const bump = () => scheduleRefresh();
    ['ride:created', 'ride:bid', 'ride:counter', 'ride:accepted', 'ride:update',
      'driver:location', 'driver:online', 'driver:offline', 'wa:out', 'presence:sweep',
      'rides:expired'].forEach((ev) => es.addEventListener(ev, bump));

    es.addEventListener('wa:out', (e) => {
      try {
        const m = JSON.parse(e.data);
        S.messages.push(m);
        if (S.messages.length > 200) S.messages.shift();
        paintMessageLog();
        if (S.view === 'whatsapp' && m.to === S.wa.phone) {
          pushBubble('in', m.text, m.at);
        }
      } catch (err) { /* ignore */ }
    });
  }

  function setConn(ok) {
    const a = $('#pax-conn');
    const b = $('#disp-conn');
    if (a) a.textContent = ok ? 'live' : 'reconnecting…';
    if (b) b.textContent = ok ? 'live' : 'reconnecting…';
  }

  function paintAll() {
    paintKpis();
    paintHeroStats();
    paintDispatch();
    paintPassenger();
    paintDriver();
    paintMaps();
  }

  /* ------------------------------------------------------------ home view */

  function wireHome() {
    const go = $('#calc-go');
    if (go) go.addEventListener('click', runCalc);

    const from = $('#calc-from');
    const to = $('#calc-to');
    [from, to].forEach((el) => el && el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runCalc();
    }));

    renderAiExamples();
  }

  async function runCalc() {
    const out = $('#calc-out');
    const from = $('#calc-from').value.trim();
    const to = $('#calc-to').value.trim();
    if (!from || !to) return;
    out.innerHTML = '<p class="small muted">Quoting…</p>';
    try {
      const d = await apiGet('/api/quote?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
      const q = d.quote;
      out.innerHTML =
        '<div class="row between" style="margin-bottom:10px">' +
          '<div><div class="small muted">' + esc(d.from.name) + ' → ' + esc(d.to.name) + '</div>' +
          '<div class="mono small" style="color:var(--text-400);margin-top:2px">' + km(q.km) + ' · ~' + q.minutes + ' min</div></div>' +
          '<div style="text-align:right"><div style="font-family:var(--font-display);font-size:24px;font-weight:600;color:var(--green-400)">' + usd(q.suggestedUsd) + '</div>' +
          '<div class="small muted">' + d.zig + ' ZiG</div></div>' +
        '</div>' +
        '<div class="compare" style="border-radius:10px">' +
          '<div class="compare-row"><span class="route">Base fare</span><span class="them">' + usd(q.breakdown.base) + '</span><span></span></div>' +
          '<div class="compare-row"><span class="route">Distance (' + km(q.km) + ')</span><span class="them">' + usd(q.breakdown.distance) + '</span><span></span></div>' +
          '<div class="compare-row"><span class="route">Time (' + q.minutes + ' min)</span><span class="them">' + usd(q.breakdown.time) + '</span><span></span></div>' +
          (q.surge > 1 ? '<div class="compare-row"><span class="route">Demand ×' + q.surge + '</span><span class="us">applied</span><span></span></div>' : '') +
        '</div>' +
        '<p class="small muted mt-1">Fair range ' + usd(q.rangeUsd[0]) + ' – ' + usd(q.rangeUsd[1]) + '. You choose.</p>';
    } catch (e) {
      out.innerHTML = '<p class="small" style="color:var(--clay-500)">' + esc(e.message) + '</p>';
    }
  }

  const AI_SAMPLES = [
    { typed: 'ndiri kuAvondale, ndoda kuenda Eastgate', note: 'Shona, locative prefix' },
    { typed: 'ngise Nkulumane ngifuna ukuya Egodini', note: 'Ndebele' },
    { typed: 'corner Samora and Nyerere', note: 'Road intersection' },
    { typed: 'sam levy', note: 'Landmark, typo-tolerant' },
    { typed: '-17.8012, 31.0511', note: 'Raw coordinates' },
    { typed: 'avondal', note: 'Misspelling' },
  ];

  function renderAiExamples() {
    const feed = $('#ai-examples');
    if (!feed) return;
    feed.innerHTML = AI_SAMPLES.map((s) =>
      '<div class="feed-item"><span class="t">in</span><span class="m">' + esc(s.typed) +
      '<br><span class="small muted">' + esc(s.note) + '</span></span></div>').join('');

    const out = $('#ai-resolved');
    if (!out) return;
    out.innerHTML = '<p class="small muted">Resolving…</p>';

    Promise.all(AI_SAMPLES.map((s) =>
      apiGet('/api/resolve?q=' + encodeURIComponent(s.typed)).then((r) => ({ s, r })).catch(() => null)
    )).then((rows) => {
      out.innerHTML = rows.filter(Boolean).map(({ s, r }) => {
        if (!r.ok) {
          return '<div class="feed-item"><span class="t">?</span><span class="m">' +
            '<span style="color:var(--clay-500)">not resolved</span> — ' + esc(s.typed) + '</span></div>';
        }
        const conf = Math.round((r.confidence || 0) * 100);
        return '<div class="feed-item"><span class="t">✓</span><span class="m">' +
          '<b>' + esc(r.place.name) + '</b> <span class="small muted">· ' + esc(r.how) + ' · ' + conf + '%</span><br>' +
          '<span class="mono small" style="color:var(--text-400)">' +
          Number(r.place.lat).toFixed(4) + ', ' + Number(r.place.lng).toFixed(4) + '</span></span></div>';
      }).join('');
    });
  }

  function paintHeroStats() {
    const el = $('#stat-drivers');
    if (!el || !S.stats) return;
    el.textContent = S.stats.drivers.online;
  }

  /* -------------------------------------------------------- hero chat demo */

  const HERO_SCRIPT = [
    { dir: 'out', text: 'ndiri kuAvondale, ndoda kuenda Eastgate' },
    { dir: 'in', text: 'Where should the driver pick you up? 📍\n\nSend a location pin, or type a place — e.g. Avondale, Sam Levy\u2019s Village, Joina City.' },
    { dir: 'out', text: 'Avondale' },
    { dir: 'in', text: '*Your trip* 🚗\n\n📍 From: *Avondale*\n🏁 To: *Eastgate Mall*\n📏 About 5.2 km · ~14 min\n\nA fair price is around *$5.50* (145.75 ZiG).\n\nYou set the price — what will you offer?' },
    { dir: 'out', text: '$5' },
    { dir: 'in', text: '✅ *Request sent!* Your code is *6478*.\n\n📍 Avondale\n🏁 Eastgate Mall\n💰 Your offer: *$5.00*\n\nI\u2019ve pinged *4 drivers* near you. I\u2019ll message you the moment one replies.' },
    { dir: 'in', text: '🚗 *Drivers are replying!*\n\n*1.* Tapiwa Moyo · 4.9★ · Toyota Wish\n    $5.00 · 0.2 km away · ~3 min\n\n*2.* Blessing Ncube · 4.8★ · Honda Fit\n    $5.50 _(counter-offer)_ · 3.7 km away · ~12 min\n\nReply with the number of the driver you want.' },
  ];

  function wireHeroChat() {
    const body = $('#hero-chat');
    const input = $('#hero-input');
    const send = $('#hero-send');
    if (!body) return;

    let i = 0;
    function step() {
      if (i >= HERO_SCRIPT.length) return;
      const m = HERO_SCRIPT[i++];
      if (m.dir === 'in') {
        const typing = document.createElement('div');
        typing.className = 'typing';
        typing.innerHTML = '<i></i><i></i><i></i>';
        body.appendChild(typing);
        body.scrollTop = body.scrollHeight;
        setTimeout(() => {
          typing.remove();
          addBubble(body, 'in', m.text);
          step();
        }, 900 + Math.random() * 500);
      } else {
        addBubble(body, 'out', m.text);
        setTimeout(step, 700);
      }
    }
    setTimeout(step, 600);

    async function sendDemo() {
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      addBubble(body, 'out', text);
      const typing = document.createElement('div');
      typing.className = 'typing';
      typing.innerHTML = '<i></i><i></i><i></i>';
      body.appendChild(typing);
      body.scrollTop = body.scrollHeight;
      try {
        const d = await apiPost('/api/sim/message', { from: '+263771234567', text: text });
        typing.remove();
        (d.replies || []).forEach((r, k) => setTimeout(() => addBubble(body, 'in', r.text), k * 320));
      } catch (e) {
        typing.remove();
        addBubble(body, 'in', '⚠️ ' + e.message);
      }
    }

    if (send) send.addEventListener('click', sendDemo);
    if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDemo(); });
  }

  function addBubble(body, dir, text) {
    const b = document.createElement('div');
    b.className = 'bubble ' + dir;
    b.innerHTML = waFmt(text) + '<span class="meta">' + clock() + '</span>';
    body.appendChild(b);
    body.scrollTop = body.scrollHeight;
    return b;
  }

  /* ------------------------------------------------------- passenger view */

  function wirePassenger() {
    const minus = $('#fare-minus');
    const plus = $('#fare-plus');
    if (minus) minus.addEventListener('click', () => setFare(S.pax.fare - 0.5));
    if (plus) plus.addEventListener('click', () => setFare(S.pax.fare + 0.5));

    const from = $('#pax-from');
    const to = $('#pax-to');
    const reQuote = debounce(() => quotePassenger(), 450);
    if (from) from.addEventListener('input', reQuote);
    if (to) to.addEventListener('input', reQuote);

    const req = $('#pax-request');
    if (req) req.addEventListener('click', requestRide);
    const gps = $('#pax-gps');
    if (gps) gps.addEventListener('click', useMyLocation);
    if (from) from.addEventListener('input', () => { S.pax.gps = null; const n = $('#pax-gps-note'); if (n) n.textContent = ''; });
    restorePassenger();
    const pc = $('#pax-city');
    if (pc) pc.addEventListener('change', onPaxCity);
  }

  function initPassengerView() {
    if (!S.mapData) return;
    if (!S.maps.pax) {
      S.maps.pax = FambaMap.create($('#pax-map'), S.mapData, { height: 750 });
    }
    quotePassenger();
    paintPassenger();
    paintMaps();
  }

  const paxCity = () => ($('#pax-city') && $('#pax-city').value) || 'harare';

  async function onPaxCity() {
    const c = paxCity();
    try {
      const md = await apiGet('/api/map?city=' + encodeURIComponent(c));
      const box = $('#pax-map');
      if (box) { box.innerHTML = ''; S.maps.pax = FambaMap.create(box, md, { height: 750 }); }
      const lab = $('#pax-city-label');
      if (lab) lab.textContent = md.centre.name.toUpperCase();
      const f = $('#pax-from'), t = $('#pax-to');
      const cbd = md.places.filter((x) => x.kind !== 'road').slice(0, 2).map((x) => x.name);
      if (cbd.length > 1) { f.value = cbd[0]; t.value = cbd[1]; }
      S.pax.touched = false;
      quotePassenger();
      paintMaps();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function quotePassenger() {
    const from = $('#pax-from');
    const to = $('#pax-to');
    if (!from || !to) return;
    const f = from.value.trim();
    const t = to.value.trim();
    if (!f || !t) return;

    try {
      const d = await apiGet('/api/quote?city=' + encodeURIComponent(paxCity()) + '&from=' + encodeURIComponent(f) + '&to=' + encodeURIComponent(t));
      S.pax.quote = d;
      const suggested = d.quote.suggestedUsd;
      if (!S.pax.touched) setFare(suggested);

      const hint = $('#fare-hint');
      /* Non-breaking spaces keep "5.2 km" and "14 min" from splitting across
       * lines in the narrow fare column. */
      if (hint) hint.textContent = 'fair price ≈ ' + usd(suggested) + ' · ' + km(d.quote.km).replace(' ', ' ') + ' · ' + d.quote.minutes + ' min';

      const pills = $('#fare-pills');
      if (pills) {
        const opts = [suggested - 1, suggested, suggested + 1, suggested + 2].map((v) => Math.max(2, Math.round(v * 2) / 2));
        pills.innerHTML = opts.map((v) =>
          '<span class="pill' + (Math.abs(v - S.pax.fare) < 0.01 ? ' active' : '') + '" data-fare="' + v + '">' + usd(v) + '</span>').join('');
        $$('.pill[data-fare]', pills).forEach((p) => p.addEventListener('click', () => {
          S.pax.touched = true;
          setFare(Number(p.dataset.fare));
        }));
      }

      const sug = $('#pax-suggest');
      if (sug) {
        sug.innerHTML = '<span class="pill">' + esc(d.from.name) + '</span><span class="pill">→</span><span class="pill">' + esc(d.to.name) + '</span>';
      }
    } catch (e) {
      const hint = $('#fare-hint');
      if (hint) hint.textContent = e.message;
    }
  }

  function setFare(v) {
    S.pax.fare = Math.max(1, Math.round(v * 100) / 100);
    const a = $('#fare-amount');
    if (a) a.textContent = usd(S.pax.fare);
    $$('.pill[data-fare]').forEach((p) => p.classList.toggle('active', Math.abs(Number(p.dataset.fare) - S.pax.fare) < 0.01));
  }

  /* A booking lives in this browser: the ride id and its secret token are kept in
   * localStorage so a refresh (or a dropped data connection) never loses a ride. */
  const PAX_KEY = 'famba_pax';
  function loadPaxStore() { try { return JSON.parse(localStorage.getItem(PAX_KEY) || '{}'); } catch (e) { return {}; } }
  function savePaxStore(patch) { localStorage.setItem(PAX_KEY, JSON.stringify(Object.assign(loadPaxStore(), patch))); }
  const paxHeaders = () => ({ 'x-passenger-token': S.pax.token || '' });

  function restorePassenger() {
    const st = loadPaxStore();
    const name = $('#pax-name'), phone = $('#pax-phone');
    if (name && st.name) name.value = st.name;
    if (phone && st.phone) phone.value = st.phone;
    if (st.rideId && st.token) { S.pax.rideId = st.rideId; S.pax.token = st.token; syncPaxRide(); }
  }

  /** Fetch the passenger's own ride directly, so it never falls off the 40-ride feed. */
  async function syncPaxRide() {
    if (!S.pax.rideId) return;
    try {
      S.pax.ride = await apiGet('/api/rides/' + S.pax.rideId);
      paintPassenger();
    } catch (e) {
      if (/not found/i.test(e.message)) clearPaxRide();
    }
  }

  function clearPaxRide() {
    S.pax.rideId = null; S.pax.token = ''; S.pax.ride = null;
    savePaxStore({ rideId: null, token: null });
    paintPassenger();
  }

  function useMyLocation() {
    const note = $('#pax-gps-note');
    if (!navigator.geolocation) { if (note) note.textContent = 'Your browser cannot share a location. Type your pickup instead.'; return; }
    if (note) note.textContent = 'Finding you…';
    navigator.geolocation.getCurrentPosition((pos) => {
      S.pax.gps = { lat: pos.coords.latitude, lng: pos.coords.longitude, name: 'My location', city: paxCity() };
      $('#pax-from').value = 'My location';
      if (note) note.textContent = 'Using your exact location (±' + Math.round(pos.coords.accuracy) + ' m).';
      quotePassenger();
    }, () => {
      S.pax.gps = null;
      if (note) note.textContent = 'Could not get your location. Allow location access, or type your pickup.';
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  }

  async function requestRide() {
    if (S.pax.busy) return;
    const from = $('#pax-from').value.trim();
    const to = $('#pax-to').value.trim();
    const name = $('#pax-name').value.trim();
    const phone = $('#pax-phone').value.trim();
    if (name.length < 2) return toast('Enter your name', 'err');
    if (!/^[+\d][\d\s-]{8,}$/.test(phone)) return toast('Enter your phone number, e.g. 0771234567', 'err');
    if (!from || !to) return toast('Add a pickup and a drop-off', 'err');

    S.pax.busy = true;
    const btn = $('#pax-request');
    btn.disabled = true;
    btn.textContent = 'Finding drivers…';

    try {
      const d = await apiPost('/api/rides', {
        city: paxCity(),
        from: from,
        pickup: S.pax.gps && from === 'My location' ? S.pax.gps : undefined,
        to: to,
        fareUsd: S.pax.fare,
        payment: $('#pax-payment').value,
        passengerPhone: phone,
        passengerName: name,
      });
      S.pax.rideId = d.ride.id;
      S.pax.token = d.passengerToken;
      S.pax.ride = d.ride;
      savePaxStore({ rideId: d.ride.id, token: d.passengerToken, name: name, phone: phone });
      toast(d.offersSent ? 'Offer sent to ' + d.offersSent + ' driver' + (d.offersSent === 1 ? '' : 's') + ' nearby' : 'No drivers are online near you right now. We will keep looking for 3 minutes.');
      paintPassenger();
      scheduleRefresh();

    } catch (e) {
      toast(e.message, 'err');
    } finally {
      S.pax.busy = false;
      paintPassenger();
    }
  }

  function currentPaxRide() {
    if (!S.pax.rideId) return null;
    return S.pax.ride || S.rides.find((r) => r.id === S.pax.rideId) || null;
  }

  function paintPassenger() {
    const ride = currentPaxRide();

    const offersPanel = $('#pax-offers-panel');
    const statusPanel = $('#pax-status-panel');

    const reqBtn = $('#pax-request');
    if (reqBtn && !S.pax.busy) {
      const live = !!ride && ['requested', 'offered', 'accepted', 'arrived', 'started'].includes(ride.status);
      reqBtn.disabled = live;
      reqBtn.textContent = live ? 'Ride in progress' : 'Find a driver';
    }

    if (!ride) {
      if (offersPanel) offersPanel.style.display = 'none';
      if (statusPanel) statusPanel.style.display = 'none';
      return;
    }

    const open = ['requested', 'offered'].includes(ride.status);
    const bids = (ride.offers || []).filter((o) => ['sent', 'bid', 'countered'].includes(o.status));

    if (offersPanel) {
      offersPanel.style.display = open && bids.length ? 'block' : 'none';
      const count = $('#pax-offers-count');
      if (count) count.textContent = bids.length + ' replied';
      const box = $('#pax-offers');
      if (box && bids.length) {
        const best = Math.min.apply(null, bids.map((b) => b.priceUsd));
        box.innerHTML = bids.map((o) => {
          const isBest = o.priceUsd === best;
          return '<div class="offer-card' + (isBest ? ' best' : '') + '">' +
            '<div class="price">' + usd(o.priceUsd) + (isBest ? '<em>best price</em>' : '') + '</div>' +
            '<button class="btn btn-primary btn-sm" data-offer="' + o.id + '">Choose</button>' +
            '<div class="who"><b>' + esc(o.driverName) + '</b>' +
            '<span>' + (o.rating || '5.0') + '★ · ' + esc(o.vehicle || 'Car') + ' · ' + esc(o.plate || '') + '</span></div>' +
            '<div class="meta"><span>📍 ' + km(o.distanceToPickupKm) + ' away</span><span>⏱ ~' + o.etaMinutes + ' min</span></div>' +
            '</div>';
        }).join('');
        $$('[data-offer]', box).forEach((b) => b.addEventListener('click', () => chooseOffer(b.dataset.offer)));
      }
    }

    if (statusPanel) {
      statusPanel.style.display = 'block';
      const chip = $('#pax-status-chip');
      if (chip) {
        chip.textContent = ride.status;
        chip.className = 'chip' + (ride.status === 'completed' ? '' : ride.status === 'cancelled' || ride.status === 'expired' ? ' clay' : ' gold');
      }
      const track = $('#pax-track');
      if (track) track.innerHTML = renderTrack(ride.status);

      const detail = $('#pax-ride-detail');
      if (detail) detail.innerHTML = renderRideDetail(ride, 'passenger');
    }
  }

  async function chooseOffer(offerId) {
    if (!S.pax.rideId) return;
    try {
      await apiPost('/api/rides/' + S.pax.rideId + '/choose', { offerId: offerId }, paxHeaders());
      toast('Driver confirmed — they are on the way');
      await refresh();
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  const TRACK_STEPS = [
    { key: 'requested', label: 'Requested' },
    { key: 'offered', label: 'Bidding' },
    { key: 'accepted', label: 'Matched' },
    { key: 'arrived', label: 'Arrived' },
    { key: 'started', label: 'Riding' },
    { key: 'completed', label: 'Done' },
  ];

  function renderTrack(status) {
    const order = TRACK_STEPS.map((s) => s.key);
    const idx = order.indexOf(status);
    let html = '';
    TRACK_STEPS.forEach((s, i) => {
      const cls = i < idx ? 'done' : i === idx ? 'current' : '';
      html += '<div class="track-node ' + cls + '"><div class="track-dot"></div><span>' + s.label + '</span></div>';
      if (i < TRACK_STEPS.length - 1) {
        html += '<div class="track-line ' + (i < idx ? 'done' : '') + '"></div>';
      }
    });
    return html;
  }

  function renderRideDetail(ride, who) {
    const rows = [];
    rows.push('<div class="row between" style="margin-bottom:8px"><span class="small muted">Pickup</span><b class="small">' + esc(ride.pickup.name) + '</b></div>');
    rows.push('<div class="row between" style="margin-bottom:8px"><span class="small muted">Drop-off</span><b class="small">' + esc(ride.dropoff.name) + '</b></div>');
    rows.push('<div class="row between" style="margin-bottom:8px"><span class="small muted">Fare</span><b class="small" style="color:var(--green-400)">' + usd(ride.fareUsd) + ' <span class="muted">· ' + (ride.fareZig || '') + ' ZiG</span></b></div>');

    if (ride.driverName) {
      rows.push('<div class="divider"></div>');
      rows.push('<div class="row" style="gap:10px"><div class="driver-avatar online">' + initials(ride.driverName) + '</div>' +
        '<div class="driver-meta"><b>' + esc(ride.driverName) + '</b><span>' + esc(ride.vehicle || '') + ' · ' + esc(ride.plate || '') + '</span></div>' +
        '<div class="driver-dist">' + (ride.driverRating || '5.0') + '★</div></div>');
    }

    if (ride.code) {
      rows.push('<div class="divider"></div>');
      rows.push('<div class="row between"><span class="small muted">Trip code</span><span class="mono" style="font-size:19px;letter-spacing:.16em;color:var(--gold-500)">' + esc(ride.code) + '</span></div>');
    }

    if (who === 'passenger') {
      const open = ['requested', 'offered', 'accepted', 'arrived'].includes(ride.status);
      if (ride.status === 'requested' || ride.status === 'offered') {
        rows.push('<p class="small muted mt-2">Waiting for drivers. Your offer stays open for about 3 minutes.</p>');
      }
      if (open) {
        rows.push('<button class="btn btn-ghost btn-block btn-sm mt-2" data-cancel="' + ride.id + '">Cancel ride</button>');
      }
      if (ride.status === 'completed') {
        rows.push('<div class="divider"></div>');
        if (ride.passengerRating) {
          rows.push('<p class="small center">You rated this trip ' + '★'.repeat(ride.passengerRating) + '. Thank you!</p>');
        } else {
          rows.push('<p class="small center">How was ' + esc(ride.driverName || 'your driver') + '?</p>' +
            '<div class="pills" style="justify-content:center">' + [1, 2, 3, 4, 5].map((n) =>
              '<span class="pill" data-rate="' + n + '">' + n + ' ★</span>').join('') + '</div>');
        }
      }
      if (['completed', 'cancelled', 'expired'].includes(ride.status)) {
        rows.push('<button class="btn btn-primary btn-block btn-sm mt-2" data-newride="1">' + (ride.status === 'completed' ? 'Book another ride' : 'Try again') + '</button>');
      }
      setTimeout(() => {
        const b = $('[data-cancel="' + ride.id + '"]');
        if (b) b.addEventListener('click', async () => {
          try { await apiPost('/api/rides/' + ride.id + '/cancel', {}, paxHeaders()); toast('Ride cancelled'); await syncPaxRide(); refresh(); }
          catch (e) { toast(e.message, 'err'); }
        });
        $$('[data-rate]').forEach((p) => p.addEventListener('click', async () => {
          try { await apiPost('/api/rides/' + ride.id + '/rate', { stars: Number(p.dataset.rate) }, paxHeaders()); toast('Thanks for rating your driver'); await syncPaxRide(); }
          catch (e) { toast(e.message, 'err'); }
        }));
        const nr = $('[data-newride]');
        if (nr) nr.addEventListener('click', clearPaxRide);
      }, 0);
    }

    return rows.join('');
  }

  /* ---------------------------------------------------------- driver view */

  function wireDriver() {
    wireDriverAuth();

    const toggle = $('#drv-toggle');
    if (toggle) toggle.addEventListener('click', toggleDriverOnline);

    const go = $('#drv-loc-go');
    if (go) go.addEventListener('click', sendDriverLocation);

    const loc = $('#drv-loc');
    if (loc) loc.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDriverLocation(); });

    const pin = $('#drv-pin');
    if (pin) pin.addEventListener('click', sendDriverPin);

    const refreshBtn = $('#drv-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', refresh);
  }

  function initDriverView() {
    if (!S.mapData) return;
    if (!S.maps.drv) S.maps.drv = FambaMap.create($('#drv-map'), S.mapData, { height: 750 });

    paintAuth();

    const pills = $('#drv-loc-pills');
    if (pills && !pills.children.length) {
      ['ndiri kuBorrowdale', 'Avondale', 'Joina City', 'corner Samora and Nyerere', 'RGM Airport'].forEach((t) => {
        const p = document.createElement('span');
        p.className = 'pill';
        p.textContent = t;
        p.addEventListener('click', () => { $('#drv-loc').value = t; sendDriverLocation(); });
        pills.appendChild(p);
      });
    }

    paintDriver();
    paintMaps();
  }

  function feePct() { return (S.cfg && S.cfg.platform ? S.cfg.platform.feePct : 0); }
  function subUsd() { return (S.cfg && S.cfg.platform ? S.cfg.platform.subscriptionUsd : 5); }

  function myDriver() {
    const id = S.drv.id || localStorage.getItem('famba_driver') || null;
    if (!id) return null;
    S.drv.id = id;
    return S.drivers.find((d) => d.id === id) || null;
  }

  function setSession(r) {
    localStorage.setItem('famba_token', r.token);
    localStorage.setItem('famba_driver', r.driver.id);
    S.drv.id = r.driver.id;
  }

  function wireDriverAuth() {
    const reg = $('#drv-reg-form'), login = $('#drv-login-form'), err = $('#drv-auth-err');
    const tabReg = $('#drv-tab-reg'), tabLogin = $('#drv-tab-login');
    if (!reg) return;
    const show = (r) => {
      reg.style.display = r ? '' : 'none';
      login.style.display = r ? 'none' : '';
      tabReg.className = 'btn btn-sm grow ' + (r ? 'btn-primary' : 'btn-ghost');
      tabLogin.className = 'btn btn-sm grow ' + (r ? 'btn-ghost' : 'btn-primary');
      err.textContent = '';
    };
    tabReg.addEventListener('click', () => show(true));
    tabLogin.addEventListener('click', () => show(false));

    let gps = null;
    $('#reg-place').addEventListener('input', () => { gps = null; $('#reg-gps-note').textContent = ''; });
    $('#reg-gps').addEventListener('click', () => {
      if (!navigator.geolocation) return toast('GPS is not available on this device', 'err');
      navigator.geolocation.getCurrentPosition((pos) => {
        gps = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        if (!$('#reg-place').value.trim()) $('#reg-place').value = 'My GPS location';
        $('#reg-gps-note').textContent = 'GPS captured (' + gps.lat.toFixed(4) + ', ' + gps.lng.toFixed(4) + ')';
      }, () => toast('Could not read your GPS. Type your suburb instead.', 'err'), { enableHighAccuracy: true, timeout: 10000 });
    });

    reg.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        const r = await apiPost('/api/drivers/register', {
          name: $('#reg-name').value, phone: $('#reg-phone').value, innbucks: $('#reg-innbucks').value,
          vehicle: $('#reg-vehicle').value, plate: $('#reg-plate').value, city: $('#reg-city').value,
          place: $('#reg-place').value, pin: $('#reg-pin').value,
          lat: gps ? gps.lat : undefined, lng: gps ? gps.lng : undefined,
        });
        setSession(r);
        toast('Welcome to Famba, ' + r.driver.name.split(' ')[0] + '!');
        await refresh();
        paintAuth();
      } catch (ex) { err.textContent = ex.message; }
    });

    login.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        const r = await apiPost('/api/drivers/login', { phone: $('#login-phone').value, pin: $('#login-pin').value });
        setSession(r);
        await refresh();
        paintAuth();
      } catch (ex) { err.textContent = ex.message; }
    });

    $('#drv-logout').addEventListener('click', () => {
      localStorage.removeItem('famba_token');
      localStorage.removeItem('famba_driver');
      S.drv.id = null;
      paintAuth();
    });

    $('#drv-pay-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const d = myDriver();
      if (!d) return;
      try {
        await apiPost('/api/drivers/' + d.id + '/pay', { reference: $('#pay-ref').value, amountUsd: $('#pay-amt').value });
        $('#pay-ref').value = ''; $('#pay-amt').value = '';
        toast('Payment sent for confirmation');
        paintAuth();
      } catch (ex) { toast(ex.message, 'err'); }
    });

    const aKey = $('#admin-key');
    if ($('#admin-load')) $('#admin-load').addEventListener('click', loadAdminPayments);
    if (aKey) aKey.value = sessionStorage.getItem('famba_admin') || '';
  }

  async function ensureDriverMap(d) {
    if (!d || !d.city || S.drvMapCity === d.city || S.drvMapBusy) return;
    S.drvMapBusy = true;
    try {
      const md = await apiGet('/api/map?city=' + encodeURIComponent(d.city));
      const box = $('#drv-map');
      if (box) { box.innerHTML = ''; S.maps.drv = FambaMap.create(box, md, { height: 750 }); }
      S.drvMapCity = d.city;
      const chip = $('#drv-map-chip');
      if (chip) chip.textContent = md.centre.name;
      paintMaps();
    } catch (e) { /* map is decorative */ } finally { S.drvMapBusy = false; }
  }

  async function paintAuth() {
    const cfg = S.cfg;
    if (cfg && cfg.cities) {
      const sel = $('#reg-city');
      if (sel && !sel.options.length) sel.innerHTML = cfg.cities.map((c) => '<option value="' + c.key + '">' + esc(c.name) + '</option>').join('');
      $$('.sub-price').forEach((n) => { n.textContent = '$' + subUsd().toFixed(2); });
      $$('.fee-number').forEach((n) => { n.textContent = cfg.platform.innbucksNumber; });
    }
    const d = myDriver();
    const authBox = $('#drv-auth'), meBox = $('#drv-me');
    if (!authBox || !meBox) return;
    authBox.style.display = d ? 'none' : '';
    meBox.style.display = d ? '' : 'none';
    if (!d) return;
    $('#drv-me-name').textContent = d.name;
    $('#drv-me-sub').textContent = (d.vehicle || '') + ' · ' + (d.plate || '') + ' · ' + ((cfg && cfg.cities.find((c) => c.key === d.city) || {}).name || d.city);
    try {
      const me = await apiGet('/api/drivers/' + d.id + '/me');
      const sb = me.subscription;
      $('#drv-sub-status').textContent = sb.active ? sb.daysLeft + ' day' + (sb.daysLeft === 1 ? '' : 's') + ' left' : 'Expired — pay to go online';
      $('#drv-pay-list').innerHTML = me.payments.map((p) =>
        '<div>' + esc(p.reference) + ' · ' + usd(p.amountCents / 100) + ' · ' + esc(p.status) + '</div>').join('');
    } catch (ex) {
      // Token no longer valid (server restarted or logged in elsewhere)
      localStorage.removeItem('famba_token'); localStorage.removeItem('famba_driver'); S.drv.id = null;
      authBox.style.display = ''; meBox.style.display = 'none';
    }
  }

  async function loadAdminPayments() {
    const key = $('#admin-key').value;
    sessionStorage.setItem('famba_admin', key);
    const box = $('#admin-pay-list');
    try {
      const r = await apiGet('/api/admin/payments', { 'x-admin-key': key });
      const owed = r.drivers.filter((d) => !d.subscriptionActive).map((d) =>
        '<div>' + esc(d.name) + ' (' + esc(d.phone) + ') subscription <b>expired</b></div>').join('');
      const pend = r.payments.map((p) =>
        '<div class="mt-1"><b>' + esc(p.driverName) + '</b> · ' + esc(p.reference) + ' · ' + usd(p.amountCents / 100) + ' · ' + esc(p.status) +
        (p.status === 'pending' ? ' <button class="btn btn-primary btn-sm" data-pay-ok="' + p.id + '">Confirm</button> <button class="btn btn-ghost btn-sm" data-pay-no="' + p.id + '">Reject</button>' : '') + '</div>').join('');
      box.innerHTML = (owed || '<div class="muted">All driver subscriptions are active.</div>') + pend;
      $$('[data-pay-ok]', box).forEach((b) => b.addEventListener('click', async () => { await apiPost('/api/admin/payments/' + b.dataset.payOk + '/confirm', {}, { 'x-admin-key': key }); loadAdminPayments(); }));
      $$('[data-pay-no]', box).forEach((b) => b.addEventListener('click', async () => { await apiPost('/api/admin/payments/' + b.dataset.payNo + '/reject', {}, { 'x-admin-key': key }); loadAdminPayments(); }));
    } catch (ex) { box.textContent = ex.message; }
  }

  async function toggleDriverOnline() {
    const d = myDriver();
    if (!d) return;
    try {
      const path = '/api/drivers/' + d.id + (d.available ? '/offline' : '/online');
      await apiPost(path, {});
      toast(d.available ? 'You are offline' : 'You are online — requests will arrive');
      await refresh();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function sendDriverLocation() {
    const d = myDriver();
    const val = $('#drv-loc').value.trim();
    if (!d || !val) return;
    const out = $('#drv-loc-out');
    out.innerHTML = '<p class="small muted">Reading…</p>';
    try {
      const r = await apiPost('/api/drivers/' + d.id + '/location', { place: val });
      out.innerHTML = '<div class="chip" style="border-color:rgba(0,196,106,.4)">📍 ' + esc(r.resolved.name) +
        ' · <span class="mono">' + Number(r.resolved.lat).toFixed(4) + ', ' + Number(r.resolved.lng).toFixed(4) + '</span></div>';
      if (S.maps.drv) S.maps.drv.ping(r.resolved.lat, r.resolved.lng);
      toast('Location updated: ' + r.resolved.name);
      await refresh();
    } catch (e) {
      out.innerHTML = '<p class="small" style="color:var(--clay-500)">' + esc(e.message) + '</p>';
    }
  }

  async function sendDriverPin() {
    const d = myDriver();
    if (!d || !S.mapData) return;
    // Pick a real place near the driver and send it as a pin, the way WhatsApp would.
    const places = S.mapData.places.filter((p) => p.name !== 'CBD');
    const p = places[Math.floor(Math.random() * places.length)];
    const lat = p.lat + (Math.random() - 0.5) * 0.006;
    const lng = p.lng + (Math.random() - 0.5) * 0.006;
    try {
      await apiPost('/api/drivers/' + d.id + '/location', { lat: lat, lng: lng, name: p.name });
      toast('Pin sent from ' + p.name);
      if (S.maps.drv) S.maps.drv.ping(lat, lng, '#FFC53D');
      await refresh();
    } catch (e) { toast(e.message, 'err'); }
  }

  const paintAuthSoon = debounce(() => paintAuth(), 800);

  function paintDriver() {
    const d = myDriver();
    if (!d) return;
    paintAuthSoon();
    ensureDriverMap(d);

    const chip = $('#drv-online-chip');
    if (chip) {
      chip.className = 'chip' + (d.available ? '' : ' muted');
      chip.innerHTML = '<span class="dot" style="background:' + (d.available ? 'var(--green-500)' : 'var(--text-400)') + '"></span><span>' +
        (d.available ? 'online' : 'offline') + '</span>';
    }

    const btn = $('#drv-toggle');
    if (btn) btn.textContent = d.available ? 'Go offline' : 'Go online';

    const hint = $('#drv-hint');
    if (hint && d.location) {
      hint.innerHTML = 'Last seen at <b>' + esc(d.location.name) + '</b> · ' + esc(d.locationSource || 'text');
    }

    const pos = $('#drv-map-pos');
    if (pos && d.location) pos.textContent = d.location.name;

    // Offers waiting for this driver
    const open = S.rides.filter((r) => ['requested', 'offered'].includes(r.status));
    const mine = [];
    for (const r of open) {
      const o = (r.offers || []).find((x) => x.driverId === d.id);
      if (o && ['sent', 'bid', 'countered'].includes(o.status)) mine.push({ ride: r, offer: o });
    }

    const panel = $('#drv-offers-panel');
    if (panel) {
      panel.style.display = mine.length ? 'block' : 'none';
      const c = $('#drv-offers-count');
      if (c) c.textContent = mine.length + ' waiting';
      const box = $('#drv-offers');
      if (box) {
        box.innerHTML = mine.map(({ ride, offer }) =>
          '<div class="offer-card">' +
            '<div class="price">' + usd(ride.fareUsd) + '<em>you keep ' + usd(ride.fareUsd * (1 - feePct() / 100)) + '</em></div>' +
            '<button class="btn btn-primary btn-sm" data-accept="' + ride.id + '">Accept</button>' +
            '<div class="who"><b>' + esc(ride.pickup.name) + ' → ' + esc(ride.dropoff.name) + '</b>' +
            '<span>' + km(ride.distanceKm) + ' trip · ~' + (ride.quote ? ride.quote.minutes : '?') + ' min driving</span></div>' +
            '<div class="meta"><span>📍 ' + km(offer.distanceToPickupKm) + ' to pickup</span><span>💰 cash</span></div>' +
          '</div>').join('');
        $$('[data-accept]', box).forEach((b) => b.addEventListener('click', () => acceptRide(b.dataset.accept)));
      }
    }

    // Active trip
    const active = S.rides.find((r) => r.driverId === d.id && ['accepted', 'arrived', 'started'].includes(r.status));
    const tripPanel = $('#drv-trip-panel');
    if (tripPanel) {
      tripPanel.style.display = active ? 'block' : 'none';
      if (active) {
        const chip2 = $('#drv-trip-chip');
        if (chip2) { chip2.textContent = active.status; chip2.className = 'chip gold'; }
        const track = $('#drv-track');
        if (track) track.innerHTML = renderTrack(active.status);
        const detail = $('#drv-trip-detail');
        if (detail) detail.innerHTML = renderRideDetail(active, 'driver');

        const actions = $('#drv-actions');
        if (actions) {
          const steps = [
            { s: 'accepted', next: 'arrive', label: 'I have arrived' },
            { s: 'arrived', next: 'start', label: 'Start trip' },
            { s: 'started', next: 'complete', label: 'Complete trip' },
          ];
          const step = steps.find((x) => x.s === active.status);
          actions.innerHTML = step
            ? '<button class="btn btn-primary btn-sm" data-act="' + step.next + '">' + step.label + '</button>'
            : '';
          const b = $('[data-act]', actions);
          if (b) b.addEventListener('click', () => tripAction(active.id, b.dataset.act));
        }
      }
    }
  }

  async function acceptRide(rideId) {
    const d = myDriver();
    if (!d) return;
    try {
      await apiPost('/api/rides/' + rideId + '/accept', { driverId: d.id });
      toast('Offer sent — waiting for the passenger to choose');
      await refresh();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function tripAction(rideId, action) {
    try {
      await apiPost('/api/rides/' + rideId + '/' + action, {});
      toast('Trip updated: ' + action);
      await refresh();
    } catch (e) { toast(e.message, 'err'); }
  }

  /* -------------------------------------------------------- dispatch view */

  function initDispatchView() {
    if (!S.mapData) return;
    if (!S.maps.disp) S.maps.disp = FambaMap.create($('#disp-map'), S.mapData, { height: 820 });
    paintDispatch();
    paintMaps();
    loadMessages();
    setInterval(() => {
      const c = $('#disp-clock');
      if (c) c.textContent = clock();
    }, 1000);
  }

  function paintKpis() {
    const box = $('#disp-kpis');
    if (!box || !S.stats) return;
    const r = S.stats.rides;
    const d = S.stats.drivers;
    box.innerHTML =
      kpi('Active rides', r.active, '') +
      kpi('Completed', r.completed, 'green') +
      kpi('GMV', usd(r.gmvUsd), 'gold') +
      kpi('Drivers online', d.online + '/' + d.total, '');
  }

  function kpi(label, value, cls) {
    return '<div class="kpi"><div class="label">' + label + '</div><div class="value ' + (cls || '') + '">' + value + '</div></div>';
  }

  function paintDispatch() {
    if (S.view !== 'dispatch') return;

    const fleet = $('#disp-drivers');
    if (fleet) {
      const sorted = S.drivers.slice().sort((a, b) => (b.available ? 1 : 0) - (a.available ? 1 : 0));
      fleet.innerHTML = sorted.map((d) =>
        '<div class="driver-row" data-driver="' + d.id + '">' +
          '<div class="driver-avatar' + (d.available ? ' online' : '') + '">' + initials(d.name) + '</div>' +
          '<div class="driver-meta"><b>' + esc(d.name) + '</b><span>' + esc(d.vehicle || '') + ' · ' + esc(d.location ? d.location.name : 'no location') + '</span></div>' +
          '<div class="driver-dist">' + (d.available ? 'free' : 'off') + '</div>' +
        '</div>').join('');
      $$('[data-driver]', fleet).forEach((row) => row.addEventListener('click', () => {
        const d = S.drivers.find((x) => x.id === row.dataset.driver);
        if (d && d.location) S.maps.disp && S.maps.disp.ping(d.location.lat, d.location.lng, '#FFC53D');
      }));
    }

    const fc = $('#disp-fleet-count');
    if (fc) fc.textContent = S.drivers.length;

    const feed = $('#disp-feed');
    if (feed) {
      const recent = S.rides.slice(0, 14);
      feed.innerHTML = recent.length ? recent.map((r) => {
        const t = r.timeline && r.timeline.length ? r.timeline[r.timeline.length - 1] : null;
        return '<div class="feed-item"><span class="t">' + clock(r.createdAt) + '</span><span class="m">' +
          '<b>' + esc(r.pickup.name) + ' → ' + esc(r.dropoff.name) + '</b> · ' + usd(r.fareUsd) +
          '<br><span class="small muted">' + esc(r.status) + (t ? ' · ' + esc(t.note) : '') + '</span></span></div>';
      }).join('') : '<div class="empty">No rides yet</div>';
      const rc = $('#disp-rides-count');
      if (rc) rc.textContent = S.rides.length;
    }

    paintMessageLog();
  }

  async function loadMessages() {
    try {
      const d = await apiGet('/api/messages?limit=120');
      S.messages = d.messages || [];
      paintMessageLog();
    } catch (e) { /* ignore */ }
  }

  function paintMessageLog() {
    const box = $('#disp-msgs');
    if (!box || S.view !== 'dispatch') return;
    const list = S.messages.slice(-40).reverse();
    box.innerHTML = list.length ? list.map((m) =>
      '<div class="feed-item"><span class="t">' + clock(m.at) + '</span><span class="m">' +
        '<b>' + (m.direction === 'out' ? '→ ' + esc(String(m.to || '').slice(-9)) : '← ' + esc(String(m.from || '').slice(-9))) + '</b> ' +
        esc(String(m.text || '').slice(0, 70)) + '</span></div>').join('')
      : '<div class="empty">No messages yet</div>';
  }

  /* --------------------------------------------------------------- maps */

  function paintMaps() {
    const active = S.rides.filter((r) => ['requested', 'offered', 'accepted', 'arrived', 'started'].includes(r.status));

    if (S.maps.pax) {
      S.maps.pax.setDrivers(S.drivers);
      const mine = currentPaxRide();
      S.maps.pax.setRides(mine ? [mine] : active.slice(0, 3));
      const eta = $('#pax-map-eta');
      if (eta) {
        if (mine && mine.etaMinutes) eta.textContent = '~' + mine.etaMinutes + ' min away';
        else if (mine) eta.textContent = mine.status;
        else eta.textContent = '—';
      }
    }

    if (S.maps.drv) {
      S.maps.drv.setDrivers(S.drivers);
      const d = myDriver();
      const trip = d ? S.rides.find((r) => r.driverId === d.id && ['accepted', 'arrived', 'started'].includes(r.status)) : null;
      S.maps.drv.setRides(trip ? [trip] : []);
    }

    if (S.maps.disp) {
      S.maps.disp.setDrivers(S.drivers);
      S.maps.disp.setRides(active);
      const chip = $('#disp-map-chip');
      if (chip) chip.textContent = 'Harare · ' + S.drivers.filter((d) => d.available).length + ' available';
    }
  }

  /* ------------------------------------------------------------ whatsapp */

  const QUICK = [
    'hi',
    'ndiri kuAvondale, ndoda kuenda Eastgate',
    '5',
    'status',
    'driver',
    'help',
    'ndasvika',
    'cancel',
  ];

  function wireWhatsApp() {
    const send = $('#wa-send');
    const input = $('#wa-input');
    if (send) send.addEventListener('click', sendWa);
    if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendWa(); });

    const phone = $('#wa-phone');
    if (phone) phone.addEventListener('change', () => {
      S.wa.phone = normalizePhone(phone.value);
      resetWaChat();
    });

    const reset = $('#wa-reset');
    if (reset) reset.addEventListener('click', resetWaChat);

    $$('[data-script]').forEach((b) => b.addEventListener('click', () => runScript(b.dataset.script)));

    const q = $('#wa-quick');
    if (q) {
      q.innerHTML = QUICK.map((t) => '<span class="pill" data-quick="' + esc(t) + '">' + esc(t) + '</span>').join('');
      $$('[data-quick]', q).forEach((p) => p.addEventListener('click', () => {
        $('#wa-input').value = p.dataset.quick;
        sendWa();
      }));
    }
  }

  function normalizePhone(p) {
    let d = String(p || '').replace(/[^\d+]/g, '');
    if (d.startsWith('+263')) return d;
    if (d.startsWith('263')) return '+' + d;
    if (d.startsWith('0')) return '+263' + d.slice(1);
    return '+' + d;
  }

  function initWhatsAppView() {
    if (!S.wa.greeted) {
      resetWaChat();
      S.wa.greeted = true;
    }
  }

  function resetWaChat() {
    const body = $('#wa-chat');
    if (!body) return;
    body.innerHTML = '';
    S.wa.seen = [];
    const sub = $('#wa-sub');
    if (sub) sub.textContent = 'online · replies instantly';
    const sess = $('#wa-session');
    if (sess) sess.textContent = S.wa.phone;
    pushBubble('in', 'Mhoro! 👋 Welcome to *Famba* — rides on WhatsApp.\n\nTell me where you\u2019re going, e.g.\n_Avondale to Eastgate_\n\nOr type *driver* to earn with your car.\nType *help* for everything else.', Date.now(), true);
  }

  function pushBubble(dir, text, at, instant) {
    const body = $('#wa-chat');
    if (!body) return;
    /* Replies arrive twice: once in the POST response and once on the SSE
     * stream. Same message, same timestamp -- so drop the second copy rather
     * than showing every bot line twice. */
    if (dir === 'in') {
      const key = (at || 0) + '|' + text;
      S.wa.seen = S.wa.seen || [];
      if (S.wa.seen.indexOf(key) >= 0) return;
      S.wa.seen.push(key);
      if (S.wa.seen.length > 80) S.wa.seen.shift();
    }
    if (dir === 'in') S.wa.count = (S.wa.count || 0) + 1;
    const b = document.createElement('div');
    b.className = 'bubble ' + dir;
    b.innerHTML = waFmt(text) + '<span class="meta">' + clock(at) + '</span>';
    if (instant) b.style.animation = 'none';
    body.appendChild(b);
    body.scrollTop = body.scrollHeight;
  }

  async function sendWa() {
    if (S.wa.busy) return;
    const input = $('#wa-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';

    pushBubble('out', text, Date.now());

    const body = $('#wa-chat');
    const typing = document.createElement('div');
    typing.className = 'typing';
    typing.innerHTML = '<i></i><i></i><i></i>';
    body.appendChild(typing);
    body.scrollTop = body.scrollHeight;

    S.wa.busy = true;
    const before = S.wa.count || 0;
    try {
      const d = await apiPost('/api/sim/message', { from: S.wa.phone, text: text });
      typing.remove();
      const replies = d.replies || [];
      for (let i = 0; i < replies.length; i++) {
        await new Promise((r) => setTimeout(r, 220));
        pushBubble('in', replies[i].text, replies[i].at);
      }
      /* Ride creation dispatches asynchronously, so the POST can come back
       * empty while the reply lands on the SSE stream a beat later. Give the
       * stream a moment before calling it silence. */
      if (!replies.length) {
        await new Promise((r) => setTimeout(r, 900));
        if ((S.wa.count || 0) === before) pushBubble('in', '(no reply)', Date.now());
      }
      const sess = $('#wa-session');
      if (sess) sess.textContent = d.session.role + ' · ' + d.session.state;
      scheduleRefresh();
    } catch (e) {
      typing.remove();
      pushBubble('in', '⚠️ ' + e.message, Date.now());
    } finally {
      S.wa.busy = false;
    }
  }

  async function runScript(kind) {
    if (kind === 'clear') { resetWaChat(); return; }

    const scripts = {
      passenger: [
        'hi',
        'ndiri kuAvondale, ndoda kuenda Eastgate',
        '5',
        'status',
      ],
      driver: [
        'driver',
        'Tendai Marufu',
        'Toyota Corolla',
        'AEX 5521',
        'Harare',
        'ndiri kuBorrowdale',
      ],
    };

    const lines = scripts[kind];
    if (!lines) return;

    if (kind === 'driver') {
      // Switch the simulated number to a fresh driver so onboarding is real.
      S.wa.phone = '+263779998887';
      const p = $('#wa-phone');
      if (p) p.value = '0779998887';
      resetWaChat();
    }

    for (const line of lines) {
      await new Promise((r) => setTimeout(r, 700));
      $('#wa-input').value = line;
      await sendWa();
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  /* ---------------------------------------------------------------- go */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
