import { json } from '../../../../lib/yoco.js';
import { publicBySlug } from '../../../../lib/shop-store.js';

export async function onRequestGet(context) {
  const result = await publicBySlug(context.env, context.params.slug);
  if (!result.ok) return json({ error: 'Shop storage is not configured' }, 503);
  if (!result.product) return json({ error: 'This piece is not available' }, 404);
  return json({ product: result.product });
}
