/**
 * "Recheck with Yoco": ask Yoco about checkouts we never heard back on.
 *
 * A donor who closes the tab sends nothing, and until 21 January 2027 our
 * checkouts may never expire (docs/yoco-behaviour.md, Expiry). If the webhook
 * was missed too, the row sits on `created`. This asks Yoco directly with
 * GET /api/checkouts/{id}, the same call confirm and the webhook recovery make.
 *
 * Which rows: live (non-test) rows with a checkout id, still `created`, opened
 * more than RECHECK_MIN_AGE_MINUTES ago. At most RECHECK_MAX_ROWS per run,
 * never-asked rows first, then the ones asked longest ago (rechecked_at,
 * migration 0004). One at a time, RECHECK_TIMEOUT_MS each, and the run stops
 * early if Yoco stops answering or the run passes RECHECK_BUDGET_MS.
 *
 * What Yoco's answer does (only Yoco's API answer counts, never the page):
 *
 *   yoco status            | row
 *   -----------------------+-----------------------------------------------
 *   completed              | succeeded (amount must match what we charged)
 *   expired                | abandoned
 *   started / processing   | stays created; provider_status (and any payment id) recorded
 *   created                | nothing written (only rechecked_at)
 *   anything else, 404,    | nothing written; logged
 *   not ours, test mode    |
 *
 * Status changes go through the ledger's own mergeFields / nextStatus, so the
 * transitions are exactly confirm's and the webhook's. The write is stricter
 * than theirs: it only lands if the row is still `created` with the same
 * updated_at we read, so a return or webhook that arrives mid-recheck always
 * wins and succeeded is never touched. Each change adds a history line such as
 * "<time> recheck created started" or "<time> recheck succeeded completed".
 *
 * last_source is left as it was: its CHECK constraint (migration 0001) allows
 * only checkout | return | webhook. The history line says it was a recheck.
 *
 * Triggers: the button on /admin/payments (POST /admin/payments/recheck), and
 * an automatic run when the admin page loads, at most once per
 * RECHECK_AUTO_INTERVAL_MINUTES across all isolates (payment_recheck_runs).
 * Nothing here throws; a failure never breaks the admin page.
 */

import { isAttemptId, isCheckoutId, isPaymentId, redact } from './yoco.js';
import { fetchCheckout, fromDb, mergeFields, ourAttemptId, paymentsConfig, toDbPatch } from './payment-ledger.js';

export const RECHECK_MIN_AGE_MINUTES = 15;
export const RECHECK_AUTO_INTERVAL_MINUTES = 5;
export const RECHECK_MAX_ROWS = 20;
export const RECHECK_TIMEOUT_MS = 5000;
/** Waits (Pages waitUntil) get about 30 s after the page is sent; stay well inside it. */
export const RECHECK_BUDGET_MS = 20_000;
/** This many unanswered asks in a row means Yoco is down: stop and try next time. */
export const RECHECK_STOP_AFTER_UNANSWERED = 2;

/** Yoco checkout statuses that mean the donor reached the card step but hasn't paid. */
export const CARD_STEP_STATUSES = ['started', 'processing'];

const MINUTE_MS = 60 * 1000;

/**
 * What a Yoco checkout status means for a row that is still `created`.
 * null = not a documented status: write nothing.
 */
export function outcomeFromRecheck(checkout) {
  const yocoStatus = typeof checkout?.status === 'string' ? checkout.status : '';
  if (yocoStatus === 'completed') {
    return {
      status: 'succeeded',
      yocoStatus,
      paymentId: isPaymentId(checkout.paymentId) ? checkout.paymentId : '',
      errorCode: '',
      errorMessage: '',
    };
  }
  if (yocoStatus === 'expired') {
    return { status: 'abandoned', yocoStatus, errorCode: 'expired', errorMessage: 'Checkout expired before payment' };
  }
  if (yocoStatus === 'created' || CARD_STEP_STATUSES.includes(yocoStatus)) {
    // Like confirm: keep a payment id for reference. On its own it is not proof of payment.
    return { status: '', yocoStatus, paymentId: isPaymentId(checkout.paymentId) ? checkout.paymentId : '' };
  }
  return null;
}

/**
 * Runs one recheck. trigger: 'auto' (throttled) or 'button' (always runs).
 * Returns { ok, reason?, skipped?, checked, updated, unanswered }. Never throws.
 */
export async function runRecheck(env, {
  trigger = 'auto',
  now = Date.now(),
  timeoutMs = RECHECK_TIMEOUT_MS,
  maxRows = RECHECK_MAX_ROWS,
  budgetMs = RECHECK_BUDGET_MS,
} = {}) {
  const tally = { checked: 0, updated: 0, unanswered: 0 };
  const config = paymentsConfig(env);
  if (!config) return { ok: false, reason: 'not_configured', ...tally };
  const key = typeof env?.YOCO_SECRET_KEY === 'string' ? env.YOCO_SECRET_KEY.trim() : '';
  if (!key) return { ok: false, reason: 'no_key', ...tally };

  const kind = trigger === 'button' ? 'button' : 'auto';
  const startedAt = new Date(now).toISOString();
  const throttleCutoff = kind === 'button'
    ? startedAt
    : new Date(now - RECHECK_AUTO_INTERVAL_MINUTES * MINUTE_MS).toISOString();

  // Claim the run in D1 so isolates share the throttle.
  try {
    const claim = await config.db.prepare(
      `INSERT INTO payment_recheck_runs (tenant_id, started_at) VALUES (?, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET started_at = excluded.started_at
       WHERE payment_recheck_runs.started_at <= ?`,
    ).bind(config.tenantId, startedAt, throttleCutoff).run();
    if (claim?.meta?.changes === 0) return { ok: true, skipped: true, ...tally };
  } catch (err) {
    // Most likely migration 0004 hasn't run. Do nothing until it has.
    console.error('payments_recheck_not_ready', redact(err?.message || 'claim failed'));
    return { ok: false, reason: 'not_ready', ...tally };
  }

  let rows = [];
  try {
    const result = await config.db.prepare(
      `SELECT id, attempt_id, checkout_id, payment_id, amount_cents, currency, status, provider_status,
              error_code, error_message, processing_mode, history, updated_at
         FROM payment_attempts
        WHERE tenant_id = ? AND status = 'created' AND checkout_id IS NOT NULL
          AND (processing_mode IS NULL OR processing_mode != 'test')
          AND attempted_at < ?
        ORDER BY rechecked_at IS NOT NULL, rechecked_at ASC, attempted_at DESC
        LIMIT ?`,
    ).bind(config.tenantId, new Date(now - RECHECK_MIN_AGE_MINUTES * MINUTE_MS).toISOString(), maxRows).all();
    rows = result?.results || [];
  } catch (err) {
    console.error('payments_recheck_read_failed', redact(err?.message || 'read failed'));
  }

  const clockStart = Date.now();
  let unansweredRun = 0;
  for (const row of rows) {
    if (Date.now() - clockStart > budgetMs || unansweredRun >= RECHECK_STOP_AFTER_UNANSWERED) break;
    let result;
    try {
      result = await recheckRow(env, config, row, { timeoutMs });
    } catch (err) {
      console.error('payments_recheck_row_failed', redact(err?.message || 'row failed'));
      result = 'error';
    }
    tally.checked += 1;
    if (result === 'updated') tally.updated += 1;
    if (result === 'unanswered') {
      tally.unanswered += 1;
      unansweredRun += 1;
    } else {
      unansweredRun = 0;
    }
  }

  try {
    await config.db.prepare(
      `UPDATE payment_recheck_runs SET finished_at = ?, trigger_kind = ?, checked = ?, updated = ?, unanswered = ?
        WHERE tenant_id = ? AND started_at = ?`,
    ).bind(new Date().toISOString(), kind, tally.checked, tally.updated, tally.unanswered, config.tenantId, startedAt).run();
  } catch (err) {
    console.error('payments_recheck_write_failed', redact(err?.message || 'finish failed'));
  }
  if (tally.checked) console.log('payments_recheck_done', { trigger: kind, ...tally });
  return { ok: true, ...tally };
}

/**
 * One row. Returns updated | unchanged | unanswered | not_found | foreign |
 * test | unexpected | mismatch | raced. Only 'updated' changed the row.
 */
async function recheckRow(env, config, row, { timeoutMs }) {
  const logContext = { attemptId: row.attempt_id, checkoutId: row.checkout_id };
  if (!isAttemptId(row.id) || !isAttemptId(row.attempt_id) || !isCheckoutId(row.checkout_id)) {
    console.error('payments_recheck_skipped', { ...logContext, reason: 'ids' });
    return 'unexpected';
  }

  const { httpStatus, checkout } = await fetchCheckout(env, row.checkout_id, { timeoutMs });
  const nowIso = new Date().toISOString();
  const verdict = checkout ? judge(row, checkout) : (httpStatus === 404 ? 'not_found' : 'unanswered');

  if (verdict !== 'ok') {
    if (verdict !== 'unanswered') console.error('payments_recheck_skipped', { ...logContext, reason: verdict, httpStatus });
    await markRechecked(config, row.id, nowIso);
    return verdict;
  }

  const outcome = outcomeFromRecheck(checkout);
  // Same in-flight status as last time (a blank one is Yoco's `created`): only note that we asked.
  if (!outcome.status && outcome.yocoStatus === (row.provider_status || 'created')) {
    await markRechecked(config, row.id, nowIso);
    return 'unchanged';
  }

  const fields = mergeFields(fromDb(row), outcome, 'recheck', nowIso);
  delete fields.lastSource; // see header: last_source can't say "recheck"
  const patch = { ...toDbPatch(fields), rechecked_at: nowIso };
  const columns = Object.keys(patch);
  const result = await config.db.prepare(
    `UPDATE payment_attempts SET ${columns.map((column) => `${column} = ?`).join(', ')}
      WHERE id = ? AND tenant_id = ? AND status = 'created' AND updated_at = ?`,
  ).bind(...columns.map((column) => patch[column]), row.id, config.tenantId, row.updated_at).run();

  if (result?.meta?.changes === 0) {
    // A return or webhook changed the row while we asked Yoco. Theirs stands.
    return 'raced';
  }
  if (fields.status !== row.status) {
    console.log('payments_recheck_changed', { ...logContext, from: row.status, to: fields.status, yocoStatus: outcome.yocoStatus });
  }
  return 'updated';
}

/** Is this Yoco answer about this row's checkout, and safe to act on? 'ok' or the reason not. */
function judge(row, checkout) {
  if (typeof checkout.id === 'string' && checkout.id !== row.checkout_id) return 'foreign';
  if (ourAttemptId(checkout) !== row.attempt_id) return 'foreign';
  if (checkout.processingMode === 'test') return 'test';
  const outcome = outcomeFromRecheck(checkout);
  if (!outcome) return 'unexpected';
  if (outcome.status === 'succeeded') {
    if (!Number.isInteger(checkout.amount) || checkout.amount !== row.amount_cents) return 'mismatch';
    if (checkout.currency !== undefined && checkout.currency !== 'ZAR') return 'mismatch';
  }
  return 'ok';
}

async function markRechecked(config, rowId, nowIso) {
  try {
    await config.db.prepare('UPDATE payment_attempts SET rechecked_at = ? WHERE id = ? AND tenant_id = ?')
      .bind(nowIso, rowId, config.tenantId).run();
  } catch (err) {
    console.error('payments_recheck_write_failed', redact(err?.message || 'mark failed'));
  }
}

/**
 * The last finished run, for the admin page. Never throws.
 * { ready: false } when migration 0004 hasn't run; { ready: true, last: null } before the first run.
 */
export async function loadRecheckState(env) {
  const config = paymentsConfig(env);
  if (!config) return { ready: false };
  try {
    const row = await config.db.prepare(
      'SELECT finished_at, trigger_kind, checked, updated, unanswered FROM payment_recheck_runs WHERE tenant_id = ?',
    ).bind(config.tenantId).first();
    if (!row || typeof row.finished_at !== 'string' || !row.finished_at) return { ready: true, last: null };
    return {
      ready: true,
      last: {
        finishedAt: row.finished_at,
        trigger: row.trigger_kind === 'button' ? 'button' : 'auto',
        checked: Number(row.checked) || 0,
        updated: Number(row.updated) || 0,
        unanswered: Number(row.unanswered) || 0,
      },
    };
  } catch {
    return { ready: false };
  }
}
