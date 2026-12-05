/**
 * One email to DONATIONS_TO each time a donation is paid.
 *
 * Called by functions/api/yoco-webhook.js after the ledger has recorded a
 * payment.succeeded event, in waitUntil, so it never delays or changes the
 * webhook's answer to Yoco. Nothing here throws.
 *
 * Once per attempt: payment_attempts.notified_at (migration 0007) is claimed
 * with a guarded UPDATE before sending, so a redelivered or concurrent webhook
 * finds it set and sends nothing. If Resend fails (after its one retry), that
 * email is lost: the webhook has already answered 200, so Yoco does not
 * deliver again. It is only logged as donation_notify_failed; the donation is
 * still on /admin/payments. The claim is released anyway, so a stray duplicate
 * delivery is not blocked; the Idempotency-Key is the attempt id, so Resend
 * never sends two. Until 0007 is applied the claim fails and nothing is sent.
 *
 * The email holds the amount, the time, and the donor's first name (or
 * "Anonymous"). Never their contact details: those stay on /admin/payments.
 * Plain text only. Logs carry the attempt id and a cause, never the name.
 */

import { sendViaResend, readSecret } from './contact.js';
import { cleanName } from './donor-details.js';
import { attemptLookup, paymentsConfig, summariseWebhook } from './payment-ledger.js';
import { redact } from './yoco.js';

/** A Google Group; it must accept posts from outside so Resend can deliver. */
export const DONATIONS_TO = 'donations@greendegree.org';

/** Sender. Must stay on the verified domain (mail.greendegree.org) or Resend refuses (403). */
export const DONATIONS_FROM = 'greendegree website <donations@mail.greendegree.org>';

export const ADMIN_URL = 'https://greendegree.org/admin/payments';

/** /donate: R150 fills one pencil case. */
export const PENCIL_CASE_CENTS = 15000;

const TIME_ZONE = 'Africa/Johannesburg';
const FIRST_NAME_MAX = 40;

/**
 * Send the email for one payment.succeeded event, at most once per attempt.
 * Returns { sent: true } or { sent: false, reason } for tests and logs.
 */
export async function notifyDonation(env, event, now = new Date()) {
  if (event?.type !== 'payment.succeeded') return { sent: false, reason: 'not_success' };
  // Checked before the claim, so a missing key never uses up a donation's email.
  if (!readSecret(env?.RESEND_API_KEY)) {
    console.error('donation_notify_skipped', { reason: 'resend_no_key' });
    return { sent: false, reason: 'resend_no_key' };
  }
  const config = paymentsConfig(env);
  if (!config) return { sent: false, reason: 'not_configured' };

  const summary = summariseWebhook(event);
  const lookup = attemptLookup({ tenantId: config.tenantId, attemptId: summary.attemptId, checkoutId: summary.checkoutId });
  if (!lookup) return { sent: false, reason: 'no_ids' };

  const claimedAt = now.toISOString();
  let row;
  try {
    const found = await config.db.prepare(lookup.sql).bind(...lookup.binds).first();
    if (!found?.id) return { sent: false, reason: 'no_row' };
    if (found.status !== 'succeeded') return { sent: false, reason: 'not_succeeded' };
    const claim = await config.db.prepare(
      `UPDATE payment_attempts SET notified_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'succeeded' AND notified_at IS NULL`,
    ).bind(claimedAt, found.id, config.tenantId).run();
    if ((claim?.meta?.changes ?? 0) === 0) return { sent: false, reason: 'already_notified' };
    row = await config.db.prepare(
      'SELECT id, attempt_id, amount_cents, processing_mode, donor_name, updated_at FROM payment_attempts WHERE id = ? AND tenant_id = ?',
    ).bind(found.id, config.tenantId).first();
  } catch (err) {
    // Most likely migration 0007 has not run yet (no notified_at column).
    console.error('donation_notify_skipped', { reason: 'db', error: redact(String(err?.message || 'failed')).slice(0, 200) });
    return { sent: false, reason: 'db' };
  }
  if (!row?.id) return { sent: false, reason: 'no_row' };

  const payload = buildDonationEmail({
    amountInCents: row.amount_cents,
    donorName: row.donor_name,
    processingMode: row.processing_mode,
    at: paidAt(row.updated_at, now),
  });
  const result = await sendViaResend({
    apiKey: env.RESEND_API_KEY,
    payload,
    idempotencyKey: `donation-notify/${row.attempt_id}`,
  });
  if (result.ok) {
    console.log('donation_notify_sent', { attemptId: row.attempt_id });
    return { sent: true };
  }

  console.error('donation_notify_failed', { attemptId: row.attempt_id, cause: result.cause, detail: result.detail });
  try {
    await config.db.prepare('UPDATE payment_attempts SET notified_at = NULL WHERE id = ? AND tenant_id = ? AND notified_at = ?')
      .bind(row.id, config.tenantId, claimedAt).run();
  } catch (err) {
    console.error('donation_notify_release_failed', redact(String(err?.message || 'failed')).slice(0, 200));
  }
  return { sent: false, reason: result.cause };
}

/**
 * When the payment was recorded: the ledger's updated_at, which the
 * payment.succeeded write just set (the claim leaves it alone). Falls back to
 * now if it is missing or unreadable.
 */
function paidAt(updatedAt, now) {
  const date = typeof updatedAt === 'string' ? new Date(updatedAt) : null;
  return date && Number.isFinite(date.getTime()) ? date : now;
}

/** The Resend request body. Exported for tests. */
export function buildDonationEmail({ amountInCents, donorName, processingMode, at = new Date() }) {
  const amount = formatRand(amountInCents);
  const cases = pencilCases(amountInCents);
  const headline = cases ? `${amount}, ${cases}` : amount;
  const test = processingMode === 'test';
  const from = firstName(donorName) || 'Anonymous';

  const lines = [
    test ? 'New TEST donation on greendegree.org (Yoco test mode, no real money).' : 'New donation on greendegree.org.',
    '',
    `Amount: ${headline}`,
    `From: ${from}`,
    `When: ${formatWhen(at)}`,
    '',
    `See all donations: ${ADMIN_URL}`,
    '',
    '--',
    'Sent automatically when Yoco confirms a payment. Contact details are on the admin page, not in this email.',
  ];

  return {
    from: DONATIONS_FROM,
    to: [DONATIONS_TO],
    subject: `${test ? '[test] ' : ''}New donation: ${headline}`,
    text: lines.join('\n'),
  };
}

/** R150, R7 500, R152.50: a plain space between thousands, as on the donate page. */
export function formatRand(cents) {
  if (!Number.isInteger(cents) || cents < 0) return 'R?';
  const rand = Math.floor(cents / 100);
  const rest = cents % 100;
  const whole = String(rand).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `R${whole}${rest ? `.${String(rest).padStart(2, '0')}` : ''}`;
}

/** "1 pencil case", "5 pencil cases", or '' when the amount is not a whole number of them. */
export function pencilCases(cents) {
  if (!Number.isInteger(cents) || cents <= 0 || cents % PENCIL_CASE_CENTS !== 0) return '';
  const count = cents / PENCIL_CASE_CENTS;
  return `${count} pencil case${count === 1 ? '' : 's'}`;
}

/** The first word of the saved name, header-safe and capped. '' when there is none. */
export function firstName(name) {
  const cleaned = cleanName(name).replace(/[<>"]/g, '');
  const first = cleaned.split(' ')[0] || '';
  return Array.from(first).slice(0, FIRST_NAME_MAX).join('');
}

/** "Sat 5 Dec 2026, 14:32" in Cape Town time. */
export function formatWhen(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TIME_ZONE,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute}`;
}
