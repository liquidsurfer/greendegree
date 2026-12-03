/**
 * One D1 row per payment attempt, in table payment_attempts.
 *
 * Pages Functions use the `DB` binding. If it is missing, writes are skipped
 * and checkout still proceeds. PAYMENTS_TENANT_ID defaults to "greendegree"
 * so later clients can share the table.
 *
 * status: created | succeeded | failed | cancelled | abandoned
 */

import { isAttemptId, isCheckoutId, isPaymentId, redact } from './yoco.js';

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
    checkout = await fetchCheckout(env, existing.fields.checkoutId);
    // Yoco sometimes redirects a moment before the checkout flips to completed.
    if (signal === 'success' && checkout && checkout.status !== 'completed') {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      checkout = await fetchCheckout(env, existing.fields.checkoutId);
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
  if (summary.kind !== 'update') return { retry: false, ignored: true };

  const config = paymentsConfig(env);
  if (!config) return { retry: false };

  let existing;
  try {
    existing = await findRow(config, summary);
  } catch (err) {
    console.error('payments_read_failed', redact(err?.message || 'read failed'));
    return { retry: true };
  }

  if (!existing) {
    console.error('payments_webhook_unmatched', { type: event?.type, attemptId: summary.attemptId, checkoutId: summary.checkoutId });
    return { retry: Boolean(summary.attemptId) };
  }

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

function appendHistory(existing, line) {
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

function fromDb(row) {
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

function toDbPatch(fields) {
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

async function fetchCheckout(env, checkoutId) {
  const key = typeof env?.YOCO_SECRET_KEY === 'string' ? env.YOCO_SECRET_KEY.trim() : '';
  if (!key || !isCheckoutId(checkoutId)) return null;
  try {
    const response = await fetch(`https://payments.yoco.com/api/checkouts/${checkoutId}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const text = await response.text();
    if (!response.ok) {
      console.error('Yoco checkout lookup failed', { httpStatus: response.status, checkoutId });
      return null;
    }
    return JSON.parse(text);
  } catch (err) {
    console.error('Yoco checkout lookup failed', redact(err?.message || 'network'));
    return null;
  }
}
