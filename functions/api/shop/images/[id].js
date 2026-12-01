import { readSession, canAct } from '../../../../lib/admin-auth.js';
import { isPubliclyListed } from '../../../../lib/shop.js';
import { imageRecord } from '../../../../lib/shop-store.js';

export async function onRequestGet(context) {
  const row = await imageRecord(context.env, context.params.id);
  if (!row) return new Response(null, { status: 404 });

  const listed = isPubliclyListed({
    status: row.status,
    sold_at: row.sold_at,
    reserved_until: row.reserved_until,
  }, Date.now());
  if (!listed) {
    const session = await readSession(context.request, context.env);
    if (!canAct(session, 'products.read')) return new Response(null, { status: 404 });
  }

  const bucket = context.env?.PRODUCT_IMAGES;
  if (!bucket || typeof bucket.get !== 'function') return new Response(null, { status: 404 });
  const object = await bucket.get(row.r2_key);
  if (!object) return new Response(null, { status: 404 });
  return new Response(object.body, {
    headers: {
      'Content-Type': 'image/webp',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': listed ? 'public, max-age=86400' : 'private, no-store',
    },
  });
}
