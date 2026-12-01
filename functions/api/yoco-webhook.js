import { MAX_WEBHOOK_BYTES, readWebhookSecret, verifyYocoWebhook } from '../../lib/yoco.js';
import { applyWebhook, summariseWebhook } from '../../lib/payment-ledger.js';
import { syncShopFromWebhook } from '../../lib/shop-store.js';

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
  const shop = await syncShopFromWebhook(context.env, summariseWebhook(event));
  if (shop.retry) return new Response(null, { status: 503 });
  return new Response(null, { status: 200 });
}
