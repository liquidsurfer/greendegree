import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { comingFriday, deliveryConfig, quoteDelivery } from '../lib/delivery.js';
import {
  can,
  canSetProductionStatus,
  dispatchPayload,
  presentCustomOrder,
} from '../lib/permissions.js';
import {
  claimPaid,
  claimRelease,
  isPubliclyListed,
  isPurchasable,
  isSoldVisible,
  transitionPlan,
  validateCheckout,
} from '../lib/shop.js';
import { hashPassword, issueSession, matchEnvPassword, readSession, verifyPassword } from '../lib/admin-auth.js';
import { syncShopFromWebhook } from '../lib/shop-store.js';
import { onRequestPost as checkout } from '../functions/api/shop/checkout.js';
import { onRequestGet as dispatchGet } from '../functions/api/admin/dispatch.js';
import { onRequestPost as dispatchPost } from '../functions/api/admin/dispatch/[id].js';
import { onRequestGet as productsGet } from '../functions/api/admin/products.js';
import { onRequestGet as paymentsGet } from '../functions/api/admin/payments.js';
import { onRequestPost as login } from '../functions/api/admin/login.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const PRODUCT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ATTEMPT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('delivery fees', () => {
  it('charges collection, bike zones, and the courier default from the config', () => {
    assert.equal(quoteDelivery({ method: 'collection' }).feeCents, 0);
    assert.equal(quoteDelivery({ method: 'bike', suburb: 'Kalk Bay', addressLine: '1 Main Road' }).feeCents, 10_000);
    assert.equal(quoteDelivery({ method: 'bike', suburb: 'claremont', addressLine: '1 Main Road' }).zone, 'zone-b');
    assert.equal(quoteDelivery({ method: 'bike', suburb: "Simons Town", addressLine: '1 Main Road' }).feeCents, 10_000);
    assert.equal(quoteDelivery({ method: 'bike', suburb: 'Sea Point', addressLine: '2 Beach Road' }).feeCents, 15_000);
    assert.equal(quoteDelivery({ method: 'bike', suburb: 'Milnerton', addressLine: '3 Marine Drive' }).feeCents, 20_000);
    assert.equal(quoteDelivery({ method: 'courier', addressLine: '4 Oak', suburb: 'Stellenbosch', postalCode: '7600' }).feeCents, 15_000);
  });

  it('ignores a fee supplied by the browser and rejects an unknown suburb', () => {
    const quote = quoteDelivery({
      method: 'bike',
      suburb: 'Wynberg',
      addressLine: '10 Church Street',
      feeCents: 0,
    });
    assert.equal(quote.feeCents, 15_000);
    assert.equal(quoteDelivery({ method: 'bike', suburb: 'Stellenbosch', addressLine: '1 Vine' }).ok, false);
    assert.equal(quoteDelivery({ method: 'courier', addressLine: '1 Vine', suburb: 'Stellenbosch' }).ok, false);
  });

  it('lets a tenant change the courier fee in config', () => {
    const config = { ...deliveryConfig, courier: { ...deliveryConfig.courier, feeCents: 25_000 } };
    const quote = quoteDelivery({
      method: 'courier', addressLine: '9 Longmarket', suburb: 'Stellenbosch', city: 'Stellenbosch', postalCode: '7600',
    }, config);
    assert.equal(quote.feeCents, 25_000);
  });

  it('lists each suburb in only one zone', () => {
    const seen = new Set();
    for (const zone of deliveryConfig.bike.zones) {
      for (const suburb of zone.suburbs) {
        const key = suburb.toLowerCase();
        assert.equal(seen.has(key), false, suburb);
        seen.add(key);
      }
    }
  });

  it('names the coming Friday in Cape Town', () => {
    assert.match(comingFriday(new Date('2026-12-01T12:00:00.000Z')), /Friday/);
    assert.match(comingFriday(new Date('2026-12-01T12:00:00.000Z')), /4 December/);
    assert.match(comingFriday(new Date('2026-12-04T22:30:00.000Z')), /11 December/);
  });
});

describe('sold visibility and reservation', () => {
  const base = { status: 'available', price_cents: 100_000, title: 'Kite bag' };

  it('lists available pieces and hides an active hold', () => {
    assert.equal(isPurchasable(base, NOW), true);
    assert.equal(isPubliclyListed(base, NOW), true);
    const held = { ...base, status: 'reserved', reserved_until: new Date(NOW + 60_000).toISOString() };
    assert.equal(isPurchasable(held, NOW), false);
    assert.equal(isPubliclyListed(held, NOW), false);
    const expired = { ...base, status: 'reserved', reserved_until: new Date(NOW - 1000).toISOString() };
    assert.equal(isPurchasable(expired, NOW), true);
    assert.equal(isPubliclyListed(expired, NOW), true);
  });

  it('shows a sold piece for 14 days after sold_at, then hides it', () => {
    const sold = (age) => ({ status: 'sold', sold_at: new Date(NOW - age).toISOString() });
    assert.equal(isSoldVisible(sold(13 * DAY), NOW), true);
    assert.equal(isPubliclyListed(sold(14 * DAY), NOW), true);
    assert.equal(isPubliclyListed(sold(14 * DAY + 1), NOW), false);
    assert.equal(isPubliclyListed({ status: 'hidden', sold_at: new Date(NOW).toISOString() }, NOW), false);
    assert.equal(isSoldVisible(sold(-DAY), NOW), false);
  });

  it('prices the order from the product and the zone, not the request', () => {
    const product = { ...base, price_cents: 100_000, title: 'Kite bag' };
    const result = validateCheckout({
      totalCents: 100,
      price: '1',
      customer: { name: 'Ada Lovelace', email: 'ada@example.com', phone: '082 555 1234' },
      delivery: { method: 'bike', suburb: 'Claremont', addressLine: '1 Main Road', feeCents: 0 },
      notes: 'gate code 12',
    }, product, NOW);
    assert.equal(result.ok, true);
    assert.equal(result.itemPriceCents, 100_000);
    assert.equal(result.delivery.feeCents, 15_000);
    assert.equal(result.totalCents, 115_000);
  });
});

describe('payment idempotency', () => {
  const order = {
    id: ORDER_ID,
    status: 'pending',
    total_cents: 115_000,
    order_number: 'GD-TEST',
    customer_email: 'ada@example.com',
  };
  const paid = { status: 'succeeded', amountInCents: 115_000, paymentId: 'p_1' };

  it('marks a matching payment once and ignores the duplicate', () => {
    const first = claimPaid(order, paid, NOW);
    const second = claimPaid(first.order, paid, NOW + 1000);
    assert.equal(first.claimed, true);
    assert.equal(first.order.status, 'paid');
    assert.equal(second.claimed, false);
    assert.equal(second.plan.action, 'already_done');
  });

  it('does not sell the piece when the stored amount does not match', () => {
    const result = claimPaid(order, { status: 'succeeded', amountInCents: 100 }, NOW);
    assert.equal(result.claimed, false);
    assert.equal(result.plan.reason, 'amount_mismatch');
    assert.equal(result.order.status, 'pending');
  });

  it('does not release a piece once the payment has succeeded', () => {
    assert.equal(claimRelease({ ...order, status: 'paid' }, 'cancelled').released, false);
    assert.equal(claimRelease(order, 'succeeded').released, false);
    assert.equal(claimRelease(order, 'cancelled').released, true);
  });

  it('applies one webhook success to the order and treats the second as a duplicate', async () => {
    const db = shopDb();
    const env = { DB: db, ADMIN_PASSWORD: 'owner-secret-9' };
    const summary = { kind: 'update', status: 'succeeded', attemptId: ATTEMPT, checkoutId: 'ch_shop' };
    const logs = [];
    const original = console.error;
    console.error = (...args) => logs.push(args.join(' '));
    try {
      const first = await syncShopFromWebhook(env, summary);
      const second = await syncShopFromWebhook(env, summary);
      assert.equal(first.status, 'paid');
      assert.equal(second.duplicate, true);
      assert.equal(db.product.status, 'sold');
      assert.equal(db.productUpdates, 1);
      assert.equal(logs.filter((line) => line.includes('email_not_configured')).length, 2);
    } finally {
      console.error = original;
    }
  });
});

describe('maker and owner permissions', () => {
  it('lets the maker sew and deliver without prices, payments, or product editing', () => {
    assert.equal(can('maker', 'dispatch.read'), true);
    assert.equal(can('maker', 'dispatch.fulfill'), true);
    assert.equal(can('maker', 'custom.read'), true);
    assert.equal(can('maker', 'custom.update_status'), true);
    assert.equal(can('maker', 'payments.read'), false);
    assert.equal(can('maker', 'products.write'), false);
    assert.equal(can('maker', 'products.read'), false);
    assert.equal(can('maker', 'orders.read'), false);
    assert.equal(can('maker', 'settings.read'), false);
    assert.equal(can('maker', 'custom.quote'), false);
    assert.equal(canSetProductionStatus('maker', 'sewing'), true);
    assert.equal(canSetProductionStatus('maker', 'quoted'), false);
    assert.equal(canSetProductionStatus('owner', 'quoted'), true);

    const custom = presentCustomOrder('maker', {
      id: ORDER_ID,
      kind: 'custom',
      order_number: 'GD-CUST',
      status: 'paid',
      production_status: 'sewing',
      customer_name: 'Ada',
      customer_phone: '0825551234',
      customer_email: 'ada@example.com',
      notes: 'call on arrival',
      custom_spec: { style: 'tote', fabrics: ['orange kite'], notes: 'long handles', photoKeys: ['greendegree/p/a.webp'] },
      quote_cents: 50_000,
      total_cents: 65_000,
      yoco_payment_id: 'p_secret',
    });
    assert.equal(custom.spec.notes, 'long handles');
    assert.deepEqual(custom.spec.fabrics, ['orange kite']);
    assert.equal(custom.productionStatus, 'sewing');
    assert.equal('quoteCents' in custom, false);
    assert.equal(JSON.stringify(custom).includes('50000'), false);
    assert.equal(JSON.stringify(custom).includes('ada@example.com'), false);
    assert.equal(JSON.stringify(custom).includes('p_secret'), false);
  });

  it('shows the maker only bike deliveries and collections, with no totals', () => {
    const orders = [
      sampleOrder({ delivery_method: 'bike', delivery_zone: 'zone-a', total_cents: 110_000 }),
      sampleOrder({ id: 'd', delivery_method: 'collection', order_number: 'GD-COL' }),
      sampleOrder({ id: 'e', delivery_method: 'courier', order_number: 'GD-FAR', total_cents: 130_000 }),
      sampleOrder({ id: 'f', kind: 'custom', delivery_method: 'bike', order_number: 'GD-CUS' }),
    ];
    const payload = dispatchPayload('maker', orders, 'Friday 4 December');
    assert.equal(payload.groups.courier, undefined);
    assert.equal(payload.groups.collection.length, 1);
    assert.equal(payload.groups.bike['zone-a'].length, 1);
    assert.equal(JSON.stringify(payload).includes('totalCents'), false);
    assert.equal(JSON.stringify(payload).includes('110000'), false);
    assert.equal(JSON.stringify(payload).includes('GD-FAR'), false);
    assert.equal(JSON.stringify(payload).includes('GD-CUS'), false);
    assert.equal(payload.groups.bike['zone-a'][0].customerPhone, '0825551234');
    const owner = dispatchPayload('owner', orders, 'Friday 4 December');
    assert.equal(owner.groups.courier.length, 1);
    assert.equal(owner.groups.bike['zone-a'][0].totalCents, 110_000);
  });

  it('stops the maker marking a courier order dispatched or delivered', () => {
    const bike = sampleOrder({ delivery_method: 'bike' });
    const courier = sampleOrder({ delivery_method: 'courier' });
    assert.equal(transitionPlan('maker', bike, 'dispatched').status, 403);
    assert.equal(transitionPlan('maker', courier, 'delivered').status, 403);
    assert.equal(transitionPlan('maker', bike, 'delivered').status, 'delivered');
    assert.equal(transitionPlan('maker', sampleOrder({ delivery_method: 'collection' }), 'collected').status, 'collected');
    assert.equal(transitionPlan('owner', bike, 'dispatched').email, 'dispatched');
  });
});

describe('admin and checkout endpoints', () => {
  it('signs the maker in from MAKER_PASSWORD and refuses a shared password', async () => {
    const env = { ADMIN_PASSWORD: 'owner-secret-9', MAKER_PASSWORD: 'maker-secret-9', DB: shopDb() };
    const maker = await login(post('/api/admin/login', { password: 'maker-secret-9' }, env));
    assert.equal(maker.status, 200);
    assert.equal((await maker.json()).role, 'maker');
    const ambiguous = await login(post('/api/admin/login', { password: 'same-secret' }, {
      ADMIN_PASSWORD: 'same-secret',
      MAKER_PASSWORD: 'same-secret',
      DB: shopDb(),
    }));
    assert.equal(ambiguous.status, 503);

    const named = await hashPassword('stitch-pass', { iterations: 1000 });
    const db = shopDb();
    db.users.push({
      id: 'user-1', tenant_id: 'greendegree', name: 'Beenwell', role: 'maker',
      password_hash: named.hash, password_salt: named.salt, password_iters: named.iterations,
    });
    const byName = await login(post('/api/admin/login', { name: 'Beenwell', password: 'stitch-pass' }, { ...env, DB: db }));
    assert.equal((await byName.json()).role, 'maker');
    assert.equal(await verifyPassword('nope', named), false);
  });

  it('hides prices, payments, and product editing from a maker session', async () => {
    const db = shopDb();
    db.orders[0].status = 'paid';
    const env = { ADMIN_PASSWORD: 'owner-secret-9', DB: db };
    const token = await issueSession(env, { role: 'maker', name: 'Beenwell', uid: 'env:maker' });
    const maker = authed(env, token);
    const dispatch = await dispatchGet(maker('/api/admin/dispatch'));
    const body = await dispatch.json();
    assert.equal(dispatch.status, 200);
    assert.equal(body.groups.bike['zone-b'][0].itemTitle, 'Kite bag');
    assert.equal(JSON.stringify(body).includes('total'), false);
    assert.equal(JSON.stringify(body).includes('ada@'), false);
    assert.equal((await productsGet(maker('/api/admin/products'))).status, 403);
    assert.equal((await paymentsGet(maker('/api/admin/payments'))).status, 403);
    const forged = await dispatchPost({
      ...maker('/api/admin/dispatch/x'),
      params: { id: ORDER_ID },
      request: new Request('https://greendegree.org/api/admin/dispatch/' + ORDER_ID, {
        method: 'POST',
        headers: { cookie: `gd_admin=${token}`, origin: 'https://greendegree.org', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'dispatched' }),
      }),
    });
    assert.equal(forged.status, 403);

    const ownerToken = await issueSession(env, { role: 'owner', name: 'Anne', uid: 'env:owner' });
    const payments = await paymentsGet(authed(env, ownerToken)('/api/admin/payments'));
    assert.equal(payments.status, 200);
    assert.equal((await payments.json()).summary.succeeded, 1);
  });

  it('charges Yoco the server total and reserves the piece', async () => {
    const db = shopDb();
    let sent;
    globalThis.fetch = async (_url, init) => {
      sent = JSON.parse(init.body);
      return new Response(JSON.stringify({
        id: 'ch_shop', redirectUrl: 'https://c.yoco.com/checkout/ch_shop', status: 'created', processingMode: 'test',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const response = await checkout({
      env: { YOCO_SECRET_KEY: 'sk_test_TESTSECRET123', DB: db },
      request: new Request('https://greendegree.org/api/shop/checkout', {
        method: 'POST',
        headers: { origin: 'https://greendegree.org', 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'kite-bag',
          totalCents: 100,
          price: '1',
          customer: { name: 'Ada Lovelace', email: 'ada@example.com', phone: '0825551234' },
          delivery: { method: 'bike', suburb: 'Claremont', addressLine: '1 Main Road', feeCents: 0 },
        }),
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(sent.amount, 115_000);
    assert.equal(sent.currency, 'ZAR');
    assert.equal(sent.feeCents, undefined);
    assert.equal(sent.totalCents, undefined);
    assert.equal(db.product.status, 'reserved');
    assert.equal(db.orders[0].total_cents, 115_000);
    assert.equal(db.payments[0].amount_cents, 115_000);
    assert.equal(JSON.stringify(await response.json()).includes('sk_test'), false);
    delete globalThis.fetch;
  });

  it('rejects a tampered session cookie', async () => {
    const env = { ADMIN_PASSWORD: 'owner-secret-9' };
    const token = await issueSession(env, { role: 'maker', name: 'Beenwell', uid: 'env:maker' });
    const [body, sig] = token.split('.');
    const payload = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    payload.role = 'owner';
    const forgedBody = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const request = new Request('https://greendegree.org/admin', { headers: { cookie: `gd_admin=${forgedBody}.${sig}` } });
    assert.equal(await readSession(request, env), null);
    assert.equal((await matchEnvPassword(env, 'maker-secret-9')).ok, false);
  });
});

function sampleOrder(overrides) {
  return {
    id: ORDER_ID,
    tenant_id: 'greendegree',
    kind: 'catalog',
    order_number: 'GD-BIKE',
    status: 'paid',
    customer_name: 'Ada',
    customer_email: 'ada@example.com',
    customer_phone: '0825551234',
    address_line: '1 Main Road',
    suburb: 'Claremont',
    city: 'Cape Town',
    postal_code: '7708',
    delivery_method: 'bike',
    delivery_zone: 'zone-b',
    delivery_label: 'Bike',
    item_title: 'Kite bag',
    item_price_cents: 100_000,
    delivery_fee_cents: 15_000,
    total_cents: 115_000,
    notes: 'gate 12',
    ...overrides,
  };
}

function shopDb() {
  const db = {
    product: {
      id: PRODUCT_ID,
      tenant_id: 'greendegree',
      slug: 'kite-bag',
      title: 'Kite bag',
      description: 'One of a kind',
      price_cents: 100_000,
      status: 'available',
      sort: 0,
      created_at: '2026-01-01T00:00:00.000Z',
    },
    orders: [sampleOrder({
      attempt_id: ATTEMPT,
      kind: 'catalog',
      status: 'pending',
      total_cents: 115_000,
      customer_email: 'ada@example.com',
      order_number: 'GD-TEST',
      product_id: PRODUCT_ID,
    })],
    payments: [{
      tenant_id: 'greendegree',
      attempt_id: ATTEMPT,
      status: 'succeeded',
      amount_cents: 115_000,
      payment_id: 'p_1',
      attempted_at: '2026-12-01T10:00:00.000Z',
      checkout_id: 'ch_shop',
      error_code: '',
      metadata: '{"source":"shop"}',
    }],
    users: [],
    productUpdates: 0,
  };
  db.prepare = (sql) => {
    let binds = [];
    const statement = {
      bind(...values) { binds = values; return statement; },
      async all() {
        if (/FROM orders/i.test(sql)) return { results: db.orders.filter((order) => order.tenant_id === binds[0] || order.tenant_id === 'greendegree') };
        if (/GROUP BY status/i.test(sql)) return { results: [{ status: 'succeeded', n: 1 }] };
        if (/FROM payment_attempts/i.test(sql)) return { results: db.payments };
        if (/FROM products/i.test(sql)) return { results: [db.product] };
        if (/FROM product_images/i.test(sql)) return { results: [] };
        return { results: [] };
      },
      async first() {
        if (/admin_users/i.test(sql)) {
          return db.users.find((user) => user.tenant_id === binds[0] && user.name.toLowerCase() === String(binds[1]).toLowerCase()) || null;
        }
        if (/FROM orders/i.test(sql) && /attempt_id/i.test(sql)) {
          return db.orders.find((order) => order.attempt_id === binds[1] || order.yoco_checkout_id === binds[2]) || null;
        }
        if (/FROM payment_attempts/i.test(sql)) {
          return db.payments.find((row) => row.attempt_id === binds[1]) || null;
        }
        if (/slug = \?/i.test(sql)) return db.product.slug === binds[1] ? db.product : null;
        if (/order_number = \?/i.test(sql)) return null;
        if (/COUNT\(\*\)/i.test(sql)) return { n: 0 };
        return null;
      },
      async run() {
        if (/SET status = 'reserved'/i.test(sql)) {
          if (db.product.status !== 'available' || db.product.id !== binds[4]) return { meta: { changes: 0 } };
          db.product.status = 'reserved';
          db.product.reserved_until = binds[0];
          db.product.reserved_order_id = binds[1];
          return { meta: { changes: 1 } };
        }
        if (/INSERT INTO orders/i.test(sql)) {
          db.orders.unshift({
            id: binds[0],
            tenant_id: binds[1],
            order_number: binds[2],
            product_id: binds[3],
            customer_email: binds[6],
            total_cents: binds[18],
            attempt_id: binds[20],
            status: 'pending',
            kind: 'catalog',
          });
          return { meta: { changes: 1 } };
        }
        if (/INSERT INTO payment_attempts/i.test(sql)) {
          const cols = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map((col) => col.trim());
          const row = {};
          cols.forEach((col, index) => { row[col] = binds[index]; });
          db.payments.unshift(row);
          return { meta: { changes: 1 } };
        }
        if (/SET status = 'paid'/i.test(sql)) {
          const order = db.orders.find((item) => item.id === binds[3] && item.status === 'pending');
          if (!order) return { meta: { changes: 0 } };
          order.status = 'paid';
          return { meta: { changes: 1 } };
        }
        if (/SET status = 'sold'/i.test(sql)) {
          db.product.status = 'sold';
          db.productUpdates += 1;
          return { meta: { changes: 1 } };
        }
        if (/confirmation_sent_at/i.test(sql)) {
          const order = db.orders.find((item) => item.id === binds[2]);
          if (order) order.confirmation_sent_at = binds[0];
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 1 } };
      },
    };
    return statement;
  };
  return db;
}

function post(path, body, env) {
  return {
    env,
    request: new Request(`https://greendegree.org${path}`, {
      method: 'POST',
      headers: { origin: 'https://greendegree.org', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  };
}

function authed(env, token) {
  return (path) => ({
    env,
    request: new Request(`https://greendegree.org${path}`, {
      headers: { cookie: `gd_admin=${token}` },
    }),
  });
}
