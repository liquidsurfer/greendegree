import { json } from '../../../lib/yoco.js';
import { requireCap } from '../../../lib/admin-gate.js';
import { listPayments } from '../../../lib/shop-store.js';

export async function onRequestGet(context) {
  const gate = await requireCap(context, 'payments.read');
  if (gate.response) return gate.response;
  return json(await listPayments(gate.config));
}
