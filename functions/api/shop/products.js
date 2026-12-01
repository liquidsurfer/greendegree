import { json } from '../../../lib/yoco.js';
import { listPublic } from '../../../lib/shop-store.js';

export async function onRequestGet(context) {
  const result = await listPublic(context.env);
  if (!result.ok) return json({ error: 'Shop storage is not configured' }, 503);
  return json({ products: result.products });
}
