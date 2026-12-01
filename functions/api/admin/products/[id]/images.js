import { json } from '../../../../../lib/yoco.js';
import { requireCap } from '../../../../../lib/admin-gate.js';
import { addImage, findProduct } from '../../../../../lib/shop-store.js';
import { isUuid, isWebp } from '../../../../../lib/shop.js';

export async function onRequestPost(context) {
  const gate = await requireCap(context, 'products.write');
  if (gate.response) return gate.response;
  const productId = context.params.id;
  if (!isUuid(productId)) return json({ error: 'Piece not found' }, 404);
  const length = Number(context.request.headers.get('content-length') || 0);
  if (length > 300_000) return json({ error: 'That photo is too large' }, 413);

  let form;
  try {
    form = await context.request.formData();
  } catch {
    return json({ error: 'Upload a WebP photo' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') return json({ error: 'Choose a photo' }, 400);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isWebp(bytes)) return json({ error: 'Photo must be a WebP under 220KB. The page shrinks it before upload.' }, 400);

  const product = await findProduct(gate.config, productId);
  if (!product) return json({ error: 'Piece not found' }, 404);
  const bucket = context.env?.PRODUCT_IMAGES;
  if (!bucket || typeof bucket.put !== 'function') return json({ error: 'Photo storage is not configured' }, 503);
  const imageId = crypto.randomUUID();
  const key = `${gate.config.tenantId}/${productId}/${imageId}.webp`;
  await bucket.put(key, bytes, { httpMetadata: { contentType: 'image/webp' } });
  const saved = await addImage(gate.config, productId, key);
  if (!saved.ok) {
    await bucket.delete?.(key);
    return json({ error: saved.error }, saved.status);
  }
  return json({ image: { id: saved.id, url: saved.url } }, 201);
}
