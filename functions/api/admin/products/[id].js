import { json } from '../../../../lib/yoco.js';
import { requireCap, readJsonBody } from '../../../../lib/admin-gate.js';
import { updateProduct } from '../../../../lib/shop-store.js';
import { parseRands, validDescription, validTitle } from '../../../../lib/shop.js';

const ACTIONS = new Set(['hide', 'publish', 'sold', '']);

export async function onRequestPatch(context) {
  const gate = await requireCap(context, 'products.write');
  if (gate.response) return gate.response;
  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);
  const title = validTitle(body.data.title);
  const description = validDescription(body.data.description);
  const priceCents = parseRands(body.data.price);
  const action = body.data.action || '';
  if (!title || description === null || !priceCents || !ACTIONS.has(action)) {
    return json({ error: 'Check the title, price, and description' }, 400);
  }
  const sort = Number.isInteger(body.data.sort) && body.data.sort >= 0 && body.data.sort <= 9999 ? body.data.sort : 0;
  const result = await updateProduct(gate.config, context.params.id, {
    title, description, priceCents, action, sort,
  });
  if (!result.ok) return json({ error: result.error }, result.status);
  return json({ ok: true, status: result.status });
}
