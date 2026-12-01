import { json } from '../../../../lib/yoco.js';
import { requireCap, readJsonBody } from '../../../../lib/admin-gate.js';
import { applyTransition } from '../../../../lib/shop-store.js';

export async function onRequestPost(context) {
  const gate = await requireCap(context, 'dispatch.fulfill');
  if (gate.response) return gate.response;
  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);
  const action = body.data.action;
  if (action !== 'delivered' && action !== 'collected') return json({ error: 'Not allowed' }, 403);
  const result = await applyTransition(context.env, gate.config, gate.session, context.params.id, action);
  if (!result.ok) return json({ error: result.error }, result.status);
  if (gate.session.role === 'maker') return json({ ok: true, stop: result.stop });
  return json({ ok: true, order: result.order });
}
