/**
 * Contact form helpers: field validation, Turnstile verification, a light
 * per-isolate rate limit, and delivery through Resend. Nothing here logs
 * or returns a secret or the visitor's message.
 */

import { CONTACT_CC, CONTACT_FROM, CONTACT_TO } from './contact-recipients.js';
import { buildContactHtml, formatSentAt } from './contact-email.js';

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const RESEND_URL = 'https://api.resend.com/emails';

/** Put in front of the visitor's subject so these stand out in the inbox. */
export const SUBJECT_PREFIX = '[greendegree.org] ';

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
// The subject ends up in an email header (the Subject line), so it gets a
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
export function readSecret(value) {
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

/** Strip anything that could start a new header line, then collapse spaces. */
function headerSafe(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(SUBJECT_BREAK_RE, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The Resend request body for one validated message. Exported for tests.
 * Multipart: a branded HTML part (lib/contact-email.js, which escapes every
 * visitor value) and the plain-text part as the fallback.
 * reply_to is the visitor and CONTACT_TO, so a plain Reply in the inbox
 * answers the visitor and copies the team's Google Group. If the visitor's
 * address is CONTACT_TO, it is listed once.
 */
export function buildResendEmail(message, { sentAt = new Date() } = {}) {
  const name = headerSafe(message.name);
  const email = headerSafe(message.email).replace(/\s/g, '');
  const subject = headerSafe(cleanSubject(message.subject));
  const payload = {
    from: CONTACT_FROM,
    to: [CONTACT_TO],
    reply_to: email.toLowerCase() === CONTACT_TO.toLowerCase() ? [CONTACT_TO] : [email, CONTACT_TO],
    subject: `${SUBJECT_PREFIX}${subject}`,
    text: [
      'New message from the contact form on greendegree.org.',
      '',
      `Name: ${name}`,
      `Email: ${email}`,
      `Subject: ${subject}`,
      '',
      message.message,
      '',
      '--',
      `Sent ${formatSentAt(sentAt)} via the contact form on greendegree.org.`,
      `Reply to this email to answer ${name}.`,
    ].join('\n'),
    html: buildContactHtml({ name, email, subject, message: message.message, sentAt }),
  };
  if (CONTACT_CC.length) payload.cc = [...CONTACT_CC];
  return payload;
}

/**
 * Send one validated message through Resend's REST API.
 * Returns { ok: true } or { ok: false, cause, detail }. Both are safe to log:
 * cause is one of resend_no_key, resend_http_<status>, resend_network,
 * resend_timeout; detail is Resend's error name (e.g. validation_error) or
 * the failure kind, never the key, the visitor's details or the message.
 *
 * A network failure or 5xx is tried once more with the same Idempotency-Key,
 * so Resend sends at most one email even if the first attempt got through.
 */
export async function deliverViaResend({ apiKey, message, idempotencyKey = crypto.randomUUID() }) {
  return sendViaResend({ apiKey, payload: buildResendEmail(message), idempotencyKey });
}

/**
 * Send any ready-made Resend payload, with the same key check, one retry and
 * safe-to-log result as deliverViaResend. Also used by lib/donation-notify.js.
 */
export async function sendViaResend({ apiKey, payload, idempotencyKey = crypto.randomUUID() }) {
  const key = readSecret(apiKey);
  if (!key) return { ok: false, cause: 'resend_no_key', detail: 'RESEND_API_KEY not set' };

  const body = JSON.stringify(payload);
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    result = await sendOnce({ key, body, idempotencyKey });
    if (result.ok || !result.retry) break;
  }
  const { retry, ...out } = result;
  return out;
}

async function sendOnce({ key, body, idempotencyKey }) {
  let res;
  try {
    res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const kind = fetchFailure(err);
    // A timeout has already used the visitor's wait; do not double it.
    return { ok: false, cause: `resend_${kind}`, detail: kind, retry: kind === 'network' };
  }

  if (res.ok) return { ok: true };

  let name = '';
  try {
    const data = await res.json();
    // Resend's error name only: its message can echo the addresses we sent.
    if (typeof data?.name === 'string' && /^[a-z_]{1,60}$/.test(data.name)) name = data.name;
  } catch {
    // Not JSON (outage page). The status is enough.
  }
  return {
    ok: false,
    cause: `resend_http_${res.status}`,
    detail: name || `http_${res.status}`,
    retry: res.status >= 500,
  };
}
