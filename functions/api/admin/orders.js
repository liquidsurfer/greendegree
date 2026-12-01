import { json } from '../../../lib/yoco.js';
import { requireCap } from '../../../lib/admin-gate.js';
import { listOrders } from '../../../lib/shop-store.js';

export async function onRequestGet(context) {
  const gate = await requireCap(context, 'orders.read');
  if (gate.response) return gate.response;
  return json({ orders: await listOrders(gate.config) });
}
