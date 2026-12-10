/**
 * Famba — in-process event bus + Server-Sent Events fan-out.
 * Every view (dispatch board, passenger tracker, driver screen) subscribes to
 * the same stream, so the map moves the moment a driver's WhatsApp pings in.
 */
'use strict';

const clients = new Set();

function subscribe(res) {
  clients.add(res);
  res.on('close', () => clients.delete(res));
}

function emit(type, payload) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload || {})}\n\n`;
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

module.exports = { subscribe, emit, count: () => clients.size };
