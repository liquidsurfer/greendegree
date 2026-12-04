/**
 * A coarse note of the donor's device and browser for one payment attempt
 * (migration 0005), so a failing payment can be reported to Yoco support
 * with "iPhone, iOS 18, Safari" instead of "it didn't work".
 *
 * /donate posts { attemptId, applePay, touch } to /api/device right after
 * /api/charge returns, without waiting for it. The browser and OS come from
 * the request's User-Agent header here on the server, reduced to a fixed
 * vocabulary (summarizeUserAgent). The raw user agent and the IP address are
 * never stored. charge.js and the ledger never see any of this, so nothing
 * here can block or change a payment.
 *
 * Same guard as donor details (lib/donor-details.js): write once (only while
 * client_device is NULL) and only within WINDOW_MS of attempted_at.
 */

import { isAttemptId, redact } from './yoco.js';
import { paymentsConfig } from './payment-ledger.js';
import { WINDOW_MS } from './donor-details.js';

export { WINDOW_MS };
export const UA_MAX = 512;

/** Major version as a plain number, or 0 when missing or implausible. */
function major(text) {
  const n = Number.parseInt(text, 10);
  return Number.isInteger(n) && n > 0 && n < 100 ? n : 0;
}

function deviceOf(ua, touch) {
  if (/iPhone|iPod/.test(ua)) return { device: 'iPhone', os: 'iOS' };
  // iPadOS Safari asks for the desktop site and says "Macintosh"; the page reports touch.
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touch === true)) return { device: 'iPad', os: 'iPadOS' };
  if (/Android/.test(ua)) return { device: /Mobile/.test(ua) ? 'Android phone' : 'Android tablet', os: '' };
  if (/CrOS/.test(ua)) return { device: 'Chromebook', os: '' };
  if (/Windows/.test(ua)) return { device: 'Windows computer', os: '' };
  if (/Macintosh|Mac OS X/.test(ua)) return { device: 'Mac', os: '' };
  if (/Linux/.test(ua)) return { device: 'Linux computer', os: '' };
  return { device: 'unknown device', os: '' };
}

function browserOf(ua, apple) {
  if (/Instagram/.test(ua)) return 'Instagram in-app browser';
  if (/FBAN|FBAV|FB_IAB/.test(ua)) return 'Facebook in-app browser';
  if (/musical_ly|BytedanceWebview|TikTok/.test(ua)) return 'TikTok in-app browser';
  if (/LinkedInApp/.test(ua)) return 'LinkedIn in-app browser';
  if (/EdgiOS|EdgA\/|Edg\//.test(ua)) return 'Edge';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/OPiOS|OPR\/|OPT\//.test(ua)) return 'Opera';
  if (/FxiOS|Firefox\//.test(ua)) return 'Firefox';
  if (/GSA\//.test(ua)) return 'Google app';
  if (/Android/.test(ua) && /; wv\)/.test(ua)) return 'Android in-app browser';
  if (/CriOS|Chrome\/|Chromium\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua) && /Version\//.test(ua)) return 'Safari';
  // An Apple device without Safari's tokens is an app's own web view.
  if (apple && /AppleWebKit/.test(ua)) return 'in-app browser';
  return 'unknown browser';
}

/**
 * User-Agent -> "iPhone, iOS 18, Safari". Built only from fixed words and a
 * major version number, so nothing donor-typed or unique ends up stored.
 */
export function summarizeUserAgent(userAgent, { touch } = {}) {
  const ua = typeof userAgent === 'string' ? userAgent.slice(0, UA_MAX) : '';
  if (!ua.trim()) return 'unknown device';
  const { device, os } = deviceOf(ua, touch);
  const apple = os === 'iOS' || os === 'iPadOS';
  const browser = browserOf(ua, apple);
  let osPart = '';
  if (apple) {
    // Safari 26+ freezes "OS 18_6" in the UA but reports the real Version/26.
    const fromOs = major(/OS (\d+)_/.exec(ua)?.[1]);
    const fromSafari = browser === 'Safari' ? major(/Version\/(\d+)/.exec(ua)?.[1]) : 0;
    const version = Math.max(fromOs, fromSafari);
    osPart = version ? `${os} ${version}` : os;
  }
  return [device, osPart, browser].filter(Boolean).join(', ');
}

/** true | false | null (unknown). */
function applePayFlag(value) {
  if (value === true) return 1;
  if (value === false) return 0;
  return null;
}

/**
 * Returns { ok: true, saved } or { ok: false, reason }.
 * saved is false when the guard skipped the row (already written, too late,
 * not ours) or the database (or migration 0005) isn't there.
 */
export async function saveClientDevice(env, { attemptId, userAgent, applePay, touch }, now = Date.now()) {
  if (!isAttemptId(attemptId)) return { ok: false, reason: 'invalid_attempt' };
  const config = paymentsConfig(env);
  if (!config) return { ok: true, saved: false };

  const summary = summarizeUserAgent(userAgent, { touch: touch === true });
  const since = new Date(now - WINDOW_MS).toISOString();
  try {
    const result = await config.db.prepare(
      `UPDATE payment_attempts SET client_device = ?, client_apple_pay = ?
        WHERE tenant_id = ? AND attempt_id = ?
          AND client_device IS NULL
          AND attempted_at >= ?`,
    ).bind(summary, applePayFlag(applePay), config.tenantId, attemptId, since).run();
    return { ok: true, saved: (result?.meta?.changes ?? 0) > 0 };
  } catch (err) {
    const message = String(err?.message || 'update failed');
    // Before migration 0005 the columns don't exist: nothing to save, not an outage.
    if (/no such column/i.test(message)) return { ok: true, saved: false };
    console.error('client_device_write_failed', redact(message));
    return { ok: false, reason: 'write_failed' };
  }
}
