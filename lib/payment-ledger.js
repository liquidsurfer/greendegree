/**
 * One D1 row per payment attempt, in table payment_attempts.
 *
 * Pages Functions use the `DB` binding. If it is missing, writes are skipped
 * and checkout still proceeds. PAYMENTS_TENANT_ID defaults to "greendegree"
 * so later clients can share the table.
 *
 * status: created | succeeded | failed | cancelled | abandoned
 * refunded_cents (migration 0002): money Yoco has refunded on this attempt,
 * kept equal to the sum of its payment_refunds rows (capped at amount_cents).
 * A refund leaves status as succeeded; net received = amount_cents - refunded_cents.
 * Normal donations never read or write either, so they work before 0002 runs.
 *
 * Yoco facts this relies on are cited in docs/yoco-behaviour.md.
 * The admin "recheck with Yoco" (payment-recheck.js) reuses mergeFields and
 * fetchCheckout from here, so its transitions are the same as confirm's.
 */

import { isAttemptId, isCheckoutId, isPaymentId, readSecret, redact } from './yoco.js';

const STATUSES = new Set(['created', 'succeeded', 'failed', 'cancelled', 'abandoned']);
const ROW_COLUMNS = 'id, attempt_id, checkout_id, payment_id, amount_cents, currency, status, provider_status, error_code, error_message, processing_mode, history';

export function paymentsConfig(env) {
  const db = env?.DB;
  if (!db || typeof db.prepare !== 'function') return null;
  const tenantId = firstTrimmed(env?.PAYMENTS_TENANT_ID) || 'greendegree';
  if (!/^[\w.-]{1,64}$/.test(tenantId)) return null;
  return { db, tenantId };
}

export function nextStatus(current, incoming) {
  if (!STATUSES.has(incoming)) return STATUSES.has(current) ? current : '';
  if (!STATUSES.has(current)) return incoming;
  if (current === incoming || current === 'succeeded') return current;
  if (incoming === 'succeeded' || current === 'failed') return incoming === 'succeeded' ? 'succeeded' : current;
  if (current === 'abandoned' && incoming !== 'failed') return 'abandoned';
  if (current === 'cancelled' && incoming === 'created') return 'cancelled';
  return incoming;
}

/**
 * Parameterised lookup. Unsafe ids are dropped so they never reach SQL.
 * Returns null when there is nothing safe to look up.
 */
export function attemptLookup({ tenantId, attemptId, checkoutId }) {
  if (!/^[\w.-]{1,64}$/.test(tenantId || '')) return null;
  const attempt = isAttemptId(attemptId);
  const checkout = isCheckoutId(checkoutId);
  if (!attempt && !checkout) return null;
  if (attempt && checkout) {
    return {
      sql: `SELECT ${ROW_COLUMNS} FROM payment_attempts WHERE tenant_id = ? AND (attempt_id = ? OR checkout_id = ?) LIMIT 1`,
      binds: [tenantId, attemptId, checkoutId],
    };
  }
  if (attempt) {
    return {
      sql: `SELECT ${ROW_COLUMNS} FROM payment_attempts WHERE tenant_id = ? AND attempt_id = ? LIMIT 1`,
      binds: [tenantId, attemptId],
    };
  }
  return {
    sql: `SELECT ${ROW_COLUMNS} FROM payment_attempts WHERE tenant_id = ? AND checkout_id = ? LIMIT 1`,
    binds: [tenantId, checkoutId],
  };
}

/**
 * Only Yoco's own `completed` counts as paid. A payment id or a status of
 * `started` / `processing` is in flight, not success: the row stays `created`
 * (or `cancelled` on a go-back) until the webhook or a later confirm finalises it.
 * yocoStatus is only ever what Yoco reported, never a label we made up.
 */
export function outcomeFromReturn(checkout, signal) {
  const yocoStatus = typeof checkout?.status === 'string' ? checkout.status : '';
  const paymentId = isPaymentId(checkout?.paymentId) ? checkout.paymentId : '';
  if (yocoStatus === 'completed') {
    return { status: 'succeeded', yocoStatus, paymentId, errorCode: '', errorMessage: '' };
  }
  if (yocoStatus === 'expired') {
    return {
      status: 'abandoned',
      yocoStatus,
      errorCode: 'expired',
      errorMessage: 'Checkout expired before payment',
    };
  }
  if (signal === 'cancel') {
    return { status: 'cancelled', yocoStatus, paymentId, errorCode: '', errorMessage: '' };
  }
  if (signal === 'failure') {
    return {
      status: 'failed',
      yocoStatus,
      paymentId,
      errorCode: 'returned_failure',
      errorMessage: 'Donor returned from the Yoco failure page',
    };
  }
  return {
    status: '',
    yocoStatus,
    paymentId,
    errorCode: 'unconfirmed',
    errorMessage: 'Success redirect but Yoco has not marked the checkout completed',
  };
}

export function summariseWebhook(event) {
  if (!event || typeof event !== 'object') return { kind: 'ignore' };
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const metadata = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
  const payloadId = typeof payload.id === 'string' ? payload.id : '';
  const base = {
    attemptId: isAttemptId(metadata.attemptId) ? metadata.attemptId : '',
    checkoutId: isCheckoutId(metadata.checkoutId) ? metadata.checkoutId : (isCheckoutId(payloadId) ? payloadId : ''),
    paymentId: isPaymentId(payloadId) ? payloadId : (isPaymentId(payload.paymentId) ? payload.paymentId : ''),
    amountInCents: Number.isInteger(payload.amount) ? payload.amount : undefined,
    currency: payload.currency === 'ZAR' ? 'ZAR' : undefined,
    processingMode: payload.mode === 'live' || payload.mode === 'test' ? payload.mode : undefined,
    eventId: typeof event.id === 'string' ? event.id.slice(0, 80) : '',
  };

  // Refund payloads: id is the refund id, amount is the refund amount.
  if (event.type === 'refund.succeeded' || event.type === 'refund.failed') {
    return {
      kind: 'refund',
      succeeded: event.type === 'refund.succeeded',
      attemptId: base.attemptId,
      checkoutId: isCheckoutId(metadata.checkoutId) ? metadata.checkoutId : '',
      refundId: /^[\w-]{1,80}$/.test(payloadId) ? payloadId : '',
      amountInCents: Number.isInteger(payload.amount) && payload.amount > 0 ? payload.amount : undefined,
      refundableAmount: Number.isInteger(payload.refundableAmount) ? payload.refundableAmount : undefined,
      failureReason: text(payload, ['failureReason']),
      eventId: base.eventId,
    };
  }

  if (event.type === 'payment.succeeded') {
    return { kind: 'update', status: 'succeeded', yocoStatus: 'completed', errorCode: '', errorMessage: '', ...base };
  }
  if (event.type === 'payment.failed') {
    return {
      kind: 'update',
      status: 'failed',
      yocoStatus: typeof payload.status === 'string' ? payload.status : 'failed',
      errorCode: text(payload, ['errorCode', 'code']) || 'payment_failed',
      errorMessage: text(payload, ['displayMessage', 'errorMessage', 'message', 'failureReason', 'reason']) || 'Yoco reported payment.failed',
      ...base,
    };
  }
  if (event.type === 'checkout.expired') {
    return {
      kind: 'update',
      status: 'abandoned',
      yocoStatus: 'expired',
      errorCode: 'expired',
      errorMessage: 'Checkout expired before payment',
      ...base,
    };
  }
  return { kind: 'ignore', type: typeof event.type === 'string' ? event.type : '' };
}

export function mergeFields(existing, incoming, source, now = new Date().toISOString()) {
  const current = existing || {};
  const status = incoming.status ? nextStatus(current.status, incoming.status) : (current.status || '');
  const detail = [incoming.yocoStatus, incoming.errorCode, incoming.errorMessage, incoming.eventId]
    .filter((value) => typeof value === 'string' && value)
    .join(' ');
  let history = appendHistory(current.history, `${now} ${source} ${status || 'note'}${detail ? ` ${detail}` : ''}`);
  if (
    Number.isInteger(current.amountInCents)
    && Number.isInteger(incoming.amountInCents)
    && current.amountInCents !== incoming.amountInCents
  ) {
    history = appendHistory(history, `${now} ${source} amount_mismatch recorded=${current.amountInCents} reported=${incoming.amountInCents}`);
  }

  // A paid row keeps the provider status that proved it paid; a later
  // cancel or failure signal is noted in history only.
  const keepPaidProvider = current.status === 'succeeded' && incoming.status !== 'succeeded';
  const fields = compact({
    status,
    updatedAt: now,
    lastSource: source,
    history,
    yocoStatus: keepPaidProvider ? undefined : incoming.yocoStatus,
    errorCode: status === 'succeeded' ? '' : incoming.errorCode,
    errorMessage: status === 'succeeded' ? '' : (incoming.errorMessage ? String(incoming.errorMessage).slice(0, 500) : ''),
  });
  if (status === 'succeeded') {
    fields.errorCode = '';
    fields.errorMessage = '';
  }

  if (!current.checkoutId && isCheckoutId(incoming.checkoutId)) fields.checkoutId = incoming.checkoutId;
  if (!current.paymentId && isPaymentId(incoming.paymentId)) fields.paymentId = incoming.paymentId;
  if (!current.processingMode && incoming.processingMode) fields.processingMode = incoming.processingMode;
  if (!hasAmount(current.amountInCents) && Number.isInteger(incoming.amountInCents)) {
    fields.amountInCents = incoming.amountInCents;
  }
  if (!current.currency && incoming.currency) fields.currency = incoming.currency;
  return fields;
}

export async function recordCheckout(env, row) {
  const config = paymentsConfig(env);
  if (!config) return { ok: false, reason: 'not_configured' };
  if (!isAttemptId(row.attemptId)) return { ok: false, reason: 'invalid_attempt' };

  const history = `${row.attemptedAt} checkout ${row.status} ${row.checkoutId || row.errorCode || ''}`.trim();
  const record = {
    id: crypto.randomUUID(),
    tenant_id: config.tenantId,
    attempt_id: row.attemptId,
    checkout_id: row.checkoutId,
    payment_id: row.paymentId,
    amount_cents: row.amountInCents,
    currency: 'ZAR',
    status: row.status,
    provider: 'yoco',
    provider_status: row.yocoStatus,
    error_code: row.errorCode,
    error_message: row.errorMessage ? String(row.errorMessage).slice(0, 500) : '',
    processing_mode: row.processingMode,
    last_source: 'checkout',
    history,
    metadata: JSON.stringify({ source: 'greendegree.org' }),
    attempted_at: row.attemptedAt,
    updated_at: row.attemptedAt,
  };

  try {
    await insertRow(config.db, record);
    return { ok: true };
  } catch (err) {
    console.error('payments_write_failed', redact(err?.message || 'create failed'));
    return { ok: false, reason: 'write_failed' };
  }
}

export async function confirmAttempt(env, { attemptId, signal }) {
  const config = paymentsConfig(env);
  if (!config) return { status: 'unknown' };

  let existing;
  try {
    existing = await findRow(config, { attemptId });
  } catch (err) {
    console.error('payments_read_failed', redact(err?.message || 'read failed'));
    return { status: 'unknown' };
  }
  if (!existing) return { status: 'unknown' };

  let checkout = null;
  if (isCheckoutId(existing.fields.checkoutId)) {
    checkout = (await fetchCheckout(env, existing.fields.checkoutId)).checkout;
    // Yoco sometimes redirects a moment before the checkout flips to completed.
    if (signal === 'success' && checkout && checkout.status !== 'completed') {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      checkout = (await fetchCheckout(env, existing.fields.checkoutId)).checkout;
    }
  }

  const outcome = outcomeFromReturn(checkout, signal);
  if (!outcome.status && existing.fields.status === 'succeeded') {
    return { status: 'succeeded' };
  }
  const fields = mergeFields(existing.fields, outcome, 'return');
  try {
    const written = await patchRow(config.db, config.tenantId, existing.id, fields);
    // A webhook marked the row paid while we were waiting on Yoco.
    if (!written) return { status: 'succeeded' };
  } catch (err) {
    console.error('payments_write_failed', redact(err?.message || 'update failed'));
  }
  return { status: fields.status || existing.fields.status || 'unknown' };
}

export async function applyWebhook(env, event) {
  const summary = summariseWebhook(event);
  if (summary.kind !== 'update' && summary.kind !== 'refund') return { retry: false, ignored: true };

  const config = paymentsConfig(env);
  if (!config) return { retry: false };

  let existing;
  try {
    existing = await findRow(config, summary);
  } catch (err) {
    console.error('payments_read_failed', redact(err?.message || 'read failed'));
    return { retry: true };
  }

  if (summary.kind === 'refund') return applyRefund(env, config, existing, summary);

  if (!existing) {
    // Only money needs a row. A failure or expiry for an attempt we never
    // recorded changes no totals, and retrying cannot make the row appear.
    if (summary.status !== 'succeeded') {
      console.error('payments_webhook_unmatched', { type: event?.type, attemptId: summary.attemptId, checkoutId: summary.checkoutId });
      return { retry: false };
    }
    return insertFromWebhook(env, config, summary);
  }

  return mergeWebhook(config, existing, summary);
}

/**
 * payment.succeeded with no row: the insert at charge time failed. The row is
 * written only after GET /checkouts/{id} confirms the checkout is ours, is
 * completed, and matches the event's amount and mode. The unique indexes on
 * attempt_id and checkout_id mean a duplicate delivery racing this insert
 * fails, re-reads, and merges instead of adding a second row.
 */
async function insertFromWebhook(env, config, summary) {
  const logContext = { checkoutId: summary.checkoutId, paymentId: summary.paymentId, eventId: summary.eventId };
  if (!isCheckoutId(summary.checkoutId)) {
    console.error('payments_webhook_unrecorded', { ...logContext, reason: 'no_checkout_id' });
    return { retry: false };
  }

  const verdict = await checkoutVerdict(env, summary.checkoutId);
  if (verdict.kind === 'unavailable') return { retry: true };
  if (verdict.kind === 'foreign') {
    console.error('payments_webhook_unmatched', { ...logContext, reason: 'not_our_checkout' });
    return { retry: false };
  }
  const { checkout, attemptId } = verdict;
  // Yoco can report the payment a moment before the checkout flips.
  if (checkout.status !== 'completed') return { retry: true };

  const keyMode = readSecret(env?.YOCO_SECRET_KEY).mode;
  const modes = [summary.processingMode, checkout.processingMode, keyMode === 'live' || keyMode === 'test' ? keyMode : undefined]
    .filter(Boolean);
  const problem = (summary.attemptId && summary.attemptId !== attemptId && 'attempt_mismatch')
    || (!isPaymentId(summary.paymentId) && 'payment_id')
    || (summary.currency !== 'ZAR' && 'currency')
    || (!(Number.isInteger(summary.amountInCents) && summary.amountInCents > 0) && 'amount')
    || (checkout.amount !== summary.amountInCents && 'amount_mismatch')
    || (new Set(modes).size > 1 && 'mode_mismatch')
    || '';
  if (problem) {
    console.error('payments_webhook_unrecorded', {
      ...logContext,
      reason: problem,
      attemptId,
      amountInCents: summary.amountInCents ?? null,
      checkoutAmount: checkout.amount ?? null,
      modes,
    });
    return { retry: false };
  }

  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    tenant_id: config.tenantId,
    attempt_id: attemptId,
    checkout_id: summary.checkoutId,
    payment_id: summary.paymentId,
    amount_cents: summary.amountInCents,
    currency: 'ZAR',
    status: 'succeeded',
    provider: 'yoco',
    provider_status: 'completed',
    error_code: '',
    error_message: '',
    processing_mode: modes[0],
    last_source: 'webhook',
    history: `${now} webhook succeeded completed recovered_insert ${summary.eventId}`.trim(),
    metadata: JSON.stringify({ source: 'greendegree.org', recoveredFrom: 'webhook' }),
    attempted_at: now,
    updated_at: now,
  };

  try {
    await insertRow(config.db, record);
    console.error('payments_row_recovered', { attemptId, checkoutId: summary.checkoutId });
    return { retry: false, status: 'succeeded', inserted: true };
  } catch (err) {
    console.error('payments_write_failed', redact(err?.message || 'insert failed'));
  }

  // Most likely a concurrent delivery inserted it first. Merge into that row.
  try {
    const existing = await findRow(config, { attemptId, checkoutId: summary.checkoutId });
    if (existing) return mergeWebhook(config, existing, { ...summary, attemptId });
  } catch (err) {
    console.error('payments_read_failed', redact(err?.message || 'read failed'));
  }
  return { retry: true };
}

/**
 * Is this checkout one of ours? Yoco sends events for every payment on the
 * account, and turns a webhook off after 5 days of failures, so only a real
 * outage (network, 5xx, or our key being refused) asks Yoco to retry.
 */
async function checkoutVerdict(env, checkoutId) {
  const { httpStatus, checkout } = await fetchCheckout(env, checkoutId);
  if (checkout) {
    const attemptId = ourAttemptId(checkout);
    return attemptId ? { kind: 'ours', checkout, attemptId } : { kind: 'foreign' };
  }
  if (httpStatus === 404) return { kind: 'foreign' };
  return { kind: 'unavailable' };
}

/** The attempt id a checkout carries, only if it is ours (source greendegree.org). Else ''. */
export function ourAttemptId(checkout) {
  const metadata = checkout?.metadata && typeof checkout.metadata === 'object' ? checkout.metadata : {};
  if (metadata.source !== 'greendegree.org') return '';
  if (isAttemptId(metadata.attemptId)) return metadata.attemptId;
  return isAttemptId(checkout.externalId) ? checkout.externalId : '';
}

/**
 * refund.succeeded: one row per refund id in payment_refunds (unique key), and
 * refunded_cents recomputed from that table, in one D1 batch (a transaction).
 * Redelivery inserts nothing; concurrent refunds each see the full sum.
 * Only a succeeded row takes a refund. Anything that could be ours and isn't
 * recorded yet is retried, because a lost refund overstates income.
 * refund.failed moves no money and is a history note only.
 */
async function applyRefund(env, config, existing, summary) {
  const logContext = { attemptId: summary.attemptId, checkoutId: summary.checkoutId, refundId: summary.refundId, eventId: summary.eventId };

  if (!summary.succeeded) {
    if (existing && !(summary.eventId && existing.fields.history.includes(summary.eventId))) {
      const now = new Date().toISOString();
      const line = `${now} webhook refund_failed ${summary.refundId} ${summary.failureReason} ${summary.eventId}`.replace(/\s+/g, ' ').trim();
      try {
        await config.db.prepare('UPDATE payment_attempts SET history = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
          .bind(appendHistory(existing.fields.history, line), now, existing.id, config.tenantId).run();
      } catch (err) {
        console.error('payments_write_failed', redact(err?.message || 'update failed'));
      }
    }
    return { retry: false };
  }

  if (!existing) {
    if (!summary.attemptId && !summary.checkoutId) {
      console.error('payments_refund_unmatched', { ...logContext, reason: 'no_ids' });
      return { retry: false };
    }
    if (summary.checkoutId) {
      const verdict = await checkoutVerdict(env, summary.checkoutId);
      if (verdict.kind === 'foreign') {
        console.error('payments_refund_unmatched', { ...logContext, reason: 'not_our_checkout' });
        return { retry: false };
      }
    }
    // Ours (or can't tell yet), and its payment row isn't here: retry.
    console.error('payments_refund_waiting', { ...logContext, reason: 'no_row' });
    return { retry: true };
  }

  if (existing.fields.status !== 'succeeded') {
    console.error('payments_refund_waiting', { ...logContext, reason: `row_${existing.fields.status || 'unknown'}` });
    return { retry: true };
  }

  if (!summary.refundId || !Number.isInteger(summary.amountInCents)) {
    console.error('payments_refund_unrecorded', { ...logContext, reason: 'refund_id_or_amount', amountInCents: summary.amountInCents ?? null });
    return { retry: false };
  }

  const now = new Date().toISOString();
  const attemptId = existing.fields.attemptId;
  let results;
  try {
    results = await config.db.batch([
      config.db.prepare(
        `INSERT INTO payment_refunds (id, tenant_id, refund_id, attempt_id, checkout_id, amount_cents, refundable_cents, event_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, refund_id) DO NOTHING`,
      ).bind(
        crypto.randomUUID(),
        config.tenantId,
        summary.refundId,
        attemptId,
        sqlNull(existing.fields.checkoutId),
        summary.amountInCents,
        Number.isInteger(summary.refundableAmount) ? summary.refundableAmount : null,
        sqlNull(summary.eventId),
        now,
      ),
      config.db.prepare(
        `UPDATE payment_attempts
            SET refunded_cents = MIN(amount_cents, (SELECT COALESCE(SUM(amount_cents), 0) FROM payment_refunds WHERE tenant_id = ? AND attempt_id = ?)),
                updated_at = ?, last_source = 'webhook'
          WHERE id = ? AND tenant_id = ? AND status = 'succeeded'`,
      ).bind(config.tenantId, attemptId, now, existing.id, config.tenantId),
    ]);
  } catch (err) {
    // Also lands here if migration 0002 hasn't run: Yoco retries for ~28h.
    console.error('payments_refund_write_failed', redact(err?.message || 'batch failed'));
    return { retry: true };
  }

  const duplicate = results?.[0]?.meta?.changes === 0;
  // Yoco doesn't say whether amount is this refund or a running total
  // (docs/yoco-behaviour.md). Log the raw numbers so the first real refund
  // can be checked against the Yoco dashboard.
  if (!duplicate) {
    console.log('payments_refund_recorded', {
      ...logContext,
      amountInCents: summary.amountInCents,
      refundableAmount: summary.refundableAmount,
      paidCents: existing.fields.amountInCents,
    });
  }
  return { retry: false, duplicate };
}

async function mergeWebhook(config, existing, summary) {
  if (summary.eventId && typeof existing.fields.history === 'string' && existing.fields.history.includes(summary.eventId)) {
    return { retry: false, duplicate: true, status: existing.fields.status || '' };
  }

  const fields = mergeFields(existing.fields, summary, 'webhook');
  let written;
  try {
    written = await patchRow(config.db, config.tenantId, existing.id, fields);
  } catch (err) {
    console.error('payments_write_failed', redact(err?.message || 'update failed'));
    return { retry: true };
  }
  return { retry: false, status: written ? fields.status : 'succeeded' };
}

function firstTrimmed(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function text(obj, keys) {
  for (const key of keys) {
    if (typeof obj?.[key] === 'string' && obj[key].trim()) return redact(obj[key]).trim().slice(0, 500);
  }
  return '';
}

function compact(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    out[key] = value;
  }
  return out;
}

function hasAmount(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function appendHistory(existing, line) {
  const next = existing ? `${existing}\n${line}` : line;
  return next.length > 8000 ? next.slice(next.length - 8000) : next;
}

function sqlNull(value) {
  if (value === undefined || value === null || value === '') return null;
  return value;
}

async function insertRow(db, record) {
  await db.prepare(`INSERT INTO payment_attempts (
      id, tenant_id, attempt_id, checkout_id, payment_id, amount_cents, currency,
      status, provider, provider_status, error_code, error_message, processing_mode,
      last_source, history, metadata, attempted_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    record.id,
    record.tenant_id,
    record.attempt_id,
    sqlNull(record.checkout_id),
    sqlNull(record.payment_id),
    record.amount_cents,
    record.currency,
    record.status,
    record.provider,
    sqlNull(record.provider_status),
    sqlNull(record.error_code),
    sqlNull(record.error_message),
    sqlNull(record.processing_mode),
    record.last_source,
    record.history || '',
    record.metadata,
    record.attempted_at,
    record.updated_at,
  ).run();
}

/**
 * Returns false when the guard skipped the write. Any patch that is not itself
 * a success only applies while the row is not yet succeeded, so a read made
 * before a concurrent payment.succeeded can never write a stale status over it.
 */
async function patchRow(db, tenantId, rowId, fields) {
  if (!isAttemptId(rowId)) throw new Error('unexpected record id');
  const patch = toDbPatch(fields);
  const columns = Object.keys(patch);
  if (!columns.length) return true;
  const assignments = columns.map((column) => `${column} = ?`).join(', ');
  const guard = patch.status === 'succeeded' ? '' : " AND status != 'succeeded'";
  const result = await db.prepare(
    `UPDATE payment_attempts SET ${assignments} WHERE id = ? AND tenant_id = ?${guard}`,
  ).bind(...columns.map((column) => patch[column]), rowId, tenantId).run();
  return !guard || result?.meta?.changes !== 0;
}

async function findRow(config, query) {
  const lookup = attemptLookup({ tenantId: config.tenantId, attemptId: query.attemptId, checkoutId: query.checkoutId });
  if (!lookup) return null;
  const row = await config.db.prepare(lookup.sql).bind(...lookup.binds).first();
  if (!row?.id) return null;
  return { id: row.id, fields: fromDb(row) };
}

export function fromDb(row) {
  return {
    attemptId: row.attempt_id,
    checkoutId: row.checkout_id || '',
    paymentId: row.payment_id || '',
    amountInCents: row.amount_cents,
    currency: row.currency || '',
    status: row.status || '',
    yocoStatus: row.provider_status || '',
    errorCode: row.error_code || '',
    errorMessage: row.error_message || '',
    processingMode: row.processing_mode || '',
    history: row.history || '',
  };
}

export function toDbPatch(fields) {
  const map = {
    status: 'status',
    updatedAt: 'updated_at',
    lastSource: 'last_source',
    history: 'history',
    yocoStatus: 'provider_status',
    errorCode: 'error_code',
    errorMessage: 'error_message',
    checkoutId: 'checkout_id',
    paymentId: 'payment_id',
    processingMode: 'processing_mode',
    amountInCents: 'amount_cents',
    currency: 'currency',
  };
  const out = {};
  for (const [from, to] of Object.entries(map)) {
    if (fields[from] === undefined || fields[from] === null) continue;
    if (fields[from] === '' && from !== 'errorCode' && from !== 'errorMessage') continue;
    out[to] = fields[from];
  }
  return out;
}

/**
 * Returns { httpStatus, checkout }. httpStatus 0 means no key or no answer.
 * timeoutMs (optional) aborts a slow answer; it then counts as no answer.
 */
export async function fetchCheckout(env, checkoutId, { timeoutMs } = {}) {
  const key = typeof env?.YOCO_SECRET_KEY === 'string' ? env.YOCO_SECRET_KEY.trim() : '';
  if (!key || !isCheckoutId(checkoutId)) return { httpStatus: 0, checkout: null };
  try {
    const init = { headers: { Authorization: `Bearer ${key}` } };
    if (timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
    const response = await fetch(`https://payments.yoco.com/api/checkouts/${checkoutId}`, init);
    const text = await response.text();
    if (!response.ok) {
      console.error('Yoco checkout lookup failed', { httpStatus: response.status, checkoutId });
      return { httpStatus: response.status, checkout: null };
    }
    const checkout = JSON.parse(text);
    return { httpStatus: response.status, checkout: checkout && typeof checkout === 'object' ? checkout : null };
  } catch (err) {
    console.error('Yoco checkout lookup failed', redact(err?.message || 'network'));
    return { httpStatus: 0, checkout: null };
  }
}
