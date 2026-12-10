/**
 * Famba - "join on WhatsApp" links and QR codes.
 *
 * WHATSAPP_NUMBER is the business number people message (digits, country code
 * first, e.g. 263771234567). With it set, the website shows wa.me buttons and a
 * QR code that opens WhatsApp with the word "driver" already typed, so signing
 * up is one tap and one send. Without it the site falls back to the simulator.
 */
'use strict';

const QRCode = require('qrcode');

function digits() { return String(process.env.WHATSAPP_NUMBER || '').replace(/\D/g, ''); }
function configured() { return digits().length >= 9; }

function display() {
  const d = digits();
  if (!d) return '';
  return '+' + d.replace(/^(\d{3})(\d{2})(\d{3})(\d+)$/, '$1 $2 $3 $4');
}

const TEXT = { driver: 'driver', passenger: 'Hi' };

function link(kind) {
  if (!configured()) return '';
  return 'https://wa.me/' + digits() + '?text=' + encodeURIComponent(TEXT[kind] || TEXT.passenger);
}

function info() {
  return {
    configured: configured(),
    number: digits(),
    display: display(),
    driverLink: link('driver'),
    passengerLink: link('passenger'),
  };
}

async function qrSvg(kind) {
  const url = link(kind);
  if (!url) return null;
  return QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#070B09', light: '#FFFFFF' } });
}

module.exports = { configured, link, info, qrSvg };
