import {
  CHECKOUT_URL,
  json,
  readResponseJson,
  readSecret,
  redact,
  requestOriginAllowed,
  yocoErrorFields,
  yocoRedirectUrl,
} from '../../lib/yoco.js';
import { recordCheckout } from '../../lib/payment-ledger.js';

const MIN_CENTS = 15_000;
const MAX_CENTS = 750_000;
// Yoco accepts 30 minutes to 70 days after it receives the request. 60 minutes
// leaves 30 minutes of margin for clock skew and latency (docs/yoco-behaviour.md, Expiry).
export const CHECKOUT_EXPIRY_MS = 60 * 60 * 1000;

export async function onRequestPost(context) {
  let body;
  try {
    body = await context.request.json();
  } catch {
    return json({ error: 'Invalid request body' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ error: 'Invalid request body' }, 400);
  }

  const { amountInCents } = body;

  if (!Number.isInteger(amountInCents)) {
    return json({ error: 'Missing amount' }, 400);
  }

  // R150–R7 500 (1–50 pencil cases). Yoco wants integer cents.
  if (amountInCents < MIN_CENTS || amountInCents > MAX_CENTS) {
    return json({ error: 'Amount out of range' }, 400);
  }

  const originCheck = requestOriginAllowed(context.request);
  if (!originCheck.ok) {
    console.error('Yoco checkout: rejected request origin');
    return json({ error: originCheck.reason === 'mismatch' ? 'Forbidden' : 'Invalid request body' }, originCheck.reason === 'mismatch' ? 403 : 400);
  }

  const secret = readSecret(context.env?.YOCO_SECRET_KEY);
  const attemptId = crypto.randomUUID();
  const attemptedAt = new Date().toISOString();
  const { origin } = originCheck;

  if (!secret.ok) {
    console.error('Yoco checkout: YOCO_SECRET_KEY is not usable', { reason: secret.reason });
    await recordCheckout(context.env, {
      attemptId,
      amountInCents,
      attemptedAt,
      status: 'failed',
      yocoStatus: 'not_configured',
      errorCode: secret.reason,
      errorMessage: 'YOCO_SECRET_KEY is missing, blank, or not a secret key',
      processingMode: 'unknown',
    });
    return json({ error: 'Payments are temporarily unavailable' }, 503);
  }

  if (secret.mode === 'test') {
    console.error('Yoco checkout: YOCO_SECRET_KEY is a test key. Real cards fail on the hosted page.');
  } else if (secret.mode === 'unknown') {
    console.error('Yoco checkout: YOCO_SECRET_KEY does not start with sk_live_ or sk_test_');
  }

  const checkoutBody = {
    amount: amountInCents,
    currency: 'ZAR',
    successUrl: `${origin}/donate?donated=true&attempt=${attemptId}`,
    cancelUrl: `${origin}/donate?cancelled=true&attempt=${attemptId}`,
    failureUrl: `${origin}/donate?failed=true&attempt=${attemptId}`,
    externalId: attemptId,
    // Whole-second UTC, the format of Yoco's own example (2026-11-13T10:00:00Z).
    expiresAt: new Date(Date.now() + CHECKOUT_EXPIRY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    metadata: {
      attemptId,
      source: 'greendegree.org',
    },
  };

  let yocoRes;
  try {
    yocoRes = await fetch(CHECKOUT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret.key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': attemptId,
      },
      body: JSON.stringify(checkoutBody),
    });
  } catch (err) {
    console.error('Yoco checkout: network error', redact(err?.message || 'unknown'));
    await recordCheckout(context.env, {
      attemptId,
      amountInCents,
      attemptedAt,
      status: 'failed',
      yocoStatus: 'network',
      errorCode: 'network',
      errorMessage: 'Could not reach Yoco',
      processingMode: secret.mode,
    });
    return json({ error: 'Payment provider error' }, 502);
  }

  let parsed;
  try {
    parsed = await readResponseJson(yocoRes);
  } catch (err) {
    console.error('Yoco checkout: could not read response', redact(err?.message || 'unknown'));
    await recordCheckout(context.env, failedRow({ attemptId, amountInCents, attemptedAt, secret, httpStatus: yocoRes.status, errorMessage: 'Could not read Yoco response' }));
    return json({ error: 'Payment provider error' }, 502);
  }

  if (!yocoRes.ok || !parsed.data) {
    const info = yocoErrorFields(parsed.data, yocoRes.status);
    if (!parsed.data) info.errorMessage = 'Yoco returned a non-JSON response';
    console.error('Yoco checkout: provider rejected the request', {
      httpStatus: yocoRes.status,
      keyMode: secret.mode,
      amountInCents,
      errorCode: info.errorCode,
      errorMessage: info.errorMessage,
    });
    await recordCheckout(context.env, {
      attemptId,
      amountInCents,
      attemptedAt,
      status: 'failed',
      processingMode: secret.mode,
      ...info,
    });
    return json({ error: 'Payment provider error' }, 502);
  }

  const redirectUrl = yocoRedirectUrl(parsed.data.redirectUrl);
  const checkoutId = typeof parsed.data.id === 'string' && parsed.data.id.startsWith('ch_') ? parsed.data.id : '';
  const processingMode = parsed.data.processingMode === 'live' || parsed.data.processingMode === 'test'
    ? parsed.data.processingMode
    : secret.mode;

  if (!redirectUrl) {
    console.error('Yoco checkout: missing or unexpected redirectUrl', {
      checkoutId,
      processingMode,
      status: parsed.data.status || null,
    });
    await recordCheckout(context.env, {
      attemptId,
      checkoutId,
      amountInCents,
      attemptedAt,
      status: 'failed',
      yocoStatus: typeof parsed.data.status === 'string' ? parsed.data.status : 'invalid_redirect',
      errorCode: 'invalid_redirect',
      errorMessage: 'Yoco did not return a hosted checkout URL',
      processingMode,
    });
    return json({ error: 'Payment provider error' }, 502);
  }

  console.log('Yoco checkout created', { attemptId, checkoutId, processingMode, amountInCents, currency: 'ZAR' });
  if (processingMode === 'test') {
    console.error('Yoco checkout is in test mode. Donors using real cards will see failures on the hosted page.');
  }

  await recordCheckout(context.env, {
    attemptId,
    checkoutId,
    amountInCents,
    attemptedAt,
    status: 'created',
    yocoStatus: typeof parsed.data.status === 'string' ? parsed.data.status : 'created',
    processingMode,
  });

  return json({ redirectUrl, attemptId }, 200);
}

function failedRow({ attemptId, amountInCents, attemptedAt, secret, httpStatus, errorMessage }) {
  return {
    attemptId,
    amountInCents,
    attemptedAt,
    status: 'failed',
    yocoStatus: `http_${httpStatus}`,
    errorCode: `http_${httpStatus}`,
    errorMessage,
    processingMode: secret.mode,
  };
}
