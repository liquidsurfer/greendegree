/**
 * Contact form helpers: field validation, Turnstile verification, a light
 * per-isolate rate limit, and delivery through FormSubmit. Nothing here logs
 * or returns a secret or the visitor's message.
 */

import { CONTACT_CC, CONTACT_TO } from './contact-recipients.js';

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const FORMSUBMIT_AJAX = 'https://formsubmit.co/ajax/';

/** subject must match maxlength on the input in src/pages/contact.astro. */
export const LIMITS = { name: 100, email: 254, subject: 120, message: 5000 };
export const MAX_BODY_BYTES = 32_000;

/** Below this, a filled-in form is a script, not a person. */
export const MIN_ELAPSED_MS = 3000;

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 5;
const FETCH_TIMEOUT_MS = 8000;

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;
const LINK_RE = /https?:\/\/|www\./i;
// Control characters, keeping tab and newline for the message body.
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
const LINE_RE = /[\r\n\t]+/g;
// The subject ends up in an email header (FormSubmit's _subject), so it gets a
// stricter pass: Unicode line breaks become spaces, C1 controls, zero-width
// and bidi-override characters go, and runs of spaces collapse to one.
const SUBJECT_BREAK_RE = /[\u0085\u2028\u2029]/g;
const SUBJECT_STRIP_RE = /[\u0080-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

function clean(value, { multiline = false } = {}) {
  if (typeof value !== 'string') return '';
  let out = value.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '');
  if (!multiline) out = out.replace(LINE_RE, ' ');
  return out.trim();
}

/** A one-line, header-safe subject. Exported for tests. */
export function cleanSubject(value) {
  return clean(value).replace(SUBJECT_BREAK_RE, ' ').replace(SUBJECT_STRIP_RE, '').replace(/\s+/g, ' ').trim();
}

/**
 * Validate and normalise the visible fields.
 * Returns { ok: true, value } or { ok: false, reason }.
 */
export function validateContact(fields) {
  const name = clean(fields.name);
  const email = clean(fields.email);
  const subject = cleanSubject(fields.subject);
  const message = clean(fields.message, { multiline: true });

  if (!name || !email || !subject || !message) return { ok: false, reason: 'missing' };
  if (name.length > LIMITS.name) return { ok: false, reason: 'too_long' };
  if (email.length > LIMITS.email) return { ok: false, reason: 'too_long' };
  if (subject.length > LIMITS.subject) return { ok: false, reason: 'too_long' };
  if (message.length > LIMITS.message) return { ok: false, reason: 'too_long' };
  if (!EMAIL_RE.test(email)) return { ok: false, reason: 'email' };
  // People don't put links in their name. Spam scripts do.
  if (LINK_RE.test(name)) return { ok: false, reason: 'name_link' };

  return { ok: true, value: { name, email, subject, message } };
}

/**
 * Bot signals that are not worth a reply. A hit means: pretend it worked,
 * deliver nothing, so the script learns nothing.
 */
export function looksAutomated(fields) {
  if (typeof fields.website === 'string' && fields.website.trim() !== '') return 'honeypot';
  // Set by the page script at submit. Blank when JS did not run: no judgement.
  const raw = typeof fields._elapsed === 'string' ? fields._elapsed.trim() : '';
  const elapsed = raw ? Number(raw) : NaN;
  if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < MIN_ELAPSED_MS) return 'too_fast';
  return null;
}

/** Trim a dashboard paste. Blank or spaced values count as missing. */
export function readTurnstileSecret(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!key || /\s/.test(key)) return null;
  return key;
}

/**
 * Ask Cloudflare whether the widget token is real.
 * Returns { ok: true } | { ok: false, reason: 'failed' | 'unavailable', codes }.
 * 'unavailable' means we could not get an answer, not that the visitor failed.
 */
export async function verifyTurnstile({ secret, token, ip, hostname }) {
  if (typeof token !== 'string' || !token || token.length > 2048) {
    return { ok: false, reason: 'failed', codes: ['missing-input-response'] };
  }

  const body = { secret, response: token };
  if (ip) body.remoteip = ip;

  let res;
  try {
    res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, reason: 'unavailable', codes: [fetchFailure(err)] };
  }

  if (!res.ok) return { ok: false, reason: 'unavailable', codes: [`http_${res.status}`] };

  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: 'unavailable', codes: ['bad_json'] };
  }

  const codes = Array.isArray(data?.['error-codes']) ? data['error-codes'].map(String) : [];
  if (data?.success === true) {
    if (data.action && data.action !== 'contact') return { ok: false, reason: 'failed', codes: ['wrong-action'] };
    // The token must have been solved on this site. Cloudflare's public test
    // secrets answer with example.com, so they skip this check (we choose the
    // secret; a visitor cannot).
    if (data.hostname && hostname && data.hostname !== hostname && !isTestSecret(secret)) {
      return { ok: false, reason: 'failed', codes: ['wrong-hostname'] };
    }
    return { ok: true, codes };
  }
  // Our secret is wrong or Cloudflare had a fault. Not the visitor's doing.
  if (codes.includes('internal-error') || codes.includes('invalid-input-secret') || codes.includes('missing-input-secret')) {
    return { ok: false, reason: 'unavailable', codes };
  }
  return { ok: false, reason: 'failed', codes };
}

/** 'timeout' when our own fetch deadline ran out, otherwise 'network'. */
function fetchFailure(err) {
  return err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'network';
}

/** Cloudflare's documented dummy secrets: 1x…, 2x…, 3x… followed by zeros and AA. */
export function isTestSecret(secret) {
  return /^[123]x0{31}AA$/.test(secret);
}

/**
 * Read the request body, stopping once it passes maxBytes, whatever
 * Content-Length claims (or if it is missing). Returns bytes or null.
 */
export async function readBodyCapped(request, maxBytes) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const hits = new Map();

/**
 * Light limit, per Worker isolate: RATE_MAX sends per IP in RATE_WINDOW_MS.
 * Isolates are short-lived and not shared, so this only slows a burst from
 * one address. Turnstile is the real gate.
 */
export function rateLimited(ip, now = Date.now()) {
  if (!ip) return false;
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

export function resetRateLimit() {
  hits.clear();
}

/**
 * FORMSUBMIT_TARGET may hold the random alias FormSubmit emails after
 * activation. Otherwise messages go to CONTACT_TO.
 */
export function formSubmitUrl(target) {
  const value = typeof target === 'string' ? target.trim() : '';
  const safe = value && /^[A-Za-z0-9@._+-]+$/.test(value) ? value : CONTACT_TO;
  return FORMSUBMIT_AJAX + safe;
}

/**
 * Forward one message to FormSubmit's AJAX endpoint.
 * Returns { ok: true } or { ok: false, cause, detail }. Both are safe to log:
 * cause is one of formsubmit_network, formsubmit_timeout, formsubmit_non_json,
 * formsubmit_not_activated, formsubmit_refused; detail is FormSubmit's own
 * status and message, never the alias, the visitor's details, or a secret.
 */
export async function deliverViaFormSubmit({ target, origin, message }) {
  const payload = {
    name: message.name,
    email: message.email,
    subject: message.subject,
    message: message.message,
    _subject: `green° — new message from website (${message.subject})`,
    _replyto: message.email,
    _captcha: 'false',
    _template: 'table',
  };
  if (CONTACT_CC.length) payload._cc = CONTACT_CC.join(',');

  let res;
  try {
    res = await fetch(formSubmitUrl(target), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        // FormSubmit expects a browser-like referrer from the site it serves.
        Origin: origin,
        Referer: `${origin}/contact`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const kind = fetchFailure(err);
    return { ok: false, cause: `formsubmit_${kind}`, detail: kind };
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    // FormSubmit sometimes answers with an HTML page; treat as a failure.
  }

  const success = data && (data.success === true || data.success === 'true');
  if (res.ok && success) return { ok: true };

  if (!data) return { ok: false, cause: 'formsubmit_non_json', detail: `http_${res.status}` };
  const note = typeof data.message === 'string' ? data.message.replace(CONTROL_RE, ' ').slice(0, 200) : '';
  // First send to a new address: FormSubmit holds it until someone clicks
  // the "Activate Form" link it emails to that inbox.
  const cause = /activat/i.test(note) ? 'formsubmit_not_activated' : 'formsubmit_refused';
  return { ok: false, cause, detail: `http_${res.status}: ${note || 'no message'}` };
}
