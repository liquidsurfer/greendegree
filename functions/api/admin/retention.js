import { json } from '../../../lib/yoco.js';
import { requireCap } from '../../../lib/admin-gate.js';
import { purgeExpiredCustomerDetails } from '../../../lib/shop-store.js';

/** Owner-triggered cleanup. The same purge also runs when orders are listed and when checkout starts. */
export async function onRequestPost(context) {
  const gate = await requireCap(context, 'orders.read');
  if (gate.response) return gate.response;
  const result = await purgeExpiredCustomerDetails(gate.config);
  return json({ ok: true, purged: result.purged });
}
