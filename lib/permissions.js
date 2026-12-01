/**
 * Admin roles.
 *
 * owner — full shop access (Sam's mom).
 * maker — Beenwell. He delivers by bike and sews. He can see this Friday's
 *   bike deliveries and collections, and mark them delivered or collected.
 *   He cannot see prices, totals, payments, product editing, or settings.
 *
 * Custom bag requests are not built yet. The maker role already includes
 * `custom.read` and `custom.update_status` so that feature can show him
 * design choices, fabric notes, photos, and production status, and let him
 * move a piece through the sewing states, without ever granting a price
 * or payment capability.
 */

export const ROLES = ['owner', 'maker'];

/** Sewing states for a future custom order. `quoted` is an owner step. */
export const PRODUCTION_STATUSES = [
  'new',
  'quoted',
  'accepted',
  'cutting',
  'sewing',
  'ready',
  'handed_over',
];

const MAKER_PRODUCTION = new Set(['accepted', 'cutting', 'sewing', 'ready', 'handed_over']);

const CAPABILITIES = {
  owner: [
    'products.read',
    'products.write',
    'orders.read',
    'orders.dispatch',
    'orders.fulfill',
    'orders.cancel',
    'payments.read',
    'dispatch.read',
    'settings.read',
    'custom.read',
    'custom.update_status',
    'custom.quote',
  ],
  maker: [
    'dispatch.read',
    'dispatch.fulfill',
    'custom.read',
    'custom.update_status',
  ],
};

const MAKER_DISPATCH_KEYS = [
  'id',
  'orderNumber',
  'customerName',
  'customerPhone',
  'addressLine',
  'suburb',
  'city',
  'postalCode',
  'zone',
  'zoneLabel',
  'method',
  'methodLabel',
  'itemTitle',
  'notes',
  'status',
  'action',
];

export function can(role, capability) {
  return Boolean(CAPABILITIES[role]?.includes(capability));
}

export function capabilities(role) {
  return [...(CAPABILITIES[role] || [])];
}

export function canSetProductionStatus(role, next) {
  if (!PRODUCTION_STATUSES.includes(next)) return false;
  if (role === 'owner' && can(role, 'custom.quote')) return true;
  if (role === 'maker' && can(role, 'custom.update_status')) return MAKER_PRODUCTION.has(next);
  return false;
}

/**
 * Future custom-order view. Prices and payment ids stay off the maker payload.
 * photoKeys are R2 keys the future API would turn into owner/maker image URLs.
 */
export function presentCustomOrder(role, order) {
  if (!order || order.kind !== 'custom' || !can(role, 'custom.read')) return null;
  const spec = normaliseCustomSpec(order.custom_spec);
  const view = {
    id: order.id,
    orderNumber: order.order_number,
    kind: 'custom',
    status: order.status,
    productionStatus: order.production_status || 'new',
    customerName: order.customer_name,
    customerPhone: order.customer_phone,
    notes: order.notes || '',
    spec,
  };
  if (can(role, 'custom.quote')) {
    view.customerEmail = order.customer_email;
    view.quoteCents = order.quote_cents ?? null;
    view.totalCents = order.total_cents ?? null;
    view.paymentId = order.yoco_payment_id || '';
  }
  return view;
}

export function normaliseCustomSpec(value) {
  const source = typeof value === 'string' ? parseJson(value) : (value && typeof value === 'object' ? value : {});
  const fabrics = Array.isArray(source.fabrics) ? source.fabrics.filter((item) => typeof item === 'string').slice(0, 12) : [];
  const photoKeys = Array.isArray(source.photoKeys) ? source.photoKeys.filter((item) => typeof item === 'string').slice(0, 8) : [];
  return {
    style: typeof source.style === 'string' ? source.style.slice(0, 80) : '',
    fabrics,
    notes: typeof source.notes === 'string' ? source.notes.slice(0, 2000) : '',
    photoKeys,
  };
}

export function filterDispatch(role, orders) {
  const open = (orders || []).filter((order) => (
    order.kind !== 'custom'
    && (order.status === 'paid' || order.status === 'dispatched')
  ));
  if (role === 'maker') {
    return open.filter((order) => order.delivery_method === 'bike' || order.delivery_method === 'collection');
  }
  if (role === 'owner') return open;
  return [];
}

export function presentDispatchStop(role, order) {
  if (!can(role, 'dispatch.read')) return null;
  const action = order.delivery_method === 'collection' ? 'collected' : 'delivered';
  const view = {
    id: order.id,
    orderNumber: order.order_number,
    customerName: order.customer_name,
    customerPhone: order.customer_phone,
    addressLine: order.address_line || '',
    suburb: order.suburb || '',
    city: order.city || '',
    postalCode: order.postal_code || '',
    zone: order.delivery_zone || '',
    zoneLabel: zoneLabel(order),
    method: order.delivery_method,
    methodLabel: order.delivery_label || order.delivery_method,
    itemTitle: order.item_title,
    notes: order.notes || '',
    status: order.status,
    action,
  };
  if (role === 'maker') {
    const safe = {};
    for (const key of MAKER_DISPATCH_KEYS) safe[key] = view[key];
    return safe;
  }
  if (!can(role, 'orders.read')) return view;
  return {
    ...view,
    customerEmail: order.customer_email,
    itemPriceCents: order.item_price_cents,
    deliveryFeeCents: order.delivery_fee_cents,
    totalCents: order.total_cents,
    paidAt: order.paid_at || '',
  };
}

export function groupDispatch(stops) {
  const groups = {
    collection: [],
    bike: { 'zone-a': [], 'zone-b': [], 'zone-c': [] },
    courier: [],
  };
  for (const stop of stops) {
    if (stop.method === 'collection') groups.collection.push(stop);
    else if (stop.method === 'bike') {
      const zone = groups.bike[stop.zone] ? stop.zone : 'zone-c';
      groups.bike[zone].push(stop);
    } else groups.courier.push(stop);
  }
  return groups;
}

/** Maker payload drops the courier group and every money field. */
export function dispatchPayload(role, orders, fridayLabel) {
  const stops = filterDispatch(role, orders).map((order) => presentDispatchStop(role, order)).filter(Boolean);
  const groups = groupDispatch(stops);
  if (role === 'maker') {
    return {
      role,
      friday: fridayLabel,
      groups: { collection: groups.collection, bike: groups.bike },
    };
  }
  return { role, friday: fridayLabel, groups };
}

function zoneLabel(order) {
  if (order.delivery_method === 'collection') return 'Collection in Kalk Bay';
  if (order.delivery_method === 'courier') return 'Courier';
  if (order.delivery_zone === 'zone-a') return 'Zone A — southern suburbs';
  if (order.delivery_zone === 'zone-b') return 'Zone B — CBD and Atlantic Seaboard';
  if (order.delivery_zone === 'zone-c') return 'Zone C — further in Cape Town';
  return order.delivery_label || '';
}

function parseJson(value) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
