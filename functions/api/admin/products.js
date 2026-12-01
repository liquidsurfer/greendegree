import { json } from '../../../lib/yoco.js';
import { requireCap, readJsonBody } from '../../../lib/admin-gate.js';
import { createProduct, listAdminProducts } from '../../../lib/shop-store.js';
import { parseRands, validDescription, validTitle } from '../../../lib/shop.js';

export async function onRequestGet(context) {
  const gate = await requireCap(context, 'products.read');
  if (gate.response) return gate.response;
  return json({ products: await listAdminProducts(gate.config) });
}

export async function onRequestPost(context) {
  const gate = await requireCap(context, 'products.write');
  if (gate.response) return gate.response;
  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);
  const title = validTitle(body.data.title);
  const description = validDescription(body.data.description);
  const priceCents = parseRands(body.data.price);
  if (!title) return json({ error: 'Add a title' }, 400);
  if (description === null) return json({ error: 'Keep the description under 2000 characters' }, 400);
  if (!priceCents) return json({ error: 'Enter a price in rands, at least R2' }, 400);
  const status = body.data.publish === false ? 'hidden' : 'available';
  const created = await createProduct(gate.config, { title, description, priceCents, status });
  return json({ product: created }, 201);
}
