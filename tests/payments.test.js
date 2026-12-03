import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { onRequestPost as charge } from '../functions/api/charge.js';
import { onRequestPost as confirm } from '../functions/api/confirm.js';
import { onRequestPost as webhook } from '../functions/api/yoco-webhook.js';
import {
  attemptLookup,
  mergeFields,
  nextStatus,
  outcomeFromReturn,
  summariseWebhook,
} from '../lib/payment-ledger.js';
import { readSecret, readWebhookSecret, verifyYocoWebhook, yocoRedirectUrl } from '../lib/yoco.js';

const LIVE_KEY = 'sk_live_TESTSECRET123';
const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const ROW_ID = '22222222-2222-4222-8222-222222222222';

afterEach(() => {
  delete globalThis.fetch;
});

describe('secret handling', () => {
  it('trims a live secret and rejects public keys and internal spaces', () => {
    assert.equal(readSecret(`  ${LIVE_KEY}\n`).mode, 'live');
    assert.equal(readSecret('pk_live_abc').reason, 'public_key');
    assert.equal(readSecret('sk_live_has space').reason, 'whitespace');
    assert.equal(readSecret('').reason, 'missing');
  });

  it('only accepts Yoco hosted checkout URLs', () => {
    assert.equal(yocoRedirectUrl('https://c.yoco.com/checkout/ch_abc'), 'https://c.yoco.com/checkout/ch_abc');
    assert.equal(yocoRedirectUrl('https://pay.yoco.com/r/abc'), 'https://pay.yoco.com/r/abc');
    assert.equal(yocoRedirectUrl('https://evil.example/c.yoco.com'), null);
    assert.equal(yocoRedirectUrl('http://c.yoco.com/checkout/ch_abc'), null);
  });
});

describe('ledger transitions', () => {
  it('keeps a success ahead of later failure, cancel, and expiry', () => {
    assert.equal(nextStatus('created', 'failed'), 'failed');
    assert.equal(nextStatus('failed', 'succeeded'), 'succeeded');
    assert.equal(nextStatus('succeeded', 'failed'), 'succeeded');
    assert.equal(nextStatus('succeeded', 'cancelled'), 'succeeded');
    assert.equal(nextStatus('cancelled', 'abandoned'), 'abandoned');
    assert.equal(nextStatus('abandoned', 'cancelled'), 'abandoned');
    assert.equal(nextStatus('created', 'cancelled'), 'cancelled');
  });

  it('does not mark a success redirect as paid until Yoco says completed', () => {
    assert.equal(outcomeFromReturn({ status: 'created' }, 'success').status, '');
    assert.equal(outcomeFromReturn({ status: 'completed', paymentId: 'p_123' }, 'success').status, 'succeeded');
    assert.equal(outcomeFromReturn({ status: 'started' }, 'cancel').status, 'cancelled');
    assert.equal(outcomeFromReturn({ status: 'expired' }, 'success').status, 'abandoned');
    assert.equal(outcomeFromReturn(null, 'failure').status, 'failed');
  });

  it('looks up an attempt with bound parameters and drops unsafe ids', () => {
    const query = attemptLookup({ tenantId: 'greendegree', attemptId: ATTEMPT });
    assert.match(query.sql, /attempt_id = \?/);
    assert.equal(query.sql.includes(ATTEMPT), false);
    assert.deepEqual(query.binds, ['greendegree', ATTEMPT]);
    assert.equal(attemptLookup({ tenantId: 'greendegree', attemptId: "x' or true" }), null);
    assert.deepEqual(attemptLookup({ tenantId: 'greendegree', checkoutId: 'ch_ok' }).binds, ['greendegree', 'ch_ok']);
  });

  it('does not let a webhook amount replace the amount we charged', () => {
    const fields = mergeFields(
      { status: 'created', amountInCents: 15000, history: '' },
      { status: 'succeeded', amountInCents: 100, paymentId: 'p_1', eventId: 'evt_1' },
      'webhook',
      '2026-12-01T00:00:00.000Z',
    );
    assert.equal(fields.amountInCents, undefined);
    assert.equal(fields.status, 'succeeded');
    assert.match(fields.history, /amount_mismatch recorded=15000 reported=100/);
    assert.equal(fields.paymentId, 'p_1');
    assert.equal(fields.errorMessage, '');
  });
});

describe('webhook summary', () => {
  it('maps payment, failure, and expiry events without card details', () => {
    const paid = summariseWebhook({
      id: 'evt_1',
      type: 'payment.succeeded',
      payload: {
        id: 'p_123',
        amount: 15000,
        currency: 'ZAR',
        mode: 'live',
        metadata: { attemptId: ATTEMPT, checkoutId: 'ch_abc' },
        paymentMethodDetails: { card: { cardHolder: 'Ada', maskedCard: '****1234' } },
      },
    });
    assert.equal(paid.status, 'succeeded');
    assert.equal(paid.paymentId, 'p_123');
    assert.equal(paid.attemptId, ATTEMPT);
    assert.equal(JSON.stringify(paid).includes('Ada'), false);

    assert.equal(summariseWebhook({ type: 'checkout.expired', payload: { id: 'ch_abc', metadata: { attemptId: ATTEMPT } } }).status, 'abandoned');
    assert.equal(summariseWebhook({ type: 'refund.succeeded', payload: {} }).kind, 'ignore');
  });
});

describe('charge endpoint', () => {
  it('rejects a bad amount, a foreign origin, and extra fields never reach Yoco', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return jsonResponse({ id: 'ch_abc', redirectUrl: 'https://c.yoco.com/checkout/ch_abc', status: 'created', processingMode: 'live' });
    };

    const bad = await charge(request({ amountInCents: 100 }));
    assert.equal(bad.status, 400);
    assert.equal(calls.length, 0);

    const foreign = await charge(request({ amountInCents: 15000 }, { origin: 'https://evil.example' }));
    assert.equal(foreign.status, 403);

    const ok = await charge(request({ amountInCents: 15000, token: 'must-not-leak', note: 'hi' }));
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);
    const sent = JSON.parse(calls.at(-1).init.body);
    assert.equal(sent.amount, 15000);
    assert.equal(sent.currency, 'ZAR');
    assert.equal(sent.token, undefined);
    assert.equal(sent.note, undefined);
    assert.equal(calls.at(-1).init.headers.Authorization, `Bearer ${LIVE_KEY}`);
    const body = await ok.json();
    assert.equal(body.redirectUrl, 'https://c.yoco.com/checkout/ch_abc');
    assert.equal(JSON.stringify(body).includes(LIVE_KEY), false);
  });

  it('records a created attempt and a provider failure without leaking the secret', async () => {
    const db = createDb();
    const logs = [];
    const original = console.error;
    console.error = (...args) => logs.push(args.map(String).join(' '));
    globalThis.fetch = async (url) => {
      assert.equal(String(url).includes('payments.yoco.com'), true);
      return jsonResponse({ message: `bad key ${LIVE_KEY}` }, 403);
    };

    try {
      const res = await charge(request({ amountInCents: 15000 }, { db }));
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.deepEqual(body, { error: 'Payment provider error' });
      assert.equal(db.rows[0].status, 'failed');
      assert.equal(db.rows[0].amount_cents, 15000);
      assert.equal(db.rows[0].currency, 'ZAR');
      assert.equal(db.rows[0].tenant_id, 'greendegree');
      assert.equal(db.rows[0].provider, 'yoco');
      assert.match(db.rows[0].error_message, /\[redacted\]/);
      assert.equal(JSON.stringify(db.rows).includes(LIVE_KEY), false);
      assert.equal(logs.join('\n').includes(LIVE_KEY), false);
    } finally {
      console.error = original;
    }
  });

  it('refuses a redirect that is not Yoco and still records the attempt', async () => {
    const db = createDb();
    globalThis.fetch = async () => jsonResponse({ id: 'ch_abc', redirectUrl: 'https://evil.example/pay', status: 'created', processingMode: 'live' });
    const res = await charge(request({ amountInCents: 15000 }, { db }));
    assert.equal(res.status, 502);
    assert.equal(db.rows[0].error_code, 'invalid_redirect');
    assert.equal(db.rows[0].checkout_id, 'ch_abc');
  });

  it('trims the secret key before the Yoco call', async () => {
    let auth = '';
    globalThis.fetch = async (url, init) => {
      auth = init.headers.Authorization;
      return jsonResponse({ id: 'ch_abc', redirectUrl: 'https://c.yoco.com/checkout/ch_abc', status: 'created', processingMode: 'live' });
    };
    const res = await charge(request({ amountInCents: 15000 }, { key: ` ${LIVE_KEY}\n` }));
    assert.equal(res.status, 200);
    assert.equal(auth, `Bearer ${LIVE_KEY}`);
  });
});

describe('confirm endpoint', () => {
  it('does not record success from the redirect alone', async () => {
    const db = createDb([storedAttempt()]);
    globalThis.fetch = async () => jsonResponse({ id: 'ch_abc', status: 'created', paymentId: null, amount: 15000 });

    const res = await confirm(post('https://greendegree.org/api/confirm', { attemptId: ATTEMPT, signal: 'success' }, d1Env(db)));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'created');
    assert.equal(db.updates[0].status, 'created');
    assert.equal(db.updates[0].error_code, 'unconfirmed');
  });

  it('records succeeded only when Yoco reports the checkout completed', async () => {
    const db = createDb([storedAttempt()]);
    globalThis.fetch = async () => jsonResponse({ id: 'ch_abc', status: 'completed', paymentId: 'p_999', amount: 15000 });
    const res = await confirm(post('https://greendegree.org/api/confirm', { attemptId: ATTEMPT, signal: 'success' }, d1Env(db)));
    assert.equal((await res.json()).status, 'succeeded');
    assert.equal(db.updates[0].payment_id, 'p_999');
    assert.equal(db.updates[0].status, 'succeeded');
  });

  it('records a cancel from the return URL', async () => {
    const db = createDb([storedAttempt()]);
    globalThis.fetch = async () => jsonResponse({ id: 'ch_abc', status: 'started', paymentId: null });
    const res = await confirm(post('https://greendegree.org/api/confirm', { attemptId: ATTEMPT, signal: 'cancel' }, d1Env(db)));
    assert.equal((await res.json()).status, 'cancelled');
    assert.equal(db.updates[0].status, 'cancelled');
  });
});

describe('webhook endpoint', () => {
  it('rejects a missing or bad signature and accepts a current signed event', async () => {
    const rawKey = Buffer.from('test-webhook-secret-key!!');
    const secret = `whsec_${rawKey.toString('base64')}`;
    const decoded = readWebhookSecret(secret);
    assert.equal(decoded.ok, true);

    const missing = await webhook({
      request: new Request('https://greendegree.org/api/yoco-webhook', { method: 'POST', body: '{}' }),
      env: { YOCO_WEBHOOK_SECRET: secret },
    });
    assert.equal(missing.status, 401);

    const unconfigured = await webhook({
      request: signedRequest(secret, rawKey, { id: 'evt_1', type: 'payment.succeeded', payload: {} }),
      env: {},
    });
    assert.equal(unconfigured.status, 503);

    const body = JSON.stringify({
      id: 'evt_9',
      type: 'payment.succeeded',
      payload: { id: 'p_1', amount: 15000, currency: 'ZAR', mode: 'live', metadata: { attemptId: ATTEMPT } },
    });
    const now = Date.now();
    const headers = new Headers({
      'webhook-id': 'msg_1',
      'webhook-timestamp': String(Math.floor(now / 1000)),
      'webhook-signature': `v1,${sign(rawKey, 'msg_1', Math.floor(now / 1000), body)}`,
    });
    assert.equal((await verifyYocoWebhook(body, headers, decoded.bytes, now)).ok, true);

    const stale = new Headers(headers);
    stale.set('webhook-timestamp', String(Math.floor(now / 1000) - 1000));
    stale.set('webhook-signature', `v1,${sign(rawKey, 'msg_1', Math.floor(now / 1000) - 1000, body)}`);
    assert.equal((await verifyYocoWebhook(body, stale, decoded.bytes, now)).reason, 'stale');

    const db = createDb([storedAttempt()]);
    const accepted = await webhook({
      request: new Request('https://greendegree.org/api/yoco-webhook', { method: 'POST', headers, body }),
      env: { ...d1Env(db), YOCO_WEBHOOK_SECRET: secret },
    });
    assert.equal(accepted.status, 200);
    assert.equal(db.updates[0].status, 'succeeded');
    assert.equal(db.updates[0].payment_id, 'p_1');
    assert.match(db.updates[0].history, /evt_9/);
  });
});

describe('real ledger scenarios', () => {
  const PAYMENT = 'p_live123';
  const confirmWith = async (db, signal, checkout) => {
    globalThis.fetch = async () => jsonResponse({ id: 'ch_abc', amount: 15000, ...checkout });
    const res = await confirm(post('https://greendegree.org/api/confirm', { attemptId: ATTEMPT, signal }, d1Env(db)));
    return (await res.json()).status;
  };
  const row = (db) => db.rows[0];

  it('a payment id or an in-flight status is never success on its own', () => {
    for (const status of ['started', 'processing', 'created']) {
      assert.equal(outcomeFromReturn({ status, paymentId: PAYMENT }, 'success').status, '');
      assert.equal(outcomeFromReturn({ status, paymentId: PAYMENT }, 'cancel').status, 'cancelled');
    }
    assert.equal(outcomeFromReturn({ paymentId: PAYMENT }, 'success').status, '');
    assert.equal(outcomeFromReturn({ status: 'completed', paymentId: PAYMENT }, 'cancel').status, 'succeeded');
    assert.equal(outcomeFromReturn(null, 'cancel').yocoStatus, '');
  });

  it('completed via return: succeeded, provider_status completed', async () => {
    const db = createDb([storedAttempt()]);
    assert.equal(await confirmWith(db, 'success', { status: 'completed', paymentId: PAYMENT }), 'succeeded');
    assert.equal(row(db).status, 'succeeded');
    assert.equal(row(db).provider_status, 'completed');
    assert.equal(row(db).payment_id, PAYMENT);
  });

  it('completed via webhook: payment.succeeded marks the row succeeded', async () => {
    const db = createDb([storedAttempt()]);
    assert.equal((await sendWebhook(db, paidEvent('evt_a'))).status, 200);
    assert.equal(row(db).status, 'succeeded');
    assert.equal(row(db).provider_status, 'completed');
    assert.equal(row(db).last_source, 'webhook');
  });

  it('go-back with a payment id and status processing ends cancelled, not succeeded', async () => {
    const db = createDb([storedAttempt()]);
    assert.equal(await confirmWith(db, 'cancel', { status: 'processing', paymentId: PAYMENT }), 'cancelled');
    assert.equal(row(db).status, 'cancelled');
    assert.equal(row(db).provider_status, 'processing');
    assert.equal(row(db).last_source, 'return');
  });

  it('started and processing on a success return keep the row created', async () => {
    for (const status of ['started', 'processing']) {
      const db = createDb([storedAttempt()]);
      assert.equal(await confirmWith(db, 'success', { status, paymentId: PAYMENT }), 'created');
      assert.equal(row(db).status, 'created');
      assert.equal(row(db).provider_status, status);
      assert.equal(row(db).error_code, 'unconfirmed');
    }
  });

  it('a late webhook upgrades created and cancelled rows to succeeded', async () => {
    const db = createDb([storedAttempt()]);
    await confirmWith(db, 'success', { status: 'processing', paymentId: PAYMENT });
    assert.equal(row(db).status, 'created');
    await sendWebhook(db, paidEvent('evt_late1'));
    assert.equal(row(db).status, 'succeeded');
    assert.equal(row(db).provider_status, 'completed');
    assert.equal(row(db).error_code, '');

    const backed = createDb([storedAttempt()]);
    await confirmWith(backed, 'cancel', { status: 'processing', paymentId: PAYMENT });
    assert.equal(row(backed).status, 'cancelled');
    await sendWebhook(backed, paidEvent('evt_late2'));
    assert.equal(row(backed).status, 'succeeded');
  });

  it('a cancel or failure after success stays succeeded and keeps provider_status', async () => {
    const db = createDb([storedAttempt()]);
    await sendWebhook(db, paidEvent('evt_paid'));
    assert.equal(await confirmWith(db, 'cancel', { status: 'processing', paymentId: PAYMENT }), 'succeeded');
    assert.equal(row(db).status, 'succeeded');
    assert.equal(row(db).provider_status, 'completed');
    await sendWebhook(db, { id: 'evt_fail', type: 'payment.failed', payload: { id: PAYMENT, status: 'failed', metadata: { attemptId: ATTEMPT } } });
    assert.equal(row(db).status, 'succeeded');
    assert.equal(row(db).provider_status, 'completed');
  });

  it('a webhook that lands between confirm\'s read and write is never overwritten', async () => {
    for (const [signal, status] of [['success', 'processing'], ['cancel', 'processing'], ['cancel', 'started']]) {
      const db = createDb([storedAttempt()]);
      let fired = false;
      globalThis.fetch = async () => {
        // confirm has already read the row as created; the webhook wins the race.
        if (!fired) {
          fired = true;
          await sendWebhook(db, paidEvent(`evt_race_${signal}_${status}`));
        }
        return jsonResponse({ id: 'ch_abc', status, paymentId: PAYMENT, amount: 15000 });
      };
      const res = await confirm(post('https://greendegree.org/api/confirm', { attemptId: ATTEMPT, signal }, d1Env(db)));
      assert.equal((await res.json()).status, 'succeeded', `${signal}/${status}`);
      assert.equal(row(db).status, 'succeeded', `${signal}/${status}`);
      assert.equal(row(db).provider_status, 'completed', `${signal}/${status}`);
      assert.equal(row(db).last_source, 'webhook', `${signal}/${status}`);
    }
  });

  it('replays the live mix: R300 in, R150 cancelled, nothing failed', async () => {
    const totals = { succeeded: 0, cancelled: 0, failed: 0, created: 0, abandoned: 0 };
    const viaReturn = createDb([storedAttempt()]);
    await confirmWith(viaReturn, 'success', { status: 'completed', paymentId: 'p_one' });
    const viaWebhook = createDb([storedAttempt()]);
    await confirmWith(viaWebhook, 'success', { status: 'processing', paymentId: 'p_two' });
    await sendWebhook(viaWebhook, paidEvent('evt_two'));
    const goBack = createDb([storedAttempt()]);
    await confirmWith(goBack, 'cancel', { status: 'processing', paymentId: 'p_three' });
    for (const db of [viaReturn, viaWebhook, goBack]) totals[row(db).status] += row(db).amount_cents;
    assert.deepEqual(totals, { succeeded: 30000, cancelled: 15000, failed: 0, created: 0, abandoned: 0 });
  });

  function paidEvent(id) {
    return {
      id,
      type: 'payment.succeeded',
      payload: { id: PAYMENT, amount: 15000, currency: 'ZAR', mode: 'live', metadata: { attemptId: ATTEMPT, checkoutId: 'ch_abc' } },
    };
  }
});

async function sendWebhook(db, event) {
  const rawKey = Buffer.from('test-webhook-secret-key!!');
  const secret = `whsec_${rawKey.toString('base64')}`;
  return webhook({ request: signedRequest(secret, rawKey, event), env: { ...d1Env(db), YOCO_WEBHOOK_SECRET: secret } });
}

function sign(rawKey, id, timestamp, body) {
  return createHmac('sha256', rawKey).update(`${id}.${timestamp}.${body}`).digest('base64');
}

function signedRequest(secret, rawKey, event) {
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  return new Request('https://greendegree.org/api/yoco-webhook', {
    method: 'POST',
    headers: {
      'webhook-id': 'msg_x',
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${sign(rawKey, 'msg_x', timestamp, body)}`,
    },
    body,
  });
}

function d1Env(db, extra = {}) {
  return {
    YOCO_SECRET_KEY: LIVE_KEY,
    DB: db,
    ...extra,
  };
}

function createDb(seed = []) {
  const rows = seed.map((row) => ({ ...row }));
  const updates = [];
  return {
    rows,
    updates,
    prepare(sql) {
      let binds = [];
      const statement = {
        bind(...values) {
          binds = values;
          return statement;
        },
        async run() {
          if (/^\s*INSERT/i.test(sql)) {
            const cols = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map((col) => col.trim());
            const row = {};
            cols.forEach((col, index) => { row[col] = binds[index]; });
            rows.push(row);
            return { success: true };
          }
          if (/^\s*UPDATE/i.test(sql)) {
            const setPart = sql.slice(sql.toUpperCase().indexOf('SET') + 3, sql.toUpperCase().indexOf('WHERE'));
            const cols = [...setPart.matchAll(/([a-z_]+)\s*=\s*\?/g)].map((match) => match[1]);
            const id = binds[cols.length];
            const tenantId = binds[cols.length + 1];
            const row = rows.find((item) => item.id === id && item.tenant_id === tenantId);
            if (!row) throw new Error('row not found');
            if (/status != 'succeeded'/.test(sql) && row.status === 'succeeded') return { success: true, meta: { changes: 0 } };
            const patch = {};
            cols.forEach((col, index) => {
              row[col] = binds[index];
              patch[col] = binds[index];
            });
            updates.push(patch);
            return { success: true, meta: { changes: 1 } };
          }
          throw new Error(`unexpected sql: ${sql}`);
        },
        async first() {
          const tenantId = binds[0];
          const row = rows.find((item) => {
            if (item.tenant_id !== tenantId) return false;
            if (sql.includes('attempt_id = ?') && sql.includes('checkout_id = ?')) {
              return item.attempt_id === binds[1] || item.checkout_id === binds[2];
            }
            if (sql.includes('attempt_id = ?')) return item.attempt_id === binds[1];
            if (sql.includes('checkout_id = ?')) return item.checkout_id === binds[1];
            return false;
          });
          return row ? { ...row } : null;
        },
      };
      return statement;
    },
  };
}

function storedAttempt(overrides = {}) {
  return {
    id: ROW_ID,
    tenant_id: 'greendegree',
    attempt_id: ATTEMPT,
    checkout_id: 'ch_abc',
    status: 'created',
    amount_cents: 15000,
    history: '',
    ...overrides,
  };
}

function request(body, options = {}) {
  return {
    env: {
      YOCO_SECRET_KEY: options.key ?? LIVE_KEY,
      ...(options.db ? { DB: options.db } : {}),
    },
    request: new Request('https://greendegree.org/api/charge', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: options.origin ?? 'https://greendegree.org',
      },
      body: JSON.stringify(body),
    }),
  };
}

function post(url, body, env) {
  return {
    env,
    request: new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://greendegree.org' },
      body: JSON.stringify(body),
    }),
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
