/**
 * Automatic retention for optional donor details (migration 0003).
 *
 * After DONOR_RETENTION_YEARS, donor_name and donor_contact are set to NULL.
 * Everything else on the row stays as it was: amount, status, refunds, dates,
 * ids. The ledger keeps its totals; only the person's details go.
 *
 * src/pages/privacy.astro imports DONOR_RETENTION_YEARS for its "How long we
 * keep it" wording, so the page and this code can't drift apart. Change the
 * number here and both follow on the next deploy.
 *
 * The same applies to donation_references (migration 0006), which can hold the
 * same optional name and contact for donors who pay by SnapScan or EFT: past
 * the cutoff they are set to NULL and the reference and amount stay.
 *
 * There is no cron in Pages Functions, so the cleanup runs opportunistically:
 * when /admin/payments or its CSV export loads, after /api/donor saves new
 * details, and after /api/reference makes a reference. It is one idempotent UPDATE, guarded to run at most once a day per
 * Worker isolate, and a failure never blocks the page or the donor.
 */

import { redact } from './yoco.js';
import { paymentsConfig } from './payment-ledger.js';

/**
 * The one setting, in whole years. Yoco stays the authoritative record of
 * amounts; this table is an operational view, so it doesn't need donor details for long.
 */
export const DONOR_RETENTION_YEARS = 2;

/** 2 years -> 730 days (365 a year; a leap day just means one day sooner). */
export const DONOR_RETENTION_DAYS = DONOR_RETENTION_YEARS * 365;

const DAY_MS = 24 * 60 * 60 * 1000;

/** ISO UTC instant before which donor details are erased. */
export function retentionCutoff(now = Date.now()) {
  return new Date(now - DONOR_RETENTION_DAYS * DAY_MS).toISOString();
}

/**
 * Sets donor_name and donor_contact to NULL on rows attempted before the cutoff.
 * Returns { ok: true, erased } (rows changed) or { ok: false, reason }. Safe to run any number of times.
 */
export async function eraseExpiredDonorDetails(env, now = Date.now()) {
  const config = paymentsConfig(env);
  if (!config) return { ok: false, reason: 'not_configured' };
  try {
    const result = await config.db.prepare(
      `UPDATE payment_attempts SET donor_name = NULL, donor_contact = NULL
        WHERE tenant_id = ? AND attempted_at < ?
          AND (donor_name IS NOT NULL OR donor_contact IS NOT NULL)`,
    ).bind(config.tenantId, retentionCutoff(now)).run();
    const erased = (result?.meta?.changes ?? 0) + await eraseExpiredReferenceDetails(config, now);
    if (erased > 0) console.log('donor_details_retention_erased', { erased });
    return { ok: true, erased };
  } catch (err) {
    console.error('donor_details_retention_failed', redact(err?.message || 'update failed'));
    return { ok: false, reason: 'write_failed' };
  }
}

/** Same erase on donation_references. Before migration 0006 there is nothing to erase. */
async function eraseExpiredReferenceDetails(config, now) {
  try {
    const result = await config.db.prepare(
      `UPDATE donation_references SET donor_name = NULL, donor_contact = NULL
        WHERE tenant_id = ? AND created_at < ?
          AND (donor_name IS NOT NULL OR donor_contact IS NOT NULL)`,
    ).bind(config.tenantId, retentionCutoff(now)).run();
    return result?.meta?.changes ?? 0;
  } catch (err) {
    if (/no such table/i.test(String(err?.message || ''))) return 0;
    throw err;
  }
}

// UTC day (YYYY-MM-DD) of the last successful run in this isolate.
let lastRunDay = '';

/** Runs eraseExpiredDonorDetails at most once per UTC day per isolate. Never throws. */
export async function maybeEraseExpiredDonorDetails(env, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (day === lastRunDay) return { ok: true, skipped: true };
  const result = await eraseExpiredDonorDetails(env, now);
  // Only a successful run counts, so a failure is retried on the next request.
  if (result.ok) lastRunDay = day;
  return result;
}

/** Tests only. */
export function resetRetentionGuard() {
  lastRunDay = '';
}
