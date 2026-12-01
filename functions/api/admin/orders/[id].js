import { json } from '../../../../lib/yoco.js';
import { requireCap, readJsonBody } from '../../../../lib/admin-gate.js';
import { applyTransition } from '../../../../lib/shop-store.js';

const WRITE = {
  dispatched: 'orders.dispatch',
  delivered: 'orders.fulfill',
  collected: 'orders.fulfill',
  cancelled: 'orders.cancel',
};

export async function onRequestPost(context) {
  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);
  const capability = WRITE[body.data.action];
  if (!capability) {
    const gate = await requireCap(context, 'orders.read');
    if (gate.response) return gate.response;
    return json({ error: 'Unknown action' }, 400);
  }
  const gate = await requireCap(context, capability);
  if (gate.response) return gate.response;
  const result = await applyTransition(context.env, gate.config, gate.session, context.params.id, body.data.action);
  if (!result.ok) return json({ error: result.error }, result.status);
  return json({ ok: true, order: result.order });
}
