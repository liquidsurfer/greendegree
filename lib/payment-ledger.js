/**
 * One Postgres row per payment attempt, in Supabase table payment_attempts.
 *
 * Server-side only: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
 * If either is missing, writes are skipped and checkout still proceeds.
 * PAYMENTS_TENANT_ID defaults to "greendegree" so later clients can share the table.
 *
 * status: created | succeeded | failed | cancelled | abandoned
 */

import { isAttemptId, isCheckoutId, isPaymentId, redact } from './yoco.js';

const STATUSES = new Set(['created', 'succeeded', 'failed', 'cancelled', 'abandoned']);

export function paymentsConfig(env) {
  const rawUrl = firstTrimmed(env?.SUPABASE_URL);
  const key = firstTrimmed(env?.SUPABASE_SERVICE_ROLE_KEY);
  if (!rawUrl || !key) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const tenantId = firstTrimmed(env?.PAYMENTS_TENANT_ID) || 'greendegree';
  if (!/^[\w.-]{1,64}$/.test(tenantId)) return null;
  return { origin: parsed.origin, key, tenantId };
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

/** PostgREST query. Unsafe ids are dropped so they never reach the filter. */
export function lookupQuery({ tenantId, attemptId, checkoutId }) {
  if (!/^[\w.-]{1,64}$/.test(tenantId || '')) return '';
  const attempt = isAttemptId(attemptId);
  const checkout = isCheckoutId(checkoutId);
  if (!attempt && !checkout) return '';
  const params = new URLSearchParams();
  params.set('select', 'id,attempt_id,checkout_id,payment_id,amount_cents,currency,status,provider_status,error_code,error_message,processing_mode,history');
  params.set('tenant_id', `eq.${tenantId}`);
  params.set('limit', '1');
  if (attempt && checkout) params.set('or', `(attempt_id.eq.${attemptId},checkout_id.eq.${checkoutId})`);
  else if (attempt) params.set('attempt_id', `eq.${attemptId}`);
  else params.set('checkout_id', `eq.${checkoutId}`);
  return params.toString();
}

export function outcomeFromReturn(checkout, signal) {
  if (checkout && (checkout.status === 'completed' || isPaymentId(checkout.paymentId))) {
    return {
      status: 'succeeded',
      yocoStatus: checkout.status || 'completed',
      paymentId: isPaymentId(checkout.paymentId) ? checkout.paymentId : '',
      errorCode: '',
      errorMessage: '',
    };
  }
  if (checkout && checkout.status === 'expired') {
    return {
      status: 'abandoned',
      yocoStatus: 'expired',
      errorCode: 'expired',
      errorMessage: 'Checkout expired before payment',
    };
  }
  if (signal === 'cancel') {
    return { status: 'cancelled', yocoStatus: checkout?.status || 'cancelled', errorCode: '', errorMessage: '' };
  }
  if (signal === 'failure') {
    return {
      status: 'failed',
      yocoStatus: checkout?.status || 'failed',
      errorCode: 'returned_failure',
      errorMessage: 'Donor returned from the Yoco failure page',
    };
  }
  return {
    status: '',
    yocoStatus: checkout?.status || '',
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

  const fields = compact({
    status,
    updatedAt: now,
    lastSource: source,
    history,
    yocoStatus: incoming.yocoStatus,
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

  const history = `${row.attemptedAt} checkout ${row.status} ${row.checkoutId || row.errorCode || ''}`.trim();
  const record = compact({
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
    attempted_at: row.attemptedAt,
    updated_at: row.attemptedAt,
    last_source: 'checkout',
    history,
    metadata: { source: 'greendegree.org' },
  });

  try {
    await insertRow(config, record);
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
    if (signal === 'success' && checkout && checkout.status !== 'completed' && !isPaymentId(checkout.paymentId)) {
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
    await patchRow(config, existing.id, fields);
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
  try {
    await patchRow(config, existing.id, fields);
  } catch (err) {
    console.error('payments_write_failed', redact(err?.message || 'update failed'));
    return { retry: true };
  }
  return { retry: false, status: fields.status };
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

async function insertRow(config, record) {
  const response = await supabaseFetch(config, '/rest/v1/payment_attempts', {
    method: 'POST',
    body: JSON.stringify(record),
  });
  if (!response.ok) throw new Error(await supabaseError(response));
}

async function patchRow(config, rowId, fields) {
  if (!isAttemptId(rowId)) throw new Error('unexpected record id');
  const params = new URLSearchParams({
    id: `eq.${rowId}`,
    tenant_id: `eq.${config.tenantId}`,
  });
  const response = await supabaseFetch(config, `/rest/v1/payment_attempts?${params}`, {
    method: 'PATCH',
    body: JSON.stringify(toDbPatch(fields)),
  });
  if (!response.ok) throw new Error(await supabaseError(response));
}

async function findRow(config, query) {
  const qs = lookupQuery({ tenantId: config.tenantId, attemptId: query.attemptId, checkoutId: query.checkoutId });
  if (!qs) return null;
  const response = await supabaseFetch(config, `/rest/v1/payment_attempts?${qs}`, { method: 'GET' });
  if (!response.ok) throw new Error(await supabaseError(response));
  const data = await response.json();
  const row = Array.isArray(data) ? data[0] : null;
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

async function supabaseFetch(config, pathAndQuery, init) {
  return fetch(`${config.origin}${pathAndQuery}`, {
    ...init,
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
  });
}

async function supabaseError(response) {
  let code = '';
  let message = '';
  try {
    const body = await response.json();
    code = body?.code || '';
    message = body?.message || body?.error || '';
  } catch {
    message = '';
  }
  return redact(`Supabase HTTP ${response.status} ${code} ${message}`.trim());
}
