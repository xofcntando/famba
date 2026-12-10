/**
 * Famba — WhatsApp transport.
 *
 * One interface, three back ends, chosen by env:
 *
 *   Famba (default)  No credentials needed. Messages are stored and shown in
 *                    the built-in simulator at /#/sim, so the entire product
 *                    can be demoed and tested without a Meta account.
 *   meta             WhatsApp Cloud API. Webhook verify + send. This is the
 *                    production path: free tier, no BSP markup.
 *   twilio           Twilio WhatsApp. Used when a business already has a
 *                    Twilio account; slightly easier onboarding.
 *
 * The conversation engine never knows which one is live. It calls
 * `send(phone, text)` and `sendLocation(phone, lat, lng, name)` and moves on.
 *
 * Inbound normalisation: every provider is reduced to
 *   { from, name, type: 'text'|'location'|'image'|'other', text, location, id }
 * so `conversation.handle()` has exactly one shape to deal with.
 */
'use strict';

const crypto = require('crypto');
const db = require('./store');
const events = require('./events');

const PROVIDER = (process.env.WHATSAPP_PROVIDER || 'famba').toLowerCase();
const GRAPH = 'https://graph.facebook.com/v20.0';
const PHONE_ID = process.env.WA_PHONE_NUMBER_ID || '';
const TOKEN = process.env.WA_TOKEN || '';
const VERIFY = process.env.WA_VERIFY_TOKEN || 'famba-verify';
const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN || '';
const TWILIO_FROM = process.env.TWILIO_WHATSAPP_FROM || '';
/* Optional approved Meta "authentication" template. Free text only reaches people
 * who messaged the number in the last 24 hours; a template reaches anyone. */
const OTP_TEMPLATE = process.env.WA_OTP_TEMPLATE || '';
const OTP_LANG = process.env.WA_OTP_TEMPLATE_LANG || 'en';

function now() { return Date.now(); }

function configured() {
  if (PROVIDER === 'meta') return !!(PHONE_ID && TOKEN);
  if (PROVIDER === 'twilio') return !!(TWILIO_SID && TWILIO_TOKEN && TWILIO_FROM);
  return true; // simulator always works
}

function providerName() {
  if (PROVIDER === 'meta' && configured()) return 'meta';
  if (PROVIDER === 'twilio' && configured()) return 'twilio';
  return 'famba';
}

/* --------------------------------------------------------------- outbound */

/**
 * Send a text message. Always resolves: a failed send is logged and recorded,
 * never thrown, because a transport hiccup must not break a ride.
 */
async function send(phone, text, opts) {
  const o = opts || {};
  const to = String(phone || '');
  const body = String(text || '');
  if (!to || !body) return { ok: false, error: 'missing phone or text' };

  const record = {
    id: 'msg_' + crypto.randomBytes(6).toString('hex'),
    direction: 'out',
    to,
    from: 'famba',
    type: 'text',
    text: body,
    at: now(),
    provider: providerName(),
    rideId: o.rideId || null,
    ok: true,
  };

  try {
    if (to.startsWith('web:')) {
      /* A passenger who booked in the browser has no WhatsApp chat: keep the
       * message in the log for dispatch, but never hand it to a provider. */
      record.provider = 'web';
    } else if (PROVIDER === 'meta' && configured()) {
      const r = await fetch(`${GRAPH}/${PHONE_ID}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(o.otpCode && OTP_TEMPLATE && !o.inChat
          ? {
            messaging_product: 'whatsapp',
            to: to.replace('+', ''),
            type: 'template',
            template: {
              name: OTP_TEMPLATE,
              language: { code: OTP_LANG },
              components: [
                { type: 'body', parameters: [{ type: 'text', text: String(o.otpCode) }] },
                { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: String(o.otpCode) }] },
              ],
            },
          }
          : {
            messaging_product: 'whatsapp',
            to: to.replace('+', ''),
            type: 'text',
            text: { preview_url: false, body },
          }),
      });
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        record.ok = false;
        record.error = `meta ${r.status}: ${t.slice(0, 200)}`;
      }
    } else if (PROVIDER === 'twilio' && configured()) {
      const form = new URLSearchParams({
        From: TWILIO_FROM,
        To: 'whatsapp:' + to,
        Body: body,
      });
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64'),
        },
        body: form.toString(),
      });
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        record.ok = false;
        record.error = `twilio ${r.status}: ${t.slice(0, 200)}`;
      }
    }
  } catch (e) {
    record.ok = false;
    record.error = e.message;
  }

  /* A login code must never sit in the message log, which the dispatch console
   * and /api/messages can read. The simulator is the one exception: with no real
   * WhatsApp behind it, the chat window is the only place a tester can see it. */
  if (o.otpCode && providerName() !== 'famba') record.text = body.split(String(o.otpCode)).join('\u2022\u2022\u2022\u2022\u2022\u2022');

  db.data.messages.push(record);
  if (db.data.messages.length > 3000) db.data.messages.splice(0, db.data.messages.length - 3000);
  db.save();
  events.emit('wa:out', record);
  if (!record.ok) console.error('[whatsapp] send failed:', record.error);
  return record;
}

/** Send a location pin (used for pickup points and driver positions). */
async function sendLocation(phone, lat, lng, name) {
  const to = String(phone || '');
  const record = {
    id: 'msg_' + crypto.randomBytes(6).toString('hex'),
    direction: 'out', to, from: 'famba', type: 'location',
    location: { lat, lng, name: name || 'Location' },
    text: name || 'Location', at: now(), provider: providerName(), ok: true,
  };
  try {
    if (to.startsWith('web:')) {
      record.provider = 'web';
    } else if (PROVIDER === 'meta' && configured()) {
      const r = await fetch(`${GRAPH}/${PHONE_ID}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: to.replace('+', ''),
          type: 'location',
          location: { latitude: lat, longitude: lng, name: name || '', address: name || '' },
        }),
      });
      if (!r.ok) { record.ok = false; record.error = `meta ${r.status}`; }
    } else if (PROVIDER === 'twilio' && configured()) {
      const form = new URLSearchParams({
        From: TWILIO_FROM, To: 'whatsapp:' + to,
        Body: `📍 ${name || 'Location'}: https://maps.google.com/?q=${lat},${lng}`,
      });
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64'),
        },
        body: form.toString(),
      });
      if (!r.ok) { record.ok = false; record.error = `twilio ${r.status}`; }
    }
  } catch (e) {
    record.ok = false;
    record.error = e.message;
  }
  db.data.messages.push(record);
  db.save();
  events.emit('wa:out', record);
  return record;
}

/* ---------------------------------------------------------------- inbound */

/** Meta Cloud API webhook verification handshake. */
function verifyMeta(query) {
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY) return { ok: true, challenge };
  return { ok: false };
}

/**
 * Normalise a Meta Cloud API payload into our inbound shape.
 * Meta batches: entry[].changes[].value.messages[].
 */
function parseMeta(body) {
  const out = [];
  try {
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value || {};
        const contacts = v.contacts || [];
        for (const m of v.messages || []) {
          const contact = contacts.find((c) => c.wa_id === m.from) || {};
          const msg = {
            id: m.id,
            from: '+' + String(m.from).replace(/^\+/, ''),
            name: (contact.profile && contact.profile.name) || '',
            type: 'other',
            text: '',
            location: null,
            at: Number(m.timestamp) * 1000 || now(),
          };
          if (m.type === 'text') { msg.type = 'text'; msg.text = (m.text && m.text.body) || ''; }
          else if (m.type === 'location') {
            msg.type = 'location';
            msg.location = {
              lat: m.location.latitude, lng: m.location.longitude,
              name: m.location.name || m.location.address || 'Shared location',
            };
            msg.text = msg.location.name;
          } else if (m.type === 'button') { msg.type = 'text'; msg.text = (m.button && m.button.text) || ''; }
          else if (m.type === 'interactive') {
            const i = m.interactive || {};
            msg.type = 'text';
            msg.text = (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title) || '';
          } else if (m.type === 'image') {
            msg.type = 'image';
            msg.text = (m.image && m.image.caption) || '';
            if (m.image && m.image.id) msg.media = { provider: 'meta', id: String(m.image.id), mime: m.image.mime_type || '' };
          }
          out.push(msg);
        }
      }
    }
  } catch (e) {
    console.error('[whatsapp] meta parse failed:', e.message);
  }
  return out;
}

/** Normalise a Twilio form-encoded webhook body. */
function parseTwilio(body) {
  const from = String(body.From || '').replace('whatsapp:', '');
  const lat = parseFloat(body.Latitude);
  const lng = parseFloat(body.Longitude);
  const msg = {
    id: body.MessageSid || ('tw_' + crypto.randomBytes(4).toString('hex')),
    from: from.startsWith('+') ? from : '+' + from,
    name: body.ProfileName || '',
    type: 'text',
    text: body.Body || '',
    location: null,
    at: now(),
  };
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    msg.type = 'location';
    msg.location = { lat, lng, name: body.Label || 'Shared location' };
    msg.text = msg.location.name;
  } else if (body.MediaContentType0 && /image/.test(body.MediaContentType0)) {
    msg.type = 'image';
    if (body.MediaUrl0) msg.media = { provider: 'twilio', url: String(body.MediaUrl0), mime: body.MediaContentType0 };
  }
  return [msg];
}

/**
 * Fetch the bytes of an inbound photo. Returns a Buffer, or throws a message
 * that is safe to show the sender. Used for driver KYC documents.
 */
const MEDIA_MAX = 8 * 1024 * 1024;

async function readBody(r) {
  const len = Number(r.headers.get('content-length') || 0);
  if (len > MEDIA_MAX) throw new Error('That photo is too large. Please send a smaller one.');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MEDIA_MAX) throw new Error('That photo is too large. Please send a smaller one.');
  return buf;
}

async function downloadMedia(media) {
  const fail = new Error('I could not download that photo. Please try sending it again.');
  if (!media) throw fail;
  try {
    if (media.provider === 'sim') {
      if (PROVIDER !== 'famba') throw fail;
      return Buffer.from(String(media.base64 || ''), 'base64');
    }
    if (media.provider === 'meta' && configured()) {
      const meta = await fetch(`${GRAPH}/${encodeURIComponent(media.id)}`, {
        headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(15000),
      });
      if (!meta.ok) throw fail;
      const info = await meta.json();
      if (!info.url || !/^https:\/\//.test(info.url)) throw fail;
      const r = await fetch(info.url, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw fail;
      return await readBody(r);
    }
    if (media.provider === 'twilio' && configured()) {
      const u = new URL(media.url);
      if (u.protocol !== 'https:' || !/(^|\.)twilio\.com$/.test(u.hostname)) throw fail;
      const r = await fetch(u.toString(), {
        headers: { Authorization: 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64') },
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw fail;
      return await readBody(r);
    }
  } catch (e) {
    if (e === fail || /too large/.test(e.message)) throw e;
    throw fail;
  }
  throw fail;
}

/** Record an inbound message (from any provider, or the simulator). */
function recordInbound(msg) {
  const rec = {
    id: msg.id || ('msg_' + crypto.randomBytes(6).toString('hex')),
    direction: 'in',
    from: msg.from,
    to: 'famba',
    type: msg.type || 'text',
    text: msg.text || '',
    location: msg.location || null,
    name: msg.name || '',
    at: msg.at || now(),
    provider: providerName(),
  };
  db.data.messages.push(rec);
  if (db.data.messages.length > 3000) db.data.messages.splice(0, db.data.messages.length - 3000);
  db.save();
  events.emit('wa:in', rec);
  return rec;
}

function history(phone, limit) {
  const p = String(phone || '');
  return db.data.messages
    .filter((m) => m.from === p || m.to === p)
    .slice(-(limit || 60));
}

function recent(limit) {
  return db.data.messages.slice(-(limit || 40));
}

module.exports = {
  PROVIDER, configured, providerName,
  send, sendLocation,
  verifyMeta, parseMeta, parseTwilio, recordInbound, downloadMedia,
  history, recent,
};
