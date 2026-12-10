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

  async function apiGet(path) {
    const r = await fetch(path);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Request failed');
    return d;
  }

  async function apiPost(path, body) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
    pax: { rideId: null, quote: null, fare: 5, offerMap: [], busy: false },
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

  async function quotePassenger() {
    const from = $('#pax-from');
    const to = $('#pax-to');
    if (!from || !to) return;
    const f = from.value.trim();
    const t = to.value.trim();
    if (!f || !t) return;

    try {
      const d = await apiGet('/api/quote?from=' + encodeURIComponent(f) + '&to=' + encodeURIComponent(t));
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

  async function requestRide() {
    if (S.pax.busy) return;
    const from = $('#pax-from').value.trim();
    const to = $('#pax-to').value.trim();
    if (!from || !to) return toast('Add a pickup and a drop-off', 'err');

    S.pax.busy = true;
    const btn = $('#pax-request');
    btn.disabled = true;
    btn.textContent = 'Finding drivers…';

    try {
      const d = await apiPost('/api/rides', {
        from: from,
        to: to,
        fareUsd: S.pax.fare,
        payment: $('#pax-payment').value,
        passengerPhone: '+263771234567',
        passengerName: 'You',
      });
      S.pax.rideId = d.ride.id;
      toast('Offer sent to ' + d.offersSent + ' drivers nearby');
      paintPassenger();
      scheduleRefresh();

      // Demo autopilot: have two nearby drivers actually reply through the
      // conversation engine, so the offer list is real, not fabricated.
      autopilotBids(d.ride);
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      S.pax.busy = false;
      btn.disabled = false;
      btn.textContent = 'Find a driver';
    }
  }

  async function autopilotBids(ride) {
    const near = S.drivers
      .filter((d) => d.available && d.location && d.phone)
      .slice(0, 3);
    if (!near.length) return;

    for (let i = 0; i < near.length; i++) {
      const d = near[i];
      await new Promise((r) => setTimeout(r, 900 + i * 1100));
      try {
        // The closest driver takes the price; the second counters up a little.
        const text = i === 1 ? String(Math.round((ride.fareUsd + 1) * 2) / 2) : '1';
        await apiPost('/api/sim/message', { from: d.phone, text: text });
        scheduleRefresh();
      } catch (e) { /* driver may have gone stale */ }
    }
  }

  function currentPaxRide() {
    if (!S.pax.rideId) return null;
    return S.rides.find((r) => r.id === S.pax.rideId) || null;
  }

  function paintPassenger() {
    const ride = currentPaxRide();

    const offersPanel = $('#pax-offers-panel');
    const statusPanel = $('#pax-status-panel');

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
      await apiPost('/api/rides/' + S.pax.rideId + '/choose', { offerId: offerId });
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

    if (['accepted', 'arrived'].includes(ride.status)) {
      rows.push('<button class="btn btn-ghost btn-block btn-sm mt-2" data-cancel="' + ride.id + '">Cancel ride</button>');
      setTimeout(() => {
        const b = $('[data-cancel="' + ride.id + '"]');
        if (b) b.addEventListener('click', async () => {
          try { await apiPost('/api/rides/' + ride.id + '/cancel', { by: 'passenger' }); toast('Ride cancelled'); refresh(); }
          catch (e) { toast(e.message, 'err'); }
        });
      }, 0);
    }

    return rows.join('');
  }

  /* ---------------------------------------------------------- driver view */

  function wireDriver() {
    const sel = $('#drv-select');
    if (sel) sel.addEventListener('change', () => {
      S.drv.id = sel.value;
      S.drv.rideId = null;
      paintDriver();
      paintMaps();
    });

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

    const sel = $('#drv-select');
    if (sel && !sel.options.length) {
      sel.innerHTML = S.drivers.map((d) =>
        '<option value="' + d.id + '">' + esc(d.name) + ' — ' + esc(d.vehicle || 'car') + '</option>').join('');
      S.drv.id = S.drivers[0] ? S.drivers[0].id : null;
    }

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

  function myDriver() {
    return S.drivers.find((d) => d.id === S.drv.id) || null;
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

  function paintDriver() {
    const d = myDriver();
    if (!d) return;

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
            '<div class="price">' + usd(ride.fareUsd) + '<em>you keep ' + usd(ride.fareUsd * 0.88) + '</em></div>' +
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
