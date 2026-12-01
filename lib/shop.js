/**
 * Pure shop rules: what is listed, when a piece can be reserved, and when a
 * paid webhook may mark it sold. Database code lives in lib/shop-store.js.
 */

import { quoteDelivery, deliveryConfig } from './delivery.js';
import { can } from './permissions.js';

export const RESERVATION_MS = 15 * 60 * 1000;
export const SOLD_VISIBLE_MS = 14 * 24 * 60 * 60 * 1000;
export const PII_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MIN_CHARGE_CENTS = 200;
export const MAX_CHARGE_CENTS = 5_000_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_FULFILLMENT = new Set(['paid', 'dispatched', 'delivered', 'collected']);

export function reservationUntil(now) {
  return new Date(now + RESERVATION_MS).toISOString();
}

export function isPurchasable(product, now) {
  if (!product || product.kind === 'custom') return false;
  if (product.status === 'available') return true;
  if (product.status !== 'reserved') return false;
  const until = Date.parse(product.reserved_until || '');
  return Number.isFinite(until) && until <= now;
}

/** A checkout hold that has not expired. Hide, publish, and mark-sold wait. */
export function isActivelyHeld(product, now) {
  if (!product || product.status !== 'reserved') return false;
  const until = Date.parse(product.reserved_until || '');
  return Number.isFinite(until) && until > now;
}

/**
 * A paid webhook may take the piece when it is free, its hold has lapsed,
 * or this order still owns the reservation. An active hold for someone else
 * does not match.
 */
export function canClaimPiece(product, orderId, nowIso) {
  if (!product || !orderId) return false;
  if (product.status === 'available') return true;
  if (product.status === 'reserved' && product.reserved_until && product.reserved_until <= nowIso) return true;
  return product.reserved_order_id === orderId;
}

/** Cancelled and unpaid orders lose customer details after 30 days. */
export function shouldPurgeCustomerDetails(order, now) {
  if (!order || order.pii_purged_at) return false;
  if (order.status !== 'pending' && order.status !== 'cancelled') return false;
  const created = Date.parse(order.created_at || '');
  if (!Number.isFinite(created)) return false;
  return now - created >= PII_RETENTION_MS;
}

export function isSoldVisible(product, now) {
  if (!product || product.status !== 'sold' || !product.sold_at) return false;
  const soldAt = Date.parse(product.sold_at);
  if (!Number.isFinite(soldAt)) return false;
  const age = now - soldAt;
  return age >= 0 && age <= SOLD_VISIBLE_MS;
}

/** Available pieces, plus sold pieces for 14 days after sold_at. */
export function isPubliclyListed(product, now) {
  if (!product || product.status === 'hidden') return false;
  if (isPurchasable(product, now)) return true;
  if (product.status === 'reserved') return false;
  return isSoldVisible(product, now);
}

export function sortForShop(products, now) {
  return [...products].sort((a, b) => {
    const aSold = isSoldVisible(a, now) ? 1 : 0;
    const bSold = isSoldVisible(b, now) ? 1 : 0;
    if (aSold !== bSold) return aSold - bSold;
    if ((a.sort || 0) !== (b.sort || 0)) return (a.sort || 0) - (b.sort || 0);
    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });
}

export function presentPublicProduct(product, images, now) {
  const sold = product.status === 'sold';
  return {
    id: product.id,
    slug: product.slug,
    title: product.title,
    description: product.description || '',
    priceCents: product.price_cents,
    sold,
    images: (images || []).map((image) => `/api/shop/images/${image.id}`),
  };
}

export function slugify(title) {
  const base = String(title || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return base || 'piece';
}

export function validName(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80) return '';
  if (!/^[\p{L}\p{M}][\p{L}\p{M} .'-]{1,79}$/u.test(name)) return '';
  return name;
}

export function validEmail(value) {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return '';
  return email;
}

export function validPhone(value) {
  if (typeof value !== 'string') return '';
  const phone = value.trim().replace(/\s+/g, ' ');
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return '';
  if (!/^\+?[0-9 ()-]{9,20}$/.test(phone)) return '';
  return phone;
}

export function cleanNotes(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  const notes = value.trim().replace(/\s+/g, ' ');
  if (notes.length > 500) return null;
  return notes;
}

export function parseRands(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value > 0 ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s/g, '').replace(/^r/i, '').replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const cents = Math.round(Number(text) * 100);
  if (!Number.isInteger(cents) || cents < MIN_CHARGE_CENTS || cents > MAX_CHARGE_CENTS) return null;
  return cents;
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Build the order from the product row and the delivery config.
 * body.price, body.totalCents, and body.delivery.feeCents are ignored.
 */
export function validateCheckout(body, product, now, config = deliveryConfig) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Invalid request body' };
  }
  if (!isPurchasable(product, now)) return { ok: false, error: 'This piece is no longer available' };
  const customer = body.customer && typeof body.customer === 'object' ? body.customer : {};
  const name = validName(customer.name);
  const email = validEmail(customer.email);
  const phone = validPhone(customer.phone);
  if (!name || !email || !phone) return { ok: false, error: 'Add a name, email, and phone number' };
  const notes = cleanNotes(body.notes);
  if (notes === null) return { ok: false, error: 'Keep the note under 500 characters' };
  const delivery = quoteDelivery(body.delivery, config);
  if (!delivery.ok) return delivery;
  const itemPriceCents = product.price_cents;
  if (!Number.isInteger(itemPriceCents) || itemPriceCents < MIN_CHARGE_CENTS || itemPriceCents > MAX_CHARGE_CENTS) {
    return { ok: false, error: 'This piece is not for sale online' };
  }
  const totalCents = itemPriceCents + delivery.feeCents;
  if (totalCents > MAX_CHARGE_CENTS) return { ok: false, error: 'This order is above the payment limit' };
  return {
    ok: true,
    customer: { name, email, phone },
    notes,
    delivery,
    itemTitle: String(product.title || '').slice(0, 120),
    itemPriceCents,
    totalCents,
  };
}

export function fulfillmentPlan(order, payment) {
  if (!order) return { action: 'ignore', reason: 'no_order' };
  if (OPEN_FULFILLMENT.has(order.status)) return { action: 'already_done', status: order.status };
  if (order.status !== 'pending') return { action: 'ignore', reason: order.status };
  if (!payment || payment.status !== 'succeeded') return { action: 'wait' };
  if (!Number.isInteger(payment.amountInCents) || payment.amountInCents !== order.total_cents) {
    return { action: 'reject', reason: 'amount_mismatch' };
  }
  return { action: 'mark_sold' };
}

/** Apply a successful payment once. A second call does not mark the order again. */
export function claimPaid(order, payment, now) {
  const plan = fulfillmentPlan(order, payment);
  if (plan.action !== 'mark_sold') return { claimed: false, plan, order };
  return {
    claimed: true,
    plan,
    order: {
      ...order,
      status: 'paid',
      paid_at: new Date(now).toISOString(),
      yoco_payment_id: payment.paymentId || order.yoco_payment_id || '',
    },
  };
}

export function releasePlan(order, paymentStatus) {
  if (!order || order.status !== 'pending') return { action: 'ignore' };
  if (paymentStatus === 'succeeded') return { action: 'ignore', reason: 'paid' };
  return { action: 'release' };
}

export function claimRelease(order, paymentStatus) {
  const plan = releasePlan(order, paymentStatus);
  if (plan.action !== 'release') return { released: false, plan, order };
  return { released: true, plan, order: { ...order, status: 'cancelled' } };
}

export function transitionPlan(role, order, action) {
  if (!order) return { ok: false, status: 404, error: 'Order not found' };
  if (order.kind === 'custom') return { ok: false, status: 404, error: 'Order not found' };
  const open = order.status === 'paid' || order.status === 'dispatched';

  if (action === 'dispatched') {
    if (!can(role, 'orders.dispatch')) return { ok: false, status: 403, error: 'Not allowed' };
    if (order.status !== 'paid') return { ok: false, status: 400, error: 'Only a paid order can be marked dispatched' };
    return { ok: true, status: 'dispatched', email: 'dispatched' };
  }

  if (action === 'cancelled') {
    if (!can(role, 'orders.cancel')) return { ok: false, status: 403, error: 'Not allowed' };
    if (order.status !== 'pending' && order.status !== 'paid') {
      return { ok: false, status: 400, error: 'This order can no longer be cancelled' };
    }
    return { ok: true, status: 'cancelled', restock: order.status === 'paid' || order.status === 'pending' };
  }

  if (action === 'delivered') {
    if (order.delivery_method === 'collection') {
      return { ok: false, status: 400, error: 'Collection orders are marked collected' };
    }
    if (!open) return { ok: false, status: 400, error: 'This order is not out for delivery' };
    if (role === 'maker') {
      if (!can(role, 'dispatch.fulfill') || order.delivery_method !== 'bike') {
        return { ok: false, status: 403, error: 'Not allowed' };
      }
      return { ok: true, status: 'delivered' };
    }
    if (!can(role, 'orders.fulfill')) return { ok: false, status: 403, error: 'Not allowed' };
    return { ok: true, status: 'delivered' };
  }

  if (action === 'collected') {
    if (order.delivery_method !== 'collection') {
      return { ok: false, status: 400, error: 'Only collection orders are marked collected' };
    }
    if (!open) return { ok: false, status: 400, error: 'This order is not waiting for collection' };
    const allowed = role === 'maker' ? can(role, 'dispatch.fulfill') : can(role, 'orders.fulfill');
    if (!allowed) return { ok: false, status: 403, error: 'Not allowed' };
    return { ok: true, status: 'collected' };
  }

  return { ok: false, status: 400, error: 'Unknown action' };
}

export function isWebp(bytes) {
  if (!bytes || bytes.byteLength < 12 || bytes.byteLength > 220 * 1024) return false;
  return bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

export function validTitle(value) {
  if (typeof value !== 'string') return '';
  const title = value.trim().replace(/\s+/g, ' ');
  if (title.length < 2 || title.length > 80) return '';
  return title;
}

export function validDescription(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length > 2000) return null;
  return text;
}
