/**
 * Short donation references (migration 0006), e.g. GD-7K4M.
 *
 * /donate asks /api/reference for one when the donor leaves the contact step,
 * before they choose how to pay. The same reference then follows them:
 *  - SnapScan / bank transfer: shown big, to type in as the payment reference,
 *    so Anne can match the payment on her statement by hand. We never learn
 *    whether that money arrived, so nothing here records it as received.
 *  - card: /api/charge still makes its own attempt (charge.js is unchanged);
 *    /api/donor then links that attempt to the reference (linkAttemptToReference).
 *
 * The short code is public (it goes on bank statements and is guessable), so
 * linking also needs a random secret that only the browser which made the
 * reference holds. We keep its SHA-256 hash, never the secret, and never show it.
 *
 * The optional name and contact are written with the reference in the same
 * request, so an offline donor who leaves their details is on record too.
 * They follow the same rules as lib/donor-details.js and the same 2-year
 * erase (lib/donor-retention.js).
 *
 * A reference row is not a donation. The ledger totals only read
 * payment_attempts, and this module never writes a status there.
 */

import { isAttemptId, redact } from './yoco.js';
import { paymentsConfig } from './payment-ledger.js';
import { cleanContact, cleanName, WINDOW_MS } from './donor-details.js';

/** Same range as charge.js: R150–R7 500 (1–50 pencil cases). */
export const MIN_CENTS = 15_000;
export const MAX_CENTS = 750_000;

/** No 0/O, 1/I/L: a donor reads this off one screen and types it into another. */
export const REFERENCE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const REFERENCE_PREFIX = 'GD-';
export const REFERENCE_LENGTH = 4;
const REFERENCE_RE = /^GD-[2-9A-HJKMNP-Z]{4}$/;

/** Tries before giving up on a free reference. 31^4 ≈ 920 000, so a clash is rare. */
const MAX_TRIES = 6;

/** 32 random bytes, base64url: what the browser holds to prove it made the reference. */
export const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

export function generateSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hashSecret(secret) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A card attempt can be linked to a reference made at most this long before it. */
export const LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isReference(value) {
  return typeof value === 'string' && REFERENCE_RE.test(value);
}

/** GD- + 4 characters from REFERENCE_ALPHABET, unbiased (rejection sampling). */
export function generateReference(getRandomValues = (a) => crypto.getRandomValues(a)) {
  const n = REFERENCE_ALPHABET.length;
  const limit = 256 - (256 % n);
  let out = '';
  while (out.length < REFERENCE_LENGTH) {
    const bytes = getRandomValues(new Uint8Array(8));
    for (const byte of bytes) {
      if (byte < limit && out.length < REFERENCE_LENGTH) out += REFERENCE_ALPHABET[byte % n];
    }
  }
  return REFERENCE_PREFIX + out;
}

/**
 * Returns { ok: true, reference, secret } or { ok: false, reason }.
 * The secret goes back to the browser only; the row keeps its hash.
 * reason: invalid_amount | invalid_contact | not_configured | not_ready | write_failed
 */
export async function createReference(env, { amountInCents, name, contact }, now = Date.now(), random) {
  if (!Number.isInteger(amountInCents) || amountInCents < MIN_CENTS || amountInCents > MAX_CENTS) {
    return { ok: false, reason: 'invalid_amount' };
  }
  const cleanedName = cleanName(name);
  const checked = cleanContact(contact);
  if (!checked.ok) return { ok: false, reason: 'invalid_contact' };

  const config = paymentsConfig(env);
  if (!config) return { ok: false, reason: 'not_configured' };

  const createdAt = new Date(now).toISOString();
  const secret = generateSecret();
  const secretHash = await hashSecret(secret);
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const reference = generateReference(random);
    try {
      const result = await config.db.prepare(
        `INSERT OR IGNORE INTO donation_references
           (id, tenant_id, reference, amount_cents, currency, donor_name, donor_contact, link_secret_hash, created_at)
         VALUES (?, ?, ?, ?, 'ZAR', ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), config.tenantId, reference, amountInCents, cleanedName || null, checked.contact || null, secretHash, createdAt).run();
      if ((result?.meta?.changes ?? 0) > 0) return { ok: true, reference, secret };
      // Taken already: draw again.
    } catch (err) {
      const message = String(err?.message || 'insert failed');
      // Before migration 0006 the table doesn't exist: the page falls back to "use your name".
      if (/no such table/i.test(message)) return { ok: false, reason: 'not_ready' };
      console.error('donation_reference_write_failed', redact(message));
      return { ok: false, reason: 'write_failed' };
    }
  }
  console.error('donation_reference_exhausted', { tries: MAX_TRIES });
  return { ok: false, reason: 'write_failed' };
}

/**
 * Link a card attempt (made by /api/charge moments ago) to the donor's reference.
 * Same guard as donor details: write once, only within WINDOW_MS of attempted_at,
 * and only to a reference made in the last LINK_WINDOW_MS by the browser that
 * holds its secret. Never changes status or amount.
 * Returns { ok: true, saved } or { ok: false, reason }.
 */
export async function linkAttemptToReference(env, { attemptId, reference, secret }, now = Date.now()) {
  if (!isAttemptId(attemptId)) return { ok: false, reason: 'invalid_attempt' };
  if (!isReference(reference)) return { ok: false, reason: 'invalid_reference' };
  if (typeof secret !== 'string' || !SECRET_RE.test(secret)) return { ok: false, reason: 'invalid_secret' };
  const config = paymentsConfig(env);
  if (!config) return { ok: true, saved: false };

  const since = new Date(now - WINDOW_MS).toISOString();
  const refSince = new Date(now - LINK_WINDOW_MS).toISOString();
  const secretHash = await hashSecret(secret);
  try {
    const result = await config.db.prepare(
      `UPDATE payment_attempts SET donation_reference = ?
        WHERE tenant_id = ? AND attempt_id = ?
          AND donation_reference IS NULL
          AND attempted_at >= ?
          AND EXISTS (SELECT 1 FROM donation_references r
                       WHERE r.tenant_id = ? AND r.reference = ? AND r.created_at >= ?
                         AND r.link_secret_hash = ?)`,
    ).bind(reference, config.tenantId, attemptId, since, config.tenantId, reference, refSince, secretHash).run();
    return { ok: true, saved: (result?.meta?.changes ?? 0) > 0 };
  } catch (err) {
    const message = String(err?.message || 'update failed');
    if (/no such (table|column)/i.test(message)) return { ok: true, saved: false };
    console.error('donation_reference_link_failed', redact(message));
    return { ok: false, reason: 'write_failed' };
  }
}

export const RECENT_REFERENCES = 100;

/**
 * Latest references for /admin/payments, each with its newest linked card
 * attempt's status (or null: no card attempt, so SnapScan, EFT or not paid).
 * Returns null before migration 0006.
 */
export async function loadReferences(env, limit = RECENT_REFERENCES) {
  const config = paymentsConfig(env);
  if (!config) return null;
  try {
    const result = await config.db.prepare(
      `SELECT r.reference, r.amount_cents, r.donor_name, r.donor_contact, r.created_at,
              (SELECT p.status FROM payment_attempts p
                WHERE p.tenant_id = r.tenant_id AND p.donation_reference = r.reference
                ORDER BY p.attempted_at DESC LIMIT 1) AS card_status
         FROM donation_references r
        WHERE r.tenant_id = ?
        ORDER BY r.created_at DESC
        LIMIT ?`,
    ).bind(config.tenantId, limit).all();
    return result?.results || [];
  } catch (err) {
    const message = String(err?.message || 'read failed');
    if (/no such (table|column)/i.test(message)) return null;
    throw err;
  }
}

/* ---- light per-isolate rate limit, same shape as lib/contact.js ---- */

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 10;
const hits = new Map();

/** RATE_MAX references per IP per RATE_WINDOW_MS, per Worker isolate. Slows a burst; not a wall. */
export function referenceRateLimited(ip, now = Date.now()) {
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

/** Tests only. */
export function resetReferenceRateLimit() {
  hits.clear();
}
