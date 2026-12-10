/**
 * Famba — hand-drawn SVG map.
 *
 * No tile server, no API key, no network. The gazetteer gives us real lat/lng
 * for ~125 Harare places and 27 named roads; this file projects them into an
 * SVG and draws a stylised city on top: arterials radiating from the CBD,
 * green belts, suburb labels, live driver pins and ride markers.
 *
 * The point is not cartographic accuracy — it is that a dispatcher can see,
 * at a glance, who is near a pickup. Everything is projected from the same
 * bbox the backend uses, so pins land where the matcher thinks they are.
 */
(function (global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /* Places worth labelling — the rest are dots only, or the map turns to soup. */
  const LABELLED = new Set([
    'CBD', 'Avondale', 'Borrowdale', 'Belvedere', 'Mount Pleasant', 'Marlborough',
    'Greendale', 'Highlands', 'Mbare', 'Glen View', 'Kuwadzana', 'Warren Park',
    'Waterfalls', 'Hatfield', 'Msasa', 'Eastlea', 'Mabelreign', 'Chitungwiza',
    'Epworth', 'Kambuzuma', 'Budiriro', 'Dzivarasekwa', 'Southerton',
    'Ardbennie', 'Graniteside', 'Workington', 'Alexandra Park', 'Emerald Hill',
  ]);

  /* Decorative green belts. Approximate, and deliberately soft-edged. */
  const PARKS = [
    { name: 'Harare Gardens', lat: -17.8225, lng: 31.0475, rx: 0.011, ry: 0.008 },
    { name: 'National Botanic Garden', lat: -17.7995, lng: 31.0530, rx: 0.013, ry: 0.009 },
    { name: 'Parirenyatwa Grounds', lat: -17.8085, lng: 31.0480, rx: 0.006, ry: 0.005 },
    { name: 'University Grounds', lat: -17.7838, lng: 31.0530, rx: 0.010, ry: 0.007 },
    { name: 'Mukuvisi Woodlands', lat: -17.8420, lng: 31.0930, rx: 0.016, ry: 0.011 },
    { name: 'Cleveland Dam', lat: -17.8340, lng: 31.1520, rx: 0.012, ry: 0.008 },
  ];

  function el(name, attrs) {
    const n = document.createElementNS(SVG_NS, name);
    if (attrs) for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }

  /**
   * Build a projector for a bbox of [south, north, west, east].
   * Latitude grows north but SVG y grows down, so lat is flipped.
   */
  function projector(bbox, w, h, pad) {
    const p = pad == null ? 26 : pad;
    const [south, north, west, east] = bbox;
    const spanLat = north - south || 1;
    const spanLng = east - west || 1;
    return function (lat, lng) {
      const x = p + ((lng - west) / spanLng) * (w - p * 2);
      const y = p + ((north - lat) / spanLat) * (h - p * 2);
      return [x, y];
    };
  }

  /**
   * Work out what slice of the world the map should actually show.
   *
   * The city bbox is the *search* area -- it deliberately includes far-flung
   * outliers like Ruwa and Norton so drivers there can still be matched. But
   * drawn literally, 90% of Harare's suburbs collapse into a blob in the
   * middle and the map looks empty. So take the 2nd-98th percentile of the
   * gazetteer itself, pad it, then stretch whichever axis is short so the
   * degrees match the pixel aspect ratio (longitude shrinks by cos(lat)).
   */
  function displayBbox(places, W, H, margin) {
    if (!places || places.length < 3) return null;
    const m = margin == null ? 0.09 : margin;
    const lats = places.map((p) => p.lat).sort((a, b) => a - b);
    const lngs = places.map((p) => p.lng).sort((a, b) => a - b);
    const q = (arr, t) => arr[Math.max(0, Math.min(arr.length - 1, Math.round((arr.length - 1) * t)))];

    let south = q(lats, 0.02);
    let north = q(lats, 0.98);
    let west = q(lngs, 0.02);
    let east = q(lngs, 0.98);

    let spanLat = north - south || 0.01;
    let spanLng = east - west || 0.01;
    south -= spanLat * m; north += spanLat * m;
    west -= spanLng * m; east += spanLng * m;

    spanLat = north - south;
    spanLng = east - west;

    const midLat = (south + north) / 2;
    const kx = Math.cos((midLat * Math.PI) / 180);
    const target = W / H;
    const current = (spanLng * kx) / spanLat;

    if (current < target) {
      const need = (target * spanLat) / kx;
      const add = (need - spanLng) / 2;
      west -= add; east += add;
    } else {
      const need = (spanLng * kx) / target;
      const add = (need - spanLat) / 2;
      south -= add; north += add;
    }
    return [south, north, west, east];
  }

  /* A gentle arc between two points — roads are never straight. */
  function arc(a, b, bend) {
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const k = bend == null ? 0.16 : bend;
    const cx = mx + nx * len * k;
    const cy = my + ny * len * k;
    return `M${a[0].toFixed(1)},${a[1].toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${b[0].toFixed(1)},${b[1].toFixed(1)}`;
  }

  /**
   * Render the base city. Returns a handle with methods to move the live layer.
   */
  function create(container, data, opts) {
    const o = opts || {};
    const W = 1000;
    /* Match the viewBox to the panel's real aspect ratio. The wrapper is sized
     * by CSS (aspect-ratio), so guessing a height leaves the drawing either
     * letterboxed or cropped -- and worse, displayBbox then stretches the
     * longitude span to a shape nobody is looking at, which reads as "zoomed
     * way out". Measure it instead, and fall back only if the view is hidden. */
    const rect = container.getBoundingClientRect();
    let ratio = rect.width > 60 && rect.height > 60 ? rect.width / rect.height : 0;
    if (!ratio) {
      /* Not laid out yet (view still hidden). The wrapper's aspect-ratio is
       * declared in CSS, so read that instead of guessing a pixel height. */
      const ar = getComputedStyle(container).aspectRatio || '';
      const m = /^([\d.]+)\s*\/\s*([\d.]+)$/.exec(ar.trim());
      if (m) ratio = parseFloat(m[1]) / parseFloat(m[2]);
    }
    const H = Math.round(Math.min(1500, Math.max(480, ratio ? W / ratio : (o.height || 750))));
    /* Fit the frame to the suburbs we actually label. Fitting to every place
     * drags the view out to Ruwa and Norton, 25 km from the CBD, and the city
     * collapses into a smudge in the middle. */
    const fitPlaces = data.places.filter((p) => LABELLED.has(p.name));
    const bbox = displayBbox(fitPlaces.length >= 6 ? fitPlaces : data.places, W, H, 0.07)
      || data.bbox || [-18.1, -17.6, 30.85, 31.35];
    const project = projector(bbox, W, H, 34);

    container.innerHTML = '';

    const svg = el('svg', {
      class: 'map-svg',
      viewBox: `0 0 ${W} ${H}`,
      preserveAspectRatio: 'xMidYMid slice',
      role: 'img',
      'aria-label': `Map of ${data.city}`,
    });

    /* ---- defs: gradients + filters ---- */
    const defs = el('defs');
    defs.innerHTML = `
      <radialGradient id="landGrad" cx="45%" cy="42%" r="72%">
        <stop offset="0%" stop-color="#12201B"/>
        <stop offset="100%" stop-color="#080D0B"/>
      </radialGradient>
      <radialGradient id="cbdGlow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#00C46A" stop-opacity="0.20"/>
        <stop offset="100%" stop-color="#00C46A" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="roadGrad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#2B3D36"/>
        <stop offset="100%" stop-color="#1B2823"/>
      </linearGradient>
      <filter id="pinShadow" x="-60%" y="-60%" width="220%" height="220%">
        <feDropShadow dx="0" dy="3" stdDeviation="3.5" flood-color="#000" flood-opacity="0.55"/>
      </filter>
      <filter id="softGlow" x="-80%" y="-80%" width="260%" height="260%">
        <feGaussianBlur stdDeviation="7" result="b"/>
        <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    `;
    svg.appendChild(defs);

    /* ---- land ---- */
    svg.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, fill: 'url(#landGrad)' }));

    /* ---- faint survey grid ---- */
    const grid = el('g', { opacity: '0.5' });
    for (let i = 1; i < 12; i++) {
      const x = (W / 12) * i;
      grid.appendChild(el('line', { x1: x, y1: 0, x2: x, y2: H, stroke: '#FFFFFF', 'stroke-opacity': '0.022', 'stroke-width': 1 }));
    }
    for (let i = 1; i < 9; i++) {
      const y = (H / 9) * i;
      grid.appendChild(el('line', { x1: 0, y1: y, x2: W, y2: y, stroke: '#FFFFFF', 'stroke-opacity': '0.022', 'stroke-width': 1 }));
    }
    svg.appendChild(grid);

    /* ---- parks ---- */
    const parkG = el('g');
    for (const p of PARKS) {
      const [x, y] = project(p.lat, p.lng);
      const rx = (p.rx / (bbox[3] - bbox[2])) * (W - 60);
      const ry = (p.ry / (bbox[1] - bbox[0])) * (H - 60);
      parkG.appendChild(el('ellipse', {
        cx: x, cy: y, rx: Math.max(9, rx), ry: Math.max(7, ry),
        fill: '#0F3D28', opacity: '0.38',
      }));
    }
    svg.appendChild(parkG);

    /* ---- arterials: CBD out to every suburb ---- */
    const cbd = data.places.find((p) => p.name === 'CBD') || { lat: -17.8292, lng: 31.0522 };
    const cbdXY = project(cbd.lat, cbd.lng);

    svg.appendChild(el('circle', { cx: cbdXY[0], cy: cbdXY[1], r: 210, fill: 'url(#cbdGlow)' }));

    const roadG = el('g', { fill: 'none', 'stroke-linecap': 'round' });
    const hubs = data.places
      .filter((p) => p.name !== 'CBD')
      .map((p) => ({ p, xy: project(p.lat, p.lng) }))
      .sort((a, b) => Math.hypot(a.xy[0] - cbdXY[0], a.xy[1] - cbdXY[1]) - Math.hypot(b.xy[0] - cbdXY[0], b.xy[1] - cbdXY[1]));

    /* only the nearest ~34 become roads, so the web stays readable */
    hubs.slice(0, 34).forEach(({ xy }, i) => {
      const bend = (i % 2 === 0 ? 1 : -1) * (0.1 + (i % 5) * 0.03);
      roadG.appendChild(el('path', {
        d: arc(cbdXY, xy, bend),
        stroke: 'url(#roadGrad)',
        'stroke-width': 2.6 - (i % 3) * 0.4,
        opacity: '0.9',
      }));
    });

    /* ring road -- sized off how far the suburbs actually reach, not a magic number */
    const reach = hubs.length
      ? hubs.map((h) => Math.hypot(h.xy[0] - cbdXY[0], h.xy[1] - cbdXY[1])).sort((a, b) => a - b)[Math.floor(hubs.length * 0.45)]
      : 150;
    roadG.appendChild(el('ellipse', {
      cx: cbdXY[0], cy: cbdXY[1], rx: reach, ry: reach * 0.78,
      stroke: '#243430', 'stroke-width': 2.2, opacity: '0.8', fill: 'none',
    }));

    svg.appendChild(roadG);

    /* ---- named roads from the gazetteer, drawn as short ticks ---- */
    const roadLabels = el('g');
    (data.roads || []).slice(0, 10).forEach((r, i) => {
      const [x, y] = project(r.lat, r.lng);
      const ang = -18 + (i % 6) * 26;
      const g = el('g', { transform: `translate(${x.toFixed(1)},${y.toFixed(1)}) rotate(${ang})` });
      g.appendChild(el('line', { x1: -22, y1: 0, x2: 22, y2: 0, stroke: '#3A5148', 'stroke-width': 3.2, 'stroke-linecap': 'round' }));
      roadLabels.appendChild(g);
    });
    svg.appendChild(roadLabels);

    /* ---- place dots + labels ----
     * Every place gets a dot; only LABELLED names get text, and a greedy
     * rectangle test drops any label that would sit on top of one already
     * drawn. Without this the dense northern suburbs turn into mush. */
    const placeG = el('g');
    const taken = [];
    const minor = [];
    const fits = (box) => !taken.some((t) => !(
      box[0] > t[0] + t[2] || box[0] + box[2] < t[0] ||
      box[1] > t[1] + t[3] || box[1] + box[3] < t[1]
    ));

    /* CBD first so it always wins a slot, then by distance from centre */
    const ordered = data.places.slice().sort((a, b) => {
      if (a.name === 'CBD') return -1;
      if (b.name === 'CBD') return 1;
      const da = Math.hypot(a.lat - cbd.lat, a.lng - cbd.lng);
      const db = Math.hypot(b.lat - cbd.lat, b.lng - cbd.lng);
      return da - db;
    });

    for (const p of ordered) {
      const [x, y] = project(p.lat, p.lng);
      const isCbd = p.name === 'CBD';
      placeG.appendChild(el('circle', {
        cx: x, cy: y,
        r: isCbd ? 5 : 2.2,
        fill: isCbd ? '#FFC53D' : '#4E6B60',
        opacity: isCbd ? 1 : 0.85,
      }));

      /* Priority names first (they were sorted by distance from the centre), every other place
       * gets a smaller label if there is room. This is what names Bulawayo, Gweru and the
       * rest, where none of the Harare priority names exist. */
      const priority = isCbd || LABELLED.has(p.name);
      if (!priority) { minor.push([p, x, y]); continue; }

      const size = isCbd ? 13 : 10.5;
      const tw = p.name.length * size * 0.56 + 6;
      const box = [x + 8, y - size * 0.75, tw, size * 1.15];
      const hits = taken.some((t) => !(
        box[0] > t[0] + t[2] || box[0] + box[2] < t[0] ||
        box[1] > t[1] + t[3] || box[1] + box[3] < t[1]
      ));
      if (hits && !isCbd) continue;
      taken.push(box);

      const t = el('text', {
        x: x + 8, y: y + size * 0.36,
        fill: isCbd ? '#FFC53D' : '#93ABA1',
        'font-size': String(size),
        'font-family': 'Inter, system-ui, sans-serif',
        'font-weight': isCbd ? '700' : '500',
        'letter-spacing': '0.01em',
        opacity: '0.95',
      });
      t.textContent = p.name;
      placeG.appendChild(t);
    }
    for (const [p, x, y] of minor) {
      const size = 9;
      const tw = p.name.length * size * 0.56 + 6;
      const box = [x + 7, y - size * 0.75, tw, size * 1.15];
      if (box[0] + box[2] > W - 4 || !fits(box)) continue;
      taken.push(box);
      const t = el('text', {
        x: x + 7, y: y + size * 0.36, fill: '#7E948A', 'font-size': String(size),
        'font-family': 'Inter, system-ui, sans-serif', 'font-weight': '500', opacity: '0.9',
      });
      t.textContent = p.name;
      placeG.appendChild(t);
    }
    svg.appendChild(placeG);

    /* ---- live layers ---- */
    const rideLayer = el('g', { class: 'layer-rides' });
    const driverLayer = el('g', { class: 'layer-drivers' });
    const meLayer = el('g', { class: 'layer-me' });
    const routeLayer = el('g', { class: 'layer-route' });
    svg.appendChild(routeLayer);
    svg.appendChild(rideLayer);
    svg.appendChild(driverLayer);
    svg.appendChild(meLayer);

    container.appendChild(svg);

    /* ------------------------------------------------------------ live API */

    const driverNodes = new Map();

    function shortName(n, max) {
      const t = String(n || '');
      return t.length > max ? t.slice(0, max - 1) + '\u2026' : t;
    }

    function haloText(x, y, text, fill) {
      return el('text', { x, y, 'text-anchor': 'middle', 'font-size': '9.5', 'font-family': 'Inter, system-ui, sans-serif', 'font-weight': '600', fill, stroke: '#070B09', 'stroke-width': '3', 'paint-order': 'stroke', 'pointer-events': 'none' });
    }

    function carPin(x, y, state) {
      const g = el('g', { transform: `translate(${x},${y})`, filter: 'url(#pinShadow)' });
      const colour = state === 'busy' ? '#FFC53D' : state === 'offline' ? '#5A6B64' : '#00C46A';

      g.appendChild(el('circle', { cx: 0, cy: 0, r: 11, fill: colour, opacity: '0.16' }));
      g.appendChild(el('circle', { cx: 0, cy: 0, r: 7.5, fill: '#0B1411', stroke: colour, 'stroke-width': 2 }));

      /* little car glyph */
      const car = el('path', {
        d: 'M-3.6,1.4 L-3.6,-0.6 L-2.2,-2.2 L2.2,-2.2 L3.6,-0.6 L3.6,1.4 Z',
        fill: colour,
      });
      g.appendChild(car);
      g.appendChild(el('circle', { cx: -2.1, cy: 1.7, r: 0.85, fill: '#0B1411' }));
      g.appendChild(el('circle', { cx: 2.1, cy: 1.7, r: 0.85, fill: '#0B1411' }));

      return g;
    }

    /**
     * Reconcile the driver layer against the server's list. Existing pins are
     * moved rather than recreated so the CSS transitions read as movement.
     */
    function setDrivers(list) {
      const seen = new Set();

      for (const d of list) {
        if (!d.location || d.location.lat == null) continue;
        seen.add(d.id);
        const [x, y] = project(d.location.lat, d.location.lng);
        const state = !d.available ? 'offline' : d.busy ? 'busy' : 'online';

        let node = driverNodes.get(d.id);
        if (!node) {
          node = carPin(x, y, state);
          node.style.transition = 'transform 0.9s cubic-bezier(0.22,1,0.36,1)';
          node.dataset.state = state;
          driverLayer.appendChild(node);
          driverNodes.set(d.id, node);
        } else if (node.dataset.state !== state) {
          const fresh = carPin(x, y, state);
          fresh.style.transition = 'transform 0.9s cubic-bezier(0.22,1,0.36,1)';
          fresh.dataset.state = state;
          driverLayer.replaceChild(fresh, node);
          driverNodes.set(d.id, fresh);
          node = fresh;
        }
        node.setAttribute('transform', `translate(${x.toFixed(1)},${y.toFixed(1)})`);
        node.style.cursor = 'pointer';

        let t = node.querySelector('title');
        if (!t) { t = el('title'); node.appendChild(t); }
        t.textContent = `${d.name} · ${d.vehicle || 'car'} · ${d.location.name}`;

        /* Say where the car is, in words. Hidden on a crowded map where labels would overlap. */
        let lab = node.querySelector('.drv-label');
        if (!lab) {
          lab = el('text', { class: 'drv-label', x: 0, y: 19, 'text-anchor': 'middle', 'font-size': '9.5', 'font-family': 'Inter, system-ui, sans-serif', 'font-weight': '600', fill: '#E8F0EC', stroke: '#070B09', 'stroke-width': '3', 'paint-order': 'stroke', 'pointer-events': 'none' });
          node.appendChild(lab);
        }
        lab.textContent = shortName(d.location.name, 26);
        lab.style.display = list.length <= 8 ? '' : 'none';
      }

      for (const [id, node] of driverNodes) {
        if (!seen.has(id)) { node.remove(); driverNodes.delete(id); }
      }
    }

    /** Draw pickup → drop-off for the ride(s) currently in focus. */
    function setRides(list) {
      rideLayer.innerHTML = '';
      for (const r of list) {
        if (!r.pickup || !r.dropoff) continue;
        const a = project(r.pickup.lat, r.pickup.lng);
        const b = project(r.dropoff.lat, r.dropoff.lng);
        const done = r.status === 'completed';
        const colour = done ? '#4E6B60' : '#FF5A3C';

        rideLayer.appendChild(el('path', {
          d: arc(a, b, 0.14),
          fill: 'none',
          stroke: colour,
          'stroke-width': 2.4,
          'stroke-dasharray': done ? '0' : '7 6',
          opacity: done ? '0.45' : '0.95',
          'stroke-linecap': 'round',
        }));

        /* pickup */
        rideLayer.appendChild(el('circle', {
          cx: a[0], cy: a[1], r: 7.5, fill: '#0B1411', stroke: '#00C46A', 'stroke-width': 2.6,
        }));
        rideLayer.appendChild(el('circle', { cx: a[0], cy: a[1], r: 2.4, fill: '#00C46A' }));

        /* drop-off */
        const pin = el('g', { transform: `translate(${b[0]},${b[1]})`, filter: 'url(#pinShadow)' });
        pin.appendChild(el('path', {
          d: 'M0,0 C-6,-8 -6,-15 0,-15 C6,-15 6,-8 0,0 Z',
          fill: colour,
        }));
        pin.appendChild(el('circle', { cx: 0, cy: -10.5, r: 2.6, fill: '#0B1411' }));
        rideLayer.appendChild(pin);

        /* name both ends, so "where is this ride going" needs no tooltip */
        if (list.length <= 3 && !done) {
          const la = haloText(a[0], a[1] - 12, shortName(r.pickup.name, 24), '#7CF0B2');
          la.textContent = shortName(r.pickup.name, 24);
          const lb = haloText(b[0], b[1] + 12, shortName(r.dropoff.name, 24), '#FF9B86');
          lb.textContent = shortName(r.dropoff.name, 24);
          rideLayer.appendChild(la);
          rideLayer.appendChild(lb);
        }
      }
    }

    /** Flash a ring at a place — used when the AI resolves a typed location. */
    function ping(lat, lng, colour) {
      const [x, y] = project(lat, lng);
      const c = el('circle', {
        cx: x, cy: y, r: 4, fill: 'none',
        stroke: colour || '#00C46A', 'stroke-width': 2.5, opacity: '1',
      });
      rideLayer.appendChild(c);
      const start = performance.now();
      const dur = 1100;
      function step(t) {
        const k = Math.min(1, (t - start) / dur);
        c.setAttribute('r', (4 + k * 34).toFixed(1));
        c.setAttribute('opacity', (1 - k).toFixed(2));
        if (k < 1) requestAnimationFrame(step);
        else c.remove();
      }
      requestAnimationFrame(step);
    }

    /** Draw the road route the driver is following. Pass null to clear. */
    function setRoute(pts) {
      routeLayer.innerHTML = '';
      if (!pts || pts.length < 2) return;
      const d = pts.map((p, i) => { const [x, y] = project(p.lat, p.lng); return (i ? 'L' : 'M') + x.toFixed(1) + ',' + y.toFixed(1); }).join(' ');
      routeLayer.appendChild(el('path', { d, fill: 'none', stroke: '#0B1411', 'stroke-width': 8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', opacity: '0.7' }));
      routeLayer.appendChild(el('path', { d, fill: 'none', stroke: '#4DA3FF', 'stroke-width': 4.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    }

    /** The viewer's own real GPS position: a blue dot with an accuracy halo. Pass null to clear. */
    function setMe(fix) {
      meLayer.innerHTML = '';
      if (!fix || fix.lat == null) return;
      const [x, y] = project(fix.lat, fix.lng);
      const g = el('g', { transform: `translate(${x.toFixed(1)},${y.toFixed(1)})`, filter: 'url(#pinShadow)' });
      const halo = el('circle', { cx: 0, cy: 0, r: 16, fill: '#4DA3FF', opacity: '0.18' });
      const pulse = el('animate', { attributeName: 'r', values: '12;22;12', dur: '2.4s', repeatCount: 'indefinite' });
      halo.appendChild(pulse);
      g.appendChild(halo);
      g.appendChild(el('circle', { cx: 0, cy: 0, r: 7, fill: '#4DA3FF', stroke: '#FFFFFF', 'stroke-width': 2.5 }));
      const t = el('title');
      t.textContent = 'You are here' + (fix.accuracy ? ' (\u00b1' + Math.round(fix.accuracy) + ' m)' : '');
      g.appendChild(t);
      meLayer.appendChild(g);
    }

    return { svg, project, setDrivers, setRides, setMe, setRoute, ping, width: W, height: H };
  }

  global.FambaMap = { create, projector, arc };
})(window);
