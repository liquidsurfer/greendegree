import {
  CHECKOUT_URL,
  json,
  readResponseJson,
  readSecret,
  redact,
  yocoErrorFields,
  yocoRedirectUrl,
} from '../../../lib/yoco.js';
import { paymentsConfig, recordCheckout } from '../../../lib/payment-ledger.js';
import { originOrResponse, readJsonBody } from '../../../lib/admin-gate.js';
import { abandonCheckout, createCheckout } from '../../../lib/shop-store.js';
import { CHECKOUT_LIMIT, RATE_WINDOW_MS, clientAddress, consumeRate, rateSubject } from '../../../lib/rate-limit.js';

/** One-of-a-kind checkout. The amount is the stored price plus the server-side delivery fee. */
export async function onRequestPost(context) {
  const origin = originOrResponse(context.request);
  if (!origin.ok) return origin.response;

  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);

  const secret = readSecret(context.env?.YOCO_SECRET_KEY);
  if (!secret.ok) {
    console.error('Shop checkout: YOCO_SECRET_KEY is not usable', { reason: secret.reason });
    return json({ error: 'Payments are temporarily unavailable' }, 503);
  }

  const config = paymentsConfig(context.env);
  if (!config) return json({ error: 'Shop storage is not configured' }, 503);
  const limited = await consumeRate(
    config.db,
    config.tenantId,
    'checkout',
    await rateSubject('checkout', clientAddress(context.request)),
    { limit: CHECKOUT_LIMIT, windowMs: RATE_WINDOW_MS },
  );
  if (limited.limited) return json({ error: 'Too many checkout attempts. Try again in a few minutes.' }, 429);

  const created = await createCheckout(context.env, body.data, {
    createYoco: (spec) => createYoco(origin.origin, secret, spec),
  });
  if (!created.ok) return json({ error: created.error }, created.status);

  const recorded = await recordCheckout(context.env, {
    attemptId: created.attemptId,
    checkoutId: created.checkoutId,
    amountInCents: created.amountInCents,
    attemptedAt: new Date().toISOString(),
    status: 'created',
    yocoStatus: 'created',
    processingMode: created.processingMode,
    metadata: {
      source: 'shop',
      orderId: created.orderId,
      productId: created.productId,
      kind: 'catalog',
    },
  });
  if (!recorded.ok) {
    console.error('Shop checkout: payment attempt was not recorded');
    await abandonCheckout(context.env, created.orderId);
    return json({ error: 'Payments are temporarily unavailable' }, 503);
  }

  return json({ redirectUrl: created.redirectUrl }, 200);
}

async function createYoco(origin, secret, { amountInCents, attemptId, orderId }) {
  const checkoutBody = {
    amount: amountInCents,
    currency: 'ZAR',
    successUrl: `${origin}/shop/order?result=success&attempt=${attemptId}`,
    cancelUrl: `${origin}/shop/order?result=cancel&attempt=${attemptId}`,
    failureUrl: `${origin}/shop/order?result=failure&attempt=${attemptId}`,
    externalId: attemptId,
    metadata: { attemptId, orderId, source: 'shop' },
    // Yoco accepts expiresAt only from 30 minutes to 70 days out
    // (developer.yoco.com/guides/online-payments/expiring-a-checkout).
    // The piece is held for 15 minutes, so a matching expiry is not a valid
    // field value. A payment after the hold is handled in fulfillLoaded.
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
    console.error('Shop checkout: network error', redact(err?.message || 'unknown'));
    return null;
  }

  let parsed;
  try {
    parsed = await readResponseJson(yocoRes);
  } catch (err) {
    console.error('Shop checkout: could not read response', redact(err?.message || 'unknown'));
    return null;
  }

  if (!yocoRes.ok || !parsed.data) {
    const info = yocoErrorFields(parsed.data, yocoRes.status);
    console.error('Shop checkout: provider rejected the request', {
      httpStatus: yocoRes.status,
      keyMode: secret.mode,
      amountInCents,
      errorCode: info.errorCode,
    });
    return null;
  }

  const redirectUrl = yocoRedirectUrl(parsed.data.redirectUrl);
  const checkoutId = typeof parsed.data.id === 'string' && parsed.data.id.startsWith('ch_') ? parsed.data.id : '';
  const processingMode = parsed.data.processingMode === 'live' || parsed.data.processingMode === 'test'
    ? parsed.data.processingMode
    : secret.mode;
  if (!redirectUrl) {
    console.error('Shop checkout: missing or unexpected redirectUrl', { checkoutId, processingMode });
    return null;
  }
  return { redirectUrl, checkoutId, processingMode };
}
