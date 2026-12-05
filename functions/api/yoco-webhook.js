import { MAX_WEBHOOK_BYTES, readWebhookSecret, verifyYocoWebhook } from '../../lib/yoco.js';
import { applyWebhook } from '../../lib/payment-ledger.js';
import { notifyDonation } from '../../lib/donation-notify.js';

/** Authoritative Yoco events. Register this URL in the Yoco app and set YOCO_WEBHOOK_SECRET. */
export async function onRequestPost(context) {
  const secret = readWebhookSecret(context.env?.YOCO_WEBHOOK_SECRET);
  if (!secret.ok) {
    console.error('Yoco webhook: YOCO_WEBHOOK_SECRET is not set');
    return new Response(null, { status: 503 });
  }

  const raw = await context.request.text();
  if (raw.length > MAX_WEBHOOK_BYTES) return new Response(null, { status: 413 });

  const verified = await verifyYocoWebhook(raw, context.request.headers, secret.bytes, Date.now());
  if (!verified.ok) {
    console.error('Yoco webhook rejected', { reason: verified.reason });
    return new Response(null, { status: 401 });
  }

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return new Response(null, { status: 400 });
  }

  const result = await applyWebhook(context.env, event);
  if (result.retry) return new Response(null, { status: 503 });
  if (event?.type === 'payment.succeeded' && result.status === 'succeeded') notifyInBackground(context, event);
  return new Response(null, { status: 200 });
}

/**
 * Email donations@ (lib/donation-notify.js) after the ledger write. Runs in
 * waitUntil so Yoco gets its 200 straight away; a failure is logged there
 * and can never turn this webhook into an error.
 */
function notifyInBackground(context, event) {
  const job = notifyDonation(context.env, event).catch((err) => {
    console.error('donation_notify_failed', { cause: 'exception', error: String(err?.name || 'Error') });
  });
  if (typeof context.waitUntil === 'function') context.waitUntil(job);
}
