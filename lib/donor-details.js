/**
 * Optional donor details (name, and an email or phone) for one payment attempt.
 *
 * /donate calls /api/charge first, then posts these to /api/donor with the
 * attemptId charge returned. charge.js and the ledger never see them, so a
 * donor who skips, or a failure here, can never block or change a payment.
 *
 * The write is guarded so an attempt id seen later (it is in the return URL)
 * can't be used to add or rewrite details:
 *  - only while both columns are still NULL (write once)
 *  - only within WINDOW_MS of attempted_at
 * Values are cleaned and capped here; the admin page escapes them on output.
 */

import { isAttemptId, redact } from './yoco.js';
import { paymentsConfig } from './payment-ledger.js';

export const NAME_MAX = 80;
export const EMAIL_MAX = 254;
export const PHONE_MAX = 32;
export const WINDOW_MS = 15 * 60 * 1000;

// Control characters, line/paragraph separators and bidi overrides.
const UNSAFE_RE = /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>".]+(?:\.[^\s@<>".]+)*\.[^\s@<>".]{2,}$/;
const PHONE_RE = /^\+?[0-9 ().-]+$/;

function clean(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFC').replace(UNSAFE_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** Trimmed, single-spaced, at most NAME_MAX characters. '' when empty or not a string. */
export function cleanName(value) {
  return Array.from(clean(value)).slice(0, NAME_MAX).join('').trim();
}

/** { ok: true, contact } ('' when empty), or { ok: false } when it is not an email or phone number. */
export function cleanContact(value) {
  const text = clean(value);
  if (!text) return { ok: true, contact: '' };
  if (text.includes('@')) {
    return text.length <= EMAIL_MAX && EMAIL_RE.test(text) ? { ok: true, contact: text } : { ok: false };
  }
  const digits = text.replace(/\D/g, '').length;
  return text.length <= PHONE_MAX && PHONE_RE.test(text) && digits >= 7 && digits <= 15
    ? { ok: true, contact: text }
    : { ok: false };
}

/**
 * Returns { ok: true, saved } or { ok: false, reason }.
 * saved is false when there was nothing to save or the guard skipped the row.
 */
export async function saveDonorDetails(env, { attemptId, name, contact }, now = Date.now()) {
  if (!isAttemptId(attemptId)) return { ok: false, reason: 'invalid_attempt' };
  const cleanedName = cleanName(name);
  const checked = cleanContact(contact);
  if (!checked.ok) return { ok: false, reason: 'invalid_contact' };
  if (!cleanedName && !checked.contact) return { ok: true, saved: false };

  const config = paymentsConfig(env);
  if (!config) return { ok: true, saved: false };

  const since = new Date(now - WINDOW_MS).toISOString();
  try {
    const result = await config.db.prepare(
      `UPDATE payment_attempts SET donor_name = ?, donor_contact = ?
        WHERE tenant_id = ? AND attempt_id = ?
          AND donor_name IS NULL AND donor_contact IS NULL
          AND attempted_at >= ?`,
    ).bind(cleanedName || null, checked.contact || null, config.tenantId, attemptId, since).run();
    return { ok: true, saved: (result?.meta?.changes ?? 0) > 0 };
  } catch (err) {
    console.error('donor_details_write_failed', redact(err?.message || 'update failed'));
    return { ok: false, reason: 'write_failed' };
  }
}
