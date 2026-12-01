import { isAttemptId, json } from '../../../lib/yoco.js';
import { confirmAttempt } from '../../../lib/payment-ledger.js';
import { originOrResponse, readJsonBody } from '../../../lib/admin-gate.js';
import { syncShopFromConfirm } from '../../../lib/shop-store.js';

const SIGNALS = new Set(['success', 'failure', 'cancel']);

/** Buyer landed back from Yoco. Confirm the payment, then mark the piece sold once. */
export async function onRequestPost(context) {
  const origin = originOrResponse(context.request);
  if (!origin.ok) return origin.response;
  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);
  const attemptId = body.data.attemptId;
  const signal = body.data.signal;
  if (!isAttemptId(attemptId) || !SIGNALS.has(signal)) return json({ error: 'Invalid attempt' }, 400);

  const payment = await confirmAttempt(context.env, { attemptId, signal });
  const shop = await syncShopFromConfirm(context.env, { attemptId, signal, paymentStatus: payment.status });
  return json({
    ok: true,
    paymentStatus: payment.status,
    orderStatus: shop.status || payment.status,
    orderNumber: shop.orderNumber || '',
  });
}
