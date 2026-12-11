/**
 * Famba — in-process event bus + Server-Sent Events fan-out.
 * Every view (dispatch board, passenger tracker, driver screen) subscribes to
 * the same stream, so the map moves the moment a driver's WhatsApp pings in.
 */
'use strict';

const clients = new Set();

/* The stream is public: anyone can open /api/stream. Every payload therefore
 * passes through a filter before it is written, and the default is to drop it.
 * server.js installs the filter (it knows what is safe to show). Without one,
 * nothing is sent - failing closed is the point. */
let filter = () => null;
function setFilter(fn) { filter = typeof fn === 'function' ? fn : () => null; }

function subscribe(res) {
  clients.add(res);
  res.on('close', () => clients.delete(res));
}

function emit(type, payload) {
  let safe;
  try { safe = filter(type, payload); } catch (e) { safe = null; }
  if (safe == null) return;
  const frame = `event: ${type}\ndata: ${JSON.stringify(safe)}\n\n`;
  for (const res of clients) {
    try { res.write(frame); } catch (e) { clients.delete(res); }
  }
}

/** Keep-alive so proxies don't drop idle SSE connections. */
setInterval(() => {
  for (const res of clients) {
    try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); }
  }
}, 25_000).unref();

module.exports = { subscribe, emit, setFilter, count: () => clients.size };
