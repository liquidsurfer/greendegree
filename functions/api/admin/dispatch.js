import { json } from '../../../lib/yoco.js';
import { requireCap } from '../../../lib/admin-gate.js';
import { listDispatch } from '../../../lib/shop-store.js';

export async function onRequestGet(context) {
  const gate = await requireCap(context, 'dispatch.read');
  if (gate.response) return gate.response;
  return json(await listDispatch(gate.config, gate.session));
}
