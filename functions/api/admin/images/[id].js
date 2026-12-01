import { json } from '../../../../lib/yoco.js';
import { requireCap } from '../../../../lib/admin-gate.js';
import { removeImage } from '../../../../lib/shop-store.js';

export async function onRequestDelete(context) {
  const gate = await requireCap(context, 'products.write');
  if (gate.response) return gate.response;
  const row = await removeImage(gate.config, context.params.id);
  if (!row) return json({ error: 'Photo not found' }, 404);
  await context.env?.PRODUCT_IMAGES?.delete?.(row.r2_key);
  return json({ ok: true });
}
