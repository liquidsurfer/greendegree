/**
 * D1 reads and writes for the shop. Decisions live in lib/shop.js so the
 * reservation, sold-window, and payment rules can be tested without a database.
 */

import { paymentsConfig } from './payment-ledger.js';
import { isCheckoutId, isPaymentId, redact } from './yoco.js';
import { comingFriday } from './delivery.js';
import { orderMessages, ownerAddress, refundDueMessage, sendMail } from './email.js';
import { dispatchPayload, presentDispatchStop } from './permissions.js';
import {
  PII_RETENTION_MS,
  claimPaid,
  claimRelease,
  isActivelyHeld,
  isPubliclyListed,
  isPurchasable,
  isUuid,
  presentPublicProduct,
  reservationUntil,
  slugify,
  sortForShop,
  transitionPlan,
  validateCheckout,
} from './shop.js';

const ORDER_COLUMNS = `id, tenant_id, order_number, kind, product_id, items, custom_spec, production_status,
  quote_cents, customer_name, customer_email, customer_phone, address_line, suburb, city, postal_code,
  delivery_method, delivery_zone, delivery_label, delivery_fee_cents, item_title, item_price_cents,
  total_cents, notes, status, attempt_id, yoco_checkout_id, yoco_payment_id, reserved_until,
  paid_at, dispatched_at, delivered_at, confirmation_sent_at, dispatched_email_at, created_at, updated_at`;

export async function listPublic(env, now = Date.now()) {
  const config = paymentsConfig(env);
  if (!config) return { ok: false, reason: 'not_configured' };
  const products = await allProducts(config);
  const images = await allImages(config);
  const listed = sortForShop(products.filter((product) => isPubliclyListed(product, now)), now);
  return {
    ok: true,
    products: listed.map((product) => presentPublicProduct(product, imagesFor(images, product.id), now)),
  };
}

export async function publicBySlug(env, slug, now = Date.now()) {
  const config = paymentsConfig(env);
  if (!config) return { ok: false, reason: 'not_configured' };
  const product = await productBySlug(config, slug);
  if (!product || !isPubliclyListed(product, now)) return { ok: true, product: null };
  const images = await imagesForProduct(config, product.id);
  return { ok: true, product: presentPublicProduct(product, images, now) };
}

export async function imageRecord(env, id) {
  const config = paymentsConfig(env);
  if (!config || !isUuid(id)) return null;
  const row = await config.db.prepare(
    `SELECT i.id, i.r2_key, i.product_id, p.status, p.sold_at, p.reserved_until, p.tenant_id
     FROM product_images i
     JOIN products p ON p.id = i.product_id AND p.tenant_id = i.tenant_id
     WHERE i.tenant_id = ? AND i.id = ? LIMIT 1`,
  ).bind(config.tenantId, id).first();
  return row || null;
}

export async function createCheckout(env, body, deps) {
  const config = paymentsConfig(env);
  if (!config) return { ok: false, status: 503, error: 'Shop storage is not configured' };
  const now = deps.now ?? Date.now();
  await purgeExpiredCustomerDetails(config, now);
  const product = await productBySlug(config, typeof body?.slug === 'string' ? body.slug : '');
  if (!product || !isPurchasable(product, now)) {
    return { ok: false, status: 409, error: 'This piece is no longer available' };
  }
  const validated = validateCheckout(body, product, now);
  if (!validated.ok) return { ok: false, status: 400, error: validated.error };

  const orderId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const nowIso = new Date(now).toISOString();
  const until = reservationUntil(now);
  const orderNumber = await unusedOrderNumber(config);
  const items = JSON.stringify([{
    productId: product.id,
    title: validated.itemTitle,
    priceCents: validated.itemPriceCents,
    qty: 1,
  }]);

  await config.db.prepare(
    `INSERT INTO orders (
      id, tenant_id, order_number, kind, product_id, items, customer_name, customer_email, customer_phone,
      address_line, suburb, city, postal_code, delivery_method, delivery_zone, delivery_label,
      delivery_fee_cents, item_title, item_price_cents, total_cents, notes, status, attempt_id,
      reserved_until, created_at, updated_at
    ) VALUES (?, ?, ?, 'catalog', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
  ).bind(
    orderId,
    config.tenantId,
    orderNumber,
    product.id,
    items,
    validated.customer.name,
    validated.customer.email,
    validated.customer.phone,
    validated.delivery.addressLine,
    validated.delivery.suburb,
    validated.delivery.city,
    validated.delivery.postalCode,
    validated.delivery.method,
    validated.delivery.zone,
    validated.delivery.label,
    validated.delivery.feeCents,
    validated.itemTitle,
    validated.itemPriceCents,
    validated.totalCents,
    validated.notes,
    attemptId,
    until,
    nowIso,
    nowIso,
  ).run();

  const reserved = await config.db.prepare(
    `UPDATE products
     SET status = 'reserved', reserved_until = ?, reserved_order_id = ?, updated_at = ?
     WHERE tenant_id = ? AND id = ?
       AND (
         status = 'available'
         OR (status = 'reserved' AND reserved_until IS NOT NULL AND reserved_until <= ?)
       )`,
  ).bind(until, orderId, nowIso, config.tenantId, product.id, nowIso).run();

  if (changes(reserved) !== 1) {
    await cancelOrder(config, orderId, nowIso);
    return { ok: false, status: 409, error: 'This piece is no longer available' };
  }

  await config.db.prepare(
    `UPDATE orders SET status = 'cancelled', updated_at = ?
     WHERE tenant_id = ? AND product_id = ? AND status = 'pending' AND id != ?`,
  ).bind(nowIso, config.tenantId, product.id, orderId).run();

  let checkout;
  try {
    checkout = await deps.createYoco({
      amountInCents: validated.totalCents,
      attemptId,
      orderId,
    });
  } catch (err) {
    console.error('shop_checkout_failed', redact(err?.message || 'yoco'));
    await releaseReservation(config, orderId, product.id, nowIso);
    return { ok: false, status: 502, error: 'Payment provider error' };
  }

  if (!checkout?.redirectUrl) {
    await releaseReservation(config, orderId, product.id, nowIso);
    return { ok: false, status: 502, error: 'Payment provider error' };
  }

  await config.db.prepare(
    `UPDATE orders SET yoco_checkout_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  ).bind(checkout.checkoutId || null, nowIso, orderId, config.tenantId).run();

  return {
    ok: true,
    redirectUrl: checkout.redirectUrl,
    attemptId,
    orderId,
    productId: product.id,
    amountInCents: validated.totalCents,
    checkoutId: checkout.checkoutId || '',
    processingMode: checkout.processingMode || 'unknown',
  };
}

export async function abandonCheckout(env, orderId) {
  const config = paymentsConfig(env);
  if (!config || !isUuid(orderId)) return;
  const order = await orderById(config, orderId);
  if (!order || order.status !== 'pending') return;
  await releaseReservation(config, order.id, order.product_id, new Date().toISOString());
}

export async function syncShopFromWebhook(env, eventSummary) {
  if (!eventSummary || eventSummary.kind !== 'update') return { retry: false, ignored: true };
  const config = paymentsConfig(env);
  if (!config) return { retry: true };
  try {
    const order = await orderByAttempt(config, eventSummary.attemptId, eventSummary.checkoutId);
    if (!isOrder(order)) return { retry: false, ignored: true };
    if (eventSummary.status === 'succeeded') {
      const result = await fulfillLoaded(env, config, order);
      return { retry: result.retry === true, status: result.status, duplicate: result.duplicate === true };
    }
    if (eventSummary.status === 'abandoned' || eventSummary.status === 'cancelled' || eventSummary.status === 'failed') {
      await releaseIfUnpaid(env, config, order);
    }
    return { retry: false, ignored: true };
  } catch (err) {
    const message = String(err?.message || '');
    if (/no such table/i.test(message)) return { retry: false, ignored: true };
    console.error('shop_sync_failed', redact(message));
    return { retry: true };
  }
}

export async function syncShopFromConfirm(env, { attemptId, signal, paymentStatus }) {
  const config = paymentsConfig(env);
  if (!config || !isUuid(attemptId)) return { status: paymentStatus || 'unknown' };
  try {
    const order = await orderByAttempt(config, attemptId, '');
    if (!isOrder(order)) return { status: paymentStatus || 'unknown' };
    if (signal === 'success' && paymentStatus === 'succeeded') {
      const result = await fulfillLoaded(env, config, order);
      return { status: result.status, orderNumber: order.order_number };
    }
    if (signal === 'cancel' || signal === 'failure') {
      await releaseIfUnpaid(env, config, order, paymentStatus || (signal === 'failure' ? 'failed' : 'cancelled'));
      return { status: signal === 'failure' ? 'failed' : 'cancelled', orderNumber: order.order_number };
    }
    return { status: paymentStatus || order.status, orderNumber: order.order_number };
  } catch (err) {
    console.error('shop_confirm_failed', redact(err?.message || 'confirm'));
    return { status: paymentStatus || 'unknown' };
  }
}

export async function listDispatch(config, session, now = Date.now()) {
  const orders = await allOrders(config);
  return dispatchPayload(session.role, orders, comingFriday(new Date(now)));
}

export async function listOrders(config) {
  await purgeExpiredCustomerDetails(config);
  const orders = await allOrders(config);
  return orders
    .filter((order) => order.kind !== 'custom')
    .map(presentOwnerOrder);
}

export async function listPayments(config) {
  const rows = await config.db.prepare(
    `SELECT status, amount_cents, attempted_at, attempt_id, checkout_id, error_code, metadata
     FROM payment_attempts WHERE tenant_id = ? ORDER BY attempted_at DESC LIMIT 80`,
  ).bind(config.tenantId).all();
  const attempts = rows?.results || [];
  const summary = { created: 0, succeeded: 0, failed: 0, cancelled: 0, abandoned: 0 };
  for (const row of attempts) {
    if (summary[row.status] !== undefined) summary[row.status] += 1;
  }
  const counts = await config.db.prepare(
    `SELECT status, COUNT(*) AS n FROM payment_attempts WHERE tenant_id = ? GROUP BY status`,
  ).bind(config.tenantId).all();
  for (const row of counts?.results || []) {
    if (summary[row.status] !== undefined) summary[row.status] = row.n;
  }
  return {
    summary,
    attempts: attempts.map((row) => ({
      attemptId: row.attempt_id,
      checkoutId: row.checkout_id || '',
      status: row.status,
      amountCents: row.amount_cents,
      at: row.attempted_at,
      errorCode: row.error_code || '',
      source: sourceOf(row.metadata),
    })),
  };
}

export async function listAdminProducts(config, now = Date.now()) {
  const products = await allProducts(config);
  const images = await allImages(config);
  return products
    .sort((a, b) => (a.sort || 0) - (b.sort || 0) || String(b.created_at).localeCompare(String(a.created_at)))
    .map((product) => ({
      id: product.id,
      slug: product.slug,
      title: product.title,
      description: product.description || '',
      priceCents: product.price_cents,
      status: isPurchasable(product, now) && product.status === 'reserved' ? 'available' : product.status,
      held: isActivelyHeld(product, now),
      soldAt: product.sold_at || '',
      reservedUntil: product.status === 'reserved' ? product.reserved_until || '' : '',
      sort: product.sort || 0,
      images: imagesFor(images, product.id).map((image) => ({ id: image.id, url: `/api/shop/images/${image.id}` })),
    }));
}

export async function createProduct(config, fields, now = Date.now()) {
  const id = crypto.randomUUID();
  const nowIso = new Date(now).toISOString();
  let slug = slugify(fields.title);
  const taken = await productBySlug(config, slug);
  if (taken) slug = `${slug}-${id.slice(0, 4)}`;
  await config.db.prepare(
    `INSERT INTO products (
      id, tenant_id, slug, title, description, price_cents, status, sort, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    config.tenantId,
    slug,
    fields.title,
    fields.description,
    fields.priceCents,
    fields.status,
    fields.sort || 0,
    nowIso,
    nowIso,
  ).run();
  return { id, slug };
}

export async function updateProduct(config, id, fields, now = Date.now()) {
  if (!isUuid(id)) return { ok: false, status: 404, error: 'Piece not found' };
  const product = await productById(config, id);
  if (!product) return { ok: false, status: 404, error: 'Piece not found' };
  const nowIso = new Date(now).toISOString();
  if (fields.action && isActivelyHeld(product, now)) {
    return { ok: false, status: 409, error: 'Someone is paying for this piece. Wait until the hold ends.' };
  }
  let status = product.status;
  let soldAt = product.sold_at;
  if (fields.action === 'hide') status = 'hidden';
  if (fields.action === 'publish') {
    if (product.status === 'sold') return { ok: false, status: 400, error: 'A sold piece stays sold' };
    status = 'available';
    soldAt = null;
  }
  if (fields.action === 'sold') {
    status = 'sold';
    soldAt = nowIso;
  }
  await config.db.prepare(
    `UPDATE products
     SET title = ?, description = ?, price_cents = ?, status = ?, sold_at = ?, sort = ?, updated_at = ?,
         reserved_until = CASE WHEN ? = 'sold' OR ? = 'hidden' OR ? = 'available' THEN NULL ELSE reserved_until END,
         reserved_order_id = CASE WHEN ? = 'sold' OR ? = 'hidden' OR ? = 'available' THEN NULL ELSE reserved_order_id END
     WHERE id = ? AND tenant_id = ?`,
  ).bind(
    fields.title,
    fields.description,
    fields.priceCents,
    status,
    soldAt,
    fields.sort ?? product.sort ?? 0,
    nowIso,
    status, status, status,
    status, status, status,
    id,
    config.tenantId,
  ).run();
  if (fields.action === 'sold' || fields.action === 'hide') {
    await config.db.prepare(
      `UPDATE orders SET status = 'cancelled', updated_at = ?
       WHERE tenant_id = ? AND product_id = ? AND status = 'pending'`,
    ).bind(nowIso, config.tenantId, id).run();
  }
  return { ok: true, id, status };
}

export async function findProduct(config, id) {
  if (!isUuid(id)) return null;
  return productById(config, id);
}

export async function addImage(config, productId, r2Key, now = Date.now()) {
  const id = crypto.randomUUID();
  const count = await config.db.prepare(
    `SELECT COUNT(*) AS n FROM product_images WHERE tenant_id = ? AND product_id = ?`,
  ).bind(config.tenantId, productId).first();
  if ((count?.n || 0) >= 6) return { ok: false, status: 400, error: 'Six photos is the limit' };
  await config.db.prepare(
    `INSERT INTO product_images (id, tenant_id, product_id, r2_key, sort_order, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(id, config.tenantId, productId, r2Key, count?.n || 0, new Date(now).toISOString()).run();
  return { ok: true, id, url: `/api/shop/images/${id}` };
}

export async function removeImage(config, id) {
  if (!isUuid(id)) return null;
  const row = await config.db.prepare(
    `SELECT id, r2_key, product_id FROM product_images WHERE tenant_id = ? AND id = ? LIMIT 1`,
  ).bind(config.tenantId, id).first();
  if (!row) return null;
  await config.db.prepare(`DELETE FROM product_images WHERE tenant_id = ? AND id = ?`).bind(config.tenantId, id).run();
  return row;
}

export async function findAdminUser(config, name) {
  return config.db.prepare(
    `SELECT id, name, role, password_hash, password_salt, password_iters
     FROM admin_users WHERE tenant_id = ? AND lower(name) = lower(?) LIMIT 1`,
  ).bind(config.tenantId, name).first();
}

export async function applyTransition(env, config, session, orderId, action, now = Date.now()) {
  if (!isUuid(orderId)) return { ok: false, status: 404, error: 'Order not found' };
  const order = await orderById(config, orderId);
  const plan = transitionPlan(session.role, order, action);
  if (!plan.ok) return plan;
  const nowIso = new Date(now).toISOString();
  const result = await config.db.prepare(
    `UPDATE orders SET status = ?, updated_at = ?,
       dispatched_at = CASE WHEN ? = 'dispatched' THEN ? ELSE dispatched_at END,
       delivered_at = CASE WHEN ? IN ('delivered', 'collected') THEN ? ELSE delivered_at END
     WHERE id = ? AND tenant_id = ? AND status = ?`,
  ).bind(
    plan.status,
    nowIso,
    plan.status,
    nowIso,
    plan.status,
    nowIso,
    order.id,
    config.tenantId,
    order.status,
  ).run();
  if (changes(result) !== 1) return { ok: false, status: 409, error: 'That order changed. Refresh and try again.' };

  if (plan.status === 'cancelled') {
    await config.db.prepare(
      `UPDATE products SET status = 'available', sold_at = NULL, reserved_until = NULL, reserved_order_id = NULL, updated_at = ?
       WHERE tenant_id = ? AND id = ? AND (reserved_order_id = ? OR status = 'sold')`,
    ).bind(nowIso, config.tenantId, order.product_id, order.id).run();
  }

  const fresh = { ...order, status: plan.status };
  if (plan.email === 'dispatched' && !order.dispatched_email_at) {
    const messages = orderMessages(fresh);
    const sent = await sendMail(env, messages.dispatched);
    if (sent.ok || sent.reason === 'not_configured') {
      await config.db.prepare(
        `UPDATE orders SET dispatched_email_at = ? WHERE id = ? AND tenant_id = ?`,
      ).bind(nowIso, order.id, config.tenantId).run();
    }
  }

  if (session.role === 'maker') {
    return { ok: true, stop: presentDispatchStop('maker', fresh) };
  }
  return { ok: true, order: presentOwnerOrder(fresh) };
}

async function fulfillLoaded(env, config, order) {
  const payment = await paymentByAttempt(config, order.attempt_id);
  const paymentView = payment
    ? {
      status: payment.status,
      amountInCents: payment.amount_cents,
      paymentId: isPaymentId(payment.payment_id) ? payment.payment_id : '',
    }
    : null;
  const claimed = claimPaid(order, paymentView, Date.now());
  const latePaid = order.status === 'cancelled'
    && paymentView?.status === 'succeeded'
    && Number.isInteger(paymentView.amountInCents)
    && paymentView.amountInCents === order.total_cents;
  if (!claimed.claimed && !latePaid) {
    if (order.status === 'cancelled' && paymentView?.status === 'succeeded') {
      console.error('shop_paid_after_release', order.order_number, 'amount_mismatch');
    }
    if (claimed.plan.action === 'already_done' && !order.confirmation_sent_at) {
      await sendConfirmation(env, config, order);
    }
    return { retry: false, status: claimed.order.status || order.status, duplicate: claimed.plan.action === 'already_done' };
  }
  const nowIso = claimed.claimed ? claimed.order.paid_at : new Date().toISOString();
  const paymentId = (claimed.claimed ? claimed.order.yoco_payment_id : paymentView.paymentId) || null;
  const sold = await claimPiece(config, order, nowIso);
  if (changes(sold) !== 1) {
    const fresh = await orderById(config, order.id);
    if (fresh && ['paid', 'dispatched', 'delivered', 'collected', 'refund_due'].includes(fresh.status)) {
      return { retry: false, status: fresh.status, duplicate: true };
    }
    await markRefundDue(env, config, { ...order, yoco_payment_id: paymentId || order.yoco_payment_id }, nowIso);
    return { retry: false, status: 'refund_due' };
  }
  const updated = await config.db.prepare(
    `UPDATE orders SET status = 'paid', paid_at = ?, yoco_payment_id = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND status IN ('pending', 'cancelled')`,
  ).bind(nowIso, paymentId, nowIso, order.id, config.tenantId).run();
  if (changes(updated) !== 1) {
    const fresh = await orderById(config, order.id);
    return { retry: false, status: fresh?.status || 'paid', duplicate: true };
  }
  await config.db.prepare(
    `UPDATE orders SET status = 'cancelled', updated_at = ?
     WHERE tenant_id = ? AND product_id = ? AND status = 'pending' AND id != ?`,
  ).bind(nowIso, config.tenantId, order.product_id, order.id).run();
  await sendConfirmation(env, config, { ...order, status: 'paid', paid_at: nowIso });
  return { retry: false, status: 'paid' };
}

async function claimPiece(config, order, nowIso) {
  return config.db.prepare(
    `UPDATE products
     SET status = 'sold', sold_at = ?, reserved_until = NULL, reserved_order_id = ?, updated_at = ?
     WHERE tenant_id = ? AND id = ?
       AND (
         status = 'available'
         OR (status = 'reserved' AND reserved_until IS NOT NULL AND reserved_until <= ?)
         OR reserved_order_id = ?
       )`,
  ).bind(nowIso, order.id, nowIso, config.tenantId, order.product_id, nowIso, order.id).run();
}

async function markRefundDue(env, config, order, nowIso) {
  const updated = await config.db.prepare(
    `UPDATE orders SET status = 'refund_due', updated_at = ?
     WHERE id = ? AND tenant_id = ? AND status IN ('pending', 'cancelled')`,
  ).bind(nowIso, order.id, config.tenantId).run();
  if (changes(updated) !== 1) return;
  console.error('shop_paid_after_release', order.order_number);
  const message = refundDueMessage(order);
  await sendMail(env, { ...message, to: ownerAddress(env) });
}

export async function purgeExpiredCustomerDetails(config, now = Date.now()) {
  const cutoff = new Date(now - PII_RETENTION_MS).toISOString();
  const nowIso = new Date(now).toISOString();
  try {
    const result = await config.db.prepare(
      `UPDATE orders
       SET customer_name = '', customer_email = '', customer_phone = '',
           address_line = '', suburb = '', city = '', postal_code = '', notes = '',
           pii_purged_at = ?, updated_at = ?
       WHERE tenant_id = ? AND status IN ('pending', 'cancelled')
         AND pii_purged_at IS NULL AND created_at <= ?`,
    ).bind(nowIso, nowIso, config.tenantId, cutoff).run();
    return { purged: changes(result) };
  } catch (err) {
    const message = String(err?.message || '');
    if (/no such (table|column)/i.test(message)) return { purged: 0, skipped: true };
    console.error('shop_pii_purge_failed', message.slice(0, 120));
    return { purged: 0 };
  }
}

async function sendConfirmation(env, config, order) {
  if (order.confirmation_sent_at) return;
  const messages = orderMessages(order);
  const owner = { ...messages.owner, to: ownerAddress(env) };
  const [customerSent, ownerSent] = await Promise.all([
    sendMail(env, messages.customer),
    sendMail(env, owner),
  ]);
  if (customerSent.ok || customerSent.reason === 'not_configured') {
    await config.db.prepare(
      `UPDATE orders SET confirmation_sent_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND confirmation_sent_at IS NULL`,
    ).bind(new Date().toISOString(), new Date().toISOString(), order.id, config.tenantId).run();
  }
  if (!ownerSent.ok && ownerSent.reason !== 'not_configured') {
    console.error('owner_email_failed', order.order_number);
  }
}

async function releaseIfUnpaid(env, config, order, paymentStatus) {
  const payment = paymentStatus ? { status: paymentStatus } : await paymentByAttempt(config, order.attempt_id);
  const released = claimRelease(order, payment?.status || paymentStatus || '');
  if (!released.released) return;
  const nowIso = new Date().toISOString();
  const updated = await config.db.prepare(
    `UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
  ).bind(nowIso, order.id, config.tenantId).run();
  if (changes(updated) === 1) await releaseReservation(config, order.id, order.product_id, nowIso);
}

async function releaseReservation(config, orderId, productId, nowIso) {
  await cancelOrder(config, orderId, nowIso);
  await config.db.prepare(
    `UPDATE products SET status = 'available', reserved_until = NULL, reserved_order_id = NULL, updated_at = ?
     WHERE tenant_id = ? AND id = ? AND reserved_order_id = ? AND status = 'reserved'`,
  ).bind(nowIso, config.tenantId, productId, orderId).run();
}

async function cancelOrder(config, orderId, nowIso) {
  await config.db.prepare(
    `UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
  ).bind(nowIso, orderId, config.tenantId).run();
}

async function unusedOrderNumber(config) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    let code = 'GD-';
    for (const byte of bytes) code += alphabet[byte % alphabet.length];
    const existing = await config.db.prepare(
      `SELECT id FROM orders WHERE tenant_id = ? AND order_number = ? LIMIT 1`,
    ).bind(config.tenantId, code).first();
    if (!existing) return code;
  }
  return `GD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

function presentOwnerOrder(order) {
  return {
    id: order.id,
    orderNumber: order.order_number,
    kind: order.kind,
    itemTitle: order.item_title,
    itemPriceCents: order.item_price_cents,
    deliveryFeeCents: order.delivery_fee_cents,
    totalCents: order.total_cents,
    deliveryLabel: order.delivery_label,
    deliveryMethod: order.delivery_method,
    deliveryZone: order.delivery_zone,
    customerName: order.customer_name,
    customerEmail: order.customer_email,
    customerPhone: order.customer_phone,
    addressLine: order.address_line,
    suburb: order.suburb,
    city: order.city,
    postalCode: order.postal_code,
    notes: order.notes || '',
    status: order.status,
    paidAt: order.paid_at || '',
    createdAt: order.created_at,
  };
}

function sourceOf(metadata) {
  try {
    const parsed = JSON.parse(metadata || '{}');
    return parsed.source === 'shop' ? 'shop' : 'donation';
  } catch {
    return 'donation';
  }
}

function isOrder(row) {
  return Boolean(row && typeof row.customer_email === 'string' && typeof row.total_cents === 'number' && row.order_number);
}

function changes(result) {
  return result?.meta?.changes ?? 0;
}

function imagesFor(images, productId) {
  return images.filter((image) => image.product_id === productId).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
}

async function allProducts(config) {
  const rows = await config.db.prepare(
    `SELECT * FROM products WHERE tenant_id = ?`,
  ).bind(config.tenantId).all();
  return rows?.results || [];
}

async function allImages(config) {
  const rows = await config.db.prepare(
    `SELECT id, product_id, r2_key, sort_order FROM product_images WHERE tenant_id = ?`,
  ).bind(config.tenantId).all();
  return rows?.results || [];
}

async function allOrders(config) {
  const rows = await config.db.prepare(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? ORDER BY created_at DESC`,
  ).bind(config.tenantId).all();
  return rows?.results || [];
}

async function productBySlug(config, slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return null;
  return config.db.prepare(`SELECT * FROM products WHERE tenant_id = ? AND slug = ? LIMIT 1`).bind(config.tenantId, slug).first();
}

async function productById(config, id) {
  return config.db.prepare(`SELECT * FROM products WHERE tenant_id = ? AND id = ? LIMIT 1`).bind(config.tenantId, id).first();
}

async function imagesForProduct(config, productId) {
  const rows = await config.db.prepare(
    `SELECT id, product_id, sort_order FROM product_images WHERE tenant_id = ? AND product_id = ? ORDER BY sort_order ASC`,
  ).bind(config.tenantId, productId).all();
  return rows?.results || [];
}

async function orderById(config, id) {
  return config.db.prepare(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? AND id = ? LIMIT 1`,
  ).bind(config.tenantId, id).first();
}

async function orderByAttempt(config, attemptId, checkoutId) {
  if (isUuid(attemptId) && isCheckoutId(checkoutId)) {
    return config.db.prepare(
      `SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? AND (attempt_id = ? OR yoco_checkout_id = ?) LIMIT 1`,
    ).bind(config.tenantId, attemptId, checkoutId).first();
  }
  if (isUuid(attemptId)) {
    return config.db.prepare(
      `SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? AND attempt_id = ? LIMIT 1`,
    ).bind(config.tenantId, attemptId).first();
  }
  if (isCheckoutId(checkoutId)) {
    return config.db.prepare(
      `SELECT ${ORDER_COLUMNS} FROM orders WHERE tenant_id = ? AND yoco_checkout_id = ? LIMIT 1`,
    ).bind(config.tenantId, checkoutId).first();
  }
  return null;
}

async function paymentByAttempt(config, attemptId) {
  if (!isUuid(attemptId)) return null;
  return config.db.prepare(
    `SELECT attempt_id, status, amount_cents, payment_id FROM payment_attempts WHERE tenant_id = ? AND attempt_id = ? LIMIT 1`,
  ).bind(config.tenantId, attemptId).first();
}
