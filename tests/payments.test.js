import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { CHECKOUT_EXPIRY_MS, onRequestPost as charge } from '../functions/api/charge.js';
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
    assert.equal(summariseWebhook({ type: 'refund.succeeded', payload: {} }).kind, 'refund');
    assert.equal(summariseWebhook({ type: 'charge.disputed', payload: {} }).kind, 'ignore');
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

  it('sets expiresAt 60 minutes ahead, whole-second UTC, inside Yoco\'s 30 minute to 70 day window', async () => {
    assert.equal(CHECKOUT_EXPIRY_MS, 60 * 60 * 1000);
    let sent;
    globalThis.fetch = async (url, init) => {
      sent = JSON.parse(init.body);
      return jsonResponse({ id: 'ch_abc', redirectUrl: 'https://c.yoco.com/checkout/ch_abc', status: 'created', processingMode: 'live' });
    };
    const before = Date.now();
    const res = await charge(request({ amountInCents: 15000 }));
    const after = Date.now();
    assert.equal(res.status, 200);

    assert.equal(typeof sent.expiresAt, 'string');
    assert.match(sent.expiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const expires = Date.parse(sent.expiresAt);
    assert.equal(Number.isNaN(expires), false);
    assert.equal(new Date(expires).toISOString().replace(/\.000Z$/, 'Z'), sent.expiresAt, 'round-trips');

    // Computed at request time: 60 minutes from now, less at most the dropped milliseconds.
    assert.ok(expires >= before + CHECKOUT_EXPIRY_MS - 1000);
    assert.ok(expires <= after + CHECKOUT_EXPIRY_MS);

    // Yoco's bounds, with room for clock skew: well clear of the 30 minute floor and the 70 day ceiling.
    const MIN_MS = 30 * 60 * 1000;
    const MAX_MS = 70 * 24 * 60 * 60 * 1000;
    assert.ok(expires - after >= MIN_MS + 25 * 60 * 1000, 'at least 25 minutes of skew margin above the floor');
    assert.ok(expires - before <= MAX_MS);
  });

  it('computes expiresAt per request, not once at load', async () => {
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ id: 'ch_abc', redirectUrl: 'https://c.yoco.com/checkout/ch_abc', status: 'created', processingMode: 'live' });
    };
    const realNow = Date.now;
    try {
      const t0 = Date.UTC(2026, 11, 4, 9, 0, 0, 500);
      Date.now = () => t0;
      await charge(request({ amountInCents: 15000 }));
      Date.now = () => t0 + 2 * 60 * 60 * 1000;
      await charge(request({ amountInCents: 15000 }));
    } finally {
      Date.now = realNow;
    }
    assert.equal(bodies[0].expiresAt, '2026-12-04T10:00:00Z');
    assert.equal(bodies[1].expiresAt, '2026-12-04T12:00:00Z');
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

describe('edge cases from docs/yoco-behaviour.md (real SQLite, real migrations)', () => {
  const PAYMENT = 'p_edge1';
  const ATTEMPT_ROW = { ...storedAttempt(), attempted_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' };
  const paidRow = () => [{ ...ATTEMPT_ROW, status: 'succeeded', payment_id: PAYMENT }];
  const paid = (id, metadata = { attemptId: ATTEMPT, checkoutId: 'ch_abc' }, extra = {}) => ({
    id,
    type: 'payment.succeeded',
    payload: { id: PAYMENT, amount: 15000, currency: 'ZAR', mode: 'live', status: 'succeeded', metadata, ...extra },
  });
  const expired = (id) => ({
    id,
    type: 'checkout.expired',
    payload: { id: 'ch_abc', type: 'checkout', status: 'expired', amount: 15000, currency: 'ZAR', metadata: { attemptId: ATTEMPT } },
  });
  const refund = (type, id, amount, extra = {}) => ({
    id: `evt_${id}`,
    type,
    payload: { id, type: 'refund', status: type === 'refund.succeeded' ? 'succeeded' : 'failed', amount, currency: 'ZAR', mode: 'live', metadata: { checkoutId: 'ch_abc' }, ...extra },
  });
  // GET /api/checkouts/{id} as Yoco would answer for one of our checkouts.
  const ourCheckout = (overrides = {}) => ({
    id: 'ch_abc',
    status: 'completed',
    amount: 15000,
    currency: 'ZAR',
    paymentId: PAYMENT,
    processingMode: 'live',
    externalId: ATTEMPT,
    metadata: { attemptId: ATTEMPT, source: 'greendegree.org' },
    ...overrides,
  });
  const yocoAnswers = (answer) => {
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'ch_abc', redirectUrl: 'https://c.yoco.com/checkout/ch_abc', status: 'created', processingMode: 'live' });
      return typeof answer === 'function' ? answer(url) : answer.clone();
    };
  };
  const confirmWith = async (db, signal, checkout) => {
    globalThis.fetch = async () => jsonResponse({ id: 'ch_abc', amount: 15000, ...checkout });
    const res = await confirm(post('https://greendegree.org/api/confirm', { attemptId: ATTEMPT, signal }, d1Env(db)));
    return (await res.json()).status;
  };
  const netCents = (db) => db.rows.filter((r) => r.status === 'succeeded').reduce((sum, r) => sum + r.amount_cents - r.refunded_cents, 0);

  describe('payment.succeeded with no row (fix a)', () => {
    it('charge-time insert failed: the webhook writes the row once; redeliveries never double-count', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        db.failInserts = true;
        yocoAnswers(jsonResponse(ourCheckout()));
        const res = await charge(request({ amountInCents: 15000 }, { db }));
        assert.equal(res.status, 200, 'donor still reaches Yoco');
        const { attemptId } = await res.json();
        assert.equal(db.rows.length, 0);

        db.failInserts = false;
        yocoAnswers(jsonResponse(ourCheckout({ externalId: attemptId, metadata: { attemptId, source: 'greendegree.org' } })));
        const event = paid('evt_rec', { attemptId, checkoutId: 'ch_abc' });
        assert.equal((await sendWebhook(db, event)).status, 200);
        assert.equal(db.rows.length, 1);
        const row = db.rows[0];
        assert.equal(row.attempt_id, attemptId);
        assert.equal(row.checkout_id, 'ch_abc');
        assert.equal(row.payment_id, PAYMENT);
        assert.equal(row.amount_cents, 15000);
        assert.equal(row.status, 'succeeded');
        assert.equal(row.provider_status, 'completed');
        assert.equal(row.processing_mode, 'live');
        assert.equal(row.last_source, 'webhook');

        assert.equal((await sendWebhook(db, event)).status, 200);
        assert.equal((await sendWebhook(db, paid('evt_rec2', { attemptId, checkoutId: 'ch_abc' }))).status, 200);
        assert.equal(db.rows.length, 1);
        assert.equal(netCents(db), 15000);
      });
    });

    it('two deliveries racing the insert leave one row', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        yocoAnswers(jsonResponse(ourCheckout()));
        const [a, b] = await Promise.all([sendWebhook(db, paid('evt_r1')), sendWebhook(db, paid('evt_r2'))]);
        assert.deepEqual([a.status, b.status], [200, 200]);
        assert.equal(db.rows.length, 1);
        assert.equal(netCents(db), 15000);
      });
    });

    it('a D1 failure at webhook time is retried (503), then lands once', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        db.failInserts = true;
        yocoAnswers(jsonResponse(ourCheckout()));
        assert.equal((await sendWebhook(db, paid('evt_t'))).status, 503);
        db.failInserts = false;
        assert.equal((await sendWebhook(db, paid('evt_t'))).status, 200);
        assert.equal(db.rows.length, 1);
      });
    });

    it('recovers attemptId from the checkout when the event metadata lacks it', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        yocoAnswers(jsonResponse(ourCheckout()));
        assert.equal((await sendWebhook(db, paid('evt_m', { checkoutId: 'ch_abc' }))).status, 200);
        assert.equal(db.rows[0].attempt_id, ATTEMPT);
      });
    });

    it('not our checkout (404, or source is not greendegree.org): 200 and no row, never a retry', async () => {
      await quiet(async () => {
        for (const answer of [
          jsonResponse({ description: 'Checkout not found' }, 404),
          jsonResponse(ourCheckout({ metadata: { orderId: 'shop-1' }, externalId: null })),
          jsonResponse(ourCheckout({ metadata: { attemptId: ATTEMPT } })),
        ]) {
          const db = sqliteDb();
          yocoAnswers(answer);
          assert.equal((await sendWebhook(db, paid('evt_o'))).status, 200);
          assert.equal(db.rows.length, 0);
        }
      });
    });

    it('Yoco unreachable or 5xx: retry, because it may be ours', async () => {
      await quiet(async () => {
        for (const answer of [() => { throw new Error('network'); }, () => jsonResponse({}, 502)]) {
          const db = sqliteDb();
          yocoAnswers(answer);
          assert.equal((await sendWebhook(db, paid('evt_d'))).status, 503);
          assert.equal(db.rows.length, 0);
        }
      });
    });

    it('checkout not yet completed: retry; then completed: insert', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        yocoAnswers(jsonResponse(ourCheckout({ status: 'processing' })));
        assert.equal((await sendWebhook(db, paid('evt_lag'))).status, 503);
        yocoAnswers(jsonResponse(ourCheckout()));
        assert.equal((await sendWebhook(db, paid('evt_lag'))).status, 200);
        assert.equal(db.rows.length, 1);
      });
    });

    it('refuses an event whose amount, attempt, currency, payment id, or mode disagree', async () => {
      await quiet(async () => {
        const cases = [
          [paid('evt_x1', undefined, { amount: 100 }), ourCheckout()],
          [paid('evt_x2'), ourCheckout({ amount: 30000 })],
          [paid('evt_x3', { attemptId: '33333333-3333-4333-8333-333333333333', checkoutId: 'ch_abc' }), ourCheckout()],
          [paid('evt_x4', undefined, { currency: 'USD' }), ourCheckout()],
          [paid('evt_x5', undefined, { id: 'not-a-payment' }), ourCheckout()],
          [paid('evt_x6', undefined, { mode: 'test' }), ourCheckout()],
          [paid('evt_x7'), ourCheckout({ processingMode: 'test' })],
          [paid('evt_x8', undefined, { metadata: undefined }), ourCheckout()],
        ];
        for (const [event, checkout] of cases) {
          const db = sqliteDb();
          yocoAnswers(jsonResponse(checkout));
          assert.equal((await sendWebhook(db, event)).status, 200, event.id);
          assert.equal(db.rows.length, 0, event.id);
        }
      });
    });

    it('test mode end to end (test key, test checkout, test event) is recorded as test', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        yocoAnswers(jsonResponse(ourCheckout({ processingMode: 'test' })));
        await sendWebhook(db, paid('evt_test', undefined, { mode: 'test' }), { YOCO_SECRET_KEY: 'sk_test_ABC123' });
        assert.equal(db.rows[0].processing_mode, 'test');
      });
    });
  });

  describe('ordering, duplicates, returns', () => {
    it('an unmatched expiry is acknowledged, not retried for 28 hours', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        assert.equal((await sendWebhook(db, expired('evt_e0'))).status, 200);
        assert.equal(db.rows.length, 0);
      });
    });

    it('webhook before the donor returns: the return neither changes nor duplicates the row', async () => {
      const db = sqliteDb([ATTEMPT_ROW]);
      await sendWebhook(db, paid('evt_first'));
      for (const [signal, status] of [['success', 'completed'], ['cancel', 'completed'], ['failure', 'processing']]) {
        assert.equal(await confirmWith(db, signal, { status, paymentId: PAYMENT }), 'succeeded');
      }
      assert.equal(db.rows.length, 1);
      assert.equal(db.rows[0].status, 'succeeded');
    });

    it('expiry after payment stays paid; payment after expiry becomes paid', async () => {
      const paidFirst = sqliteDb([ATTEMPT_ROW]);
      await sendWebhook(paidFirst, paid('evt_p1'));
      await sendWebhook(paidFirst, expired('evt_e1'));
      assert.equal(paidFirst.rows[0].status, 'succeeded');
      assert.equal(paidFirst.rows[0].provider_status, 'completed');

      const expiredFirst = sqliteDb([ATTEMPT_ROW]);
      await sendWebhook(expiredFirst, expired('evt_e2'));
      assert.equal(expiredFirst.rows[0].status, 'abandoned');
      await sendWebhook(expiredFirst, paid('evt_p2'));
      assert.equal(expiredFirst.rows[0].status, 'succeeded');
    });

    it('failed then retried on the same checkout ends succeeded', async () => {
      const db = sqliteDb([ATTEMPT_ROW]);
      assert.equal(await confirmWith(db, 'failure', { status: 'started', paymentId: null }), 'failed');
      await sendWebhook(db, paid('evt_retry'));
      assert.equal(db.rows[0].status, 'succeeded');
      assert.equal(db.rows[0].error_code, '');
    });

    it('cancel, then expiry, then a late payment', async () => {
      const db = sqliteDb([ATTEMPT_ROW]);
      assert.equal(await confirmWith(db, 'cancel', { status: 'started', paymentId: null }), 'cancelled');
      await sendWebhook(db, expired('evt_e3'));
      assert.equal(db.rows[0].status, 'abandoned');
      await sendWebhook(db, paid('evt_p3'));
      assert.equal(db.rows[0].status, 'succeeded');
    });
  });

  describe('refunds', () => {
    it('full refund: one payment_refunds row, refunded_cents = amount, status stays succeeded, redelivery is a no-op', async () => {
      await quiet(async () => {
        const db = sqliteDb(paidRow());
        const event = refund('refund.succeeded', 'rfd_1', 15000, { refundableAmount: 0 });
        assert.equal((await sendWebhook(db, event)).status, 200);
        assert.equal((await sendWebhook(db, event)).status, 200);
        assert.equal((await sendWebhook(db, { ...event, id: 'evt_other_delivery' })).status, 200);
        assert.equal(db.refunds.length, 1);
        assert.equal(db.refunds[0].refundable_cents, 0);
        assert.equal(db.rows[0].refunded_cents, 15000);
        assert.equal(db.rows[0].status, 'succeeded');
        assert.equal(netCents(db), 0);
      });
    });

    it('partial refunds add up and are capped; a failed refund moves no money', async () => {
      await quiet(async () => {
        const db = sqliteDb(paidRow());
        await sendWebhook(db, refund('refund.succeeded', 'rfd_a', 5000));
        await sendWebhook(db, refund('refund.failed', 'rfd_b', 5000, { failureReason: 'Insufficient balance' }));
        assert.equal(db.rows[0].refunded_cents, 5000);
        assert.match(db.rows[0].history, /refund_failed rfd_b Insufficient balance/);
        await sendWebhook(db, refund('refund.succeeded', 'rfd_c', 5000));
        assert.equal(db.rows[0].refunded_cents, 10000);
        await sendWebhook(db, refund('refund.succeeded', 'rfd_d', 9000));
        assert.equal(db.rows[0].refunded_cents, 15000);
        assert.equal(db.refunds.length, 3);
      });
    });

    it('concurrent refund events both count', async () => {
      await quiet(async () => {
        const db = sqliteDb(paidRow());
        const results = await Promise.all([
          sendWebhook(db, refund('refund.succeeded', 'rfd_x', 4000)),
          sendWebhook(db, refund('refund.succeeded', 'rfd_y', 6000)),
          sendWebhook(db, refund('refund.succeeded', 'rfd_x', 4000)),
        ]);
        assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
        assert.equal(db.rows[0].refunded_cents, 10000);
      });
    });

    it('a refund that beats its payment is retried, then lands after the payment', async () => {
      await quiet(async () => {
        const db = sqliteDb([ATTEMPT_ROW]);
        const early = refund('refund.succeeded', 'rfd_early', 15000);
        assert.equal((await sendWebhook(db, early)).status, 503, 'row is still created');
        assert.equal(db.refunds.length, 0);
        await sendWebhook(db, paid('evt_late_pay'));
        assert.equal((await sendWebhook(db, early)).status, 200);
        assert.equal(db.rows[0].refunded_cents, 15000);

        // No row at all yet (charge-time insert failed): ours, so retry.
        const empty = sqliteDb();
        yocoAnswers(jsonResponse(ourCheckout()));
        assert.equal((await sendWebhook(empty, early)).status, 503);
        await sendWebhook(empty, paid('evt_pay2'));
        assert.equal((await sendWebhook(empty, early)).status, 200);
        assert.equal(empty.rows[0].refunded_cents, 15000);
      });
    });

    it('an unmatched refund: retried if it could be ours, acknowledged if it is not', async () => {
      await quiet(async () => {
        const db = sqliteDb();
        yocoAnswers(jsonResponse({ description: 'Checkout not found' }, 404));
        assert.equal((await sendWebhook(db, refund('refund.succeeded', 'rfd_f', 100))).status, 200);
        yocoAnswers(jsonResponse(ourCheckout({ metadata: { orderId: 'shop' }, externalId: null })));
        assert.equal((await sendWebhook(db, refund('refund.succeeded', 'rfd_g', 100))).status, 200);
        yocoAnswers(() => { throw new Error('network'); });
        assert.equal((await sendWebhook(db, refund('refund.succeeded', 'rfd_h', 100))).status, 503);
        assert.equal((await sendWebhook(db, refund('refund.succeeded', 'rfd_i', 100, { metadata: { attemptId: ATTEMPT } }))).status, 503);
        assert.equal((await sendWebhook(db, refund('refund.succeeded', 'rfd_j', 100, { metadata: {} }))).status, 200);
      });
    });

    it('before migration 0002: donations still work, refunds return 503 for Yoco to retry', async () => {
      await quiet(async () => {
        const db = sqliteDb([], { migrations: ['0001_create_payment_attempts.sql'] });
        yocoAnswers(jsonResponse(ourCheckout()));
        const res = await charge(request({ amountInCents: 15000 }, { db }));
        assert.equal(res.status, 200);
        const { attemptId } = await res.json();
        assert.equal(db.rows[0].status, 'created');
        yocoAnswers(jsonResponse(ourCheckout({ externalId: attemptId, metadata: { attemptId, source: 'greendegree.org' } })));
        assert.equal(await confirmAs(db, attemptId), 'succeeded');
        assert.equal((await sendWebhook(db, paid('evt_pre', { attemptId, checkoutId: 'ch_abc' }))).status, 200);
        assert.equal((await sendWebhook(db, refund('refund.succeeded', 'rfd_pre', 15000))).status, 503);
      });
    });
  });

  async function confirmAs(db, attemptId) {
    const res = await confirm(post('https://greendegree.org/api/confirm', { attemptId, signal: 'success' }, d1Env(db)));
    return (await res.json()).status;
  }
});

describe('donate page', () => {
  it('Back from Yoco (pageshow) re-enables a button the click had disabled', async () => {
    const page = loadDonateScript();
    const cta = page.el('dn-cta');
    assert.equal(cta.disabled, false);
    page.click('dn-cta');
    assert.equal(page.fetches.length, 0, 'the donate button only opens the optional details step');
    page.click('dn-skip');
    assert.equal(cta.disabled, true, 'click disables while /api/charge runs');
    await page.settle();
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
    assert.equal(cta.disabled, true, 'still disabled as the page is left for Yoco');

    page.fire(page.window, 'pageshow', { persisted: true });
    assert.equal(cta.disabled, false);
    assert.equal(cta.style.opacity, '');
  });

  it('skip goes straight to Yoco and sends no donor details', async () => {
    const page = loadDonateScript();
    page.el('dn-name').value = 'typed then skipped';
    page.click('dn-cta');
    page.click('dn-skip');
    await page.settle();
    assert.deepEqual(page.fetches.map((call) => call.url), ['/api/charge']);
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });

  it('continue with details: charge first, then /api/donor keyed by the attempt, then Yoco', async () => {
    const page = loadDonateScript();
    page.click('dn-cta');
    page.el('dn-name').value = '  Thandi  ';
    page.el('dn-contact').value = 'thandi@example.org';
    page.fire(page.el('dn-details'), 'submit');
    await page.settle();
    assert.deepEqual(page.fetches.map((call) => call.url), ['/api/charge', '/api/donor']);
    assert.deepEqual(JSON.parse(page.fetches[1].init.body), { attemptId: ATTEMPT, name: 'Thandi', contact: 'thandi@example.org' });
    assert.equal(page.fetches[1].init.keepalive, true);
    assert.deepEqual(JSON.parse(page.fetches[0].init.body), { amountInCents: 75000 }, 'charge body is unchanged');
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });

  it('a mistyped contact asks to fix or clear it; clearing it lets the donation through', async () => {
    const page = loadDonateScript();
    page.click('dn-cta');
    page.el('dn-contact').value = 'not a contact';
    page.fire(page.el('dn-details'), 'submit');
    assert.equal(page.fetches.length, 0);
    assert.match(page.el('dn-contact-error').textContent, /clear it to stay anonymous/);
    page.el('dn-contact').value = '';
    page.fire(page.el('dn-details'), 'submit');
    await page.settle();
    assert.deepEqual(page.fetches.map((call) => call.url), ['/api/charge']);
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });

  it('saves the count before leaving for Yoco', async () => {
    const page = loadDonateScript();
    page.click('dn-inc');
    page.click('dn-cta');
    page.click('dn-skip');
    await page.settle();
    assert.equal(page.storage.gd_count, '6');
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });

  it('wheel and arrow keys belong to the page, not the count', () => {
    const page = loadDonateScript();
    page.fire(page.document, 'keydown', { key: 'ArrowUp' });
    page.fire(page.document, 'wheel', { deltaY: 400 });
    assert.equal(String(page.el('dn-count').textContent), '5');
    assert.equal(page.listenerCount(page.document, 'wheel'), 0);
  });

  it('a −/+ click moves one step (mousedown does not double it)', () => {
    const page = loadDonateScript();
    page.fire(page.el('dn-inc'), 'mousedown');
    page.fire(page.el('dn-inc'), 'mouseup');
    page.click('dn-inc');
    assert.equal(String(page.el('dn-count').textContent), '6');
  });

  it('?failed=true: inline failure with the declined message, amount restored, focus on the note', () => {
    const page = loadDonateScript({ search: '?failed=true', storage: { gd_count: '12' } });
    assert.ok(page.el('dn-stage').classes.has('is-failed'));
    assert.match(page.el('dn-fail-sub').textContent, /^Nothing was taken from your account/);
    assert.equal(String(page.el('dn-count').textContent), '12');
    assert.equal(page.el('dn-cta-amount').textContent, 'R1 800');
    assert.equal(page.focused, 'dn-fail-title');
    assert.equal(page.storage.gd_count, undefined, 'saved count is cleared once read');
    page.click('dn-fail-retry');
    assert.ok(!page.el('dn-stage').classes.has('is-failed'));
    assert.equal(page.focused, 'dn-cta');
  });

  it('a 503 from /api/charge shows the card-unavailable message inline', async () => {
    const page = loadDonateScript({ chargeStatus: 503 });
    page.click('dn-cta');
    page.click('dn-skip');
    await page.settle();
    assert.ok(page.el('dn-stage').classes.has('is-failed'));
    assert.match(page.el('dn-fail-sub').textContent, /^Card payments aren’t available right now/);
    assert.equal(page.el('dn-cta').disabled, false);
  });

  it('?donated=true: thanks with the restored count and hides other ways to donate', () => {
    const one = loadDonateScript({ search: '?donated=true', storage: { gd_count: '1' } });
    assert.equal(one.el('dn-success-sub').textContent, 'Your 1 pencil case is on its way.');
    assert.equal(one.el('give-other').hidden, true);
    assert.ok(one.el('dn-stage').classes.has('is-done'));

    const many = loadDonateScript({ search: '?donated=true', storage: { gd_count: '7' } });
    assert.equal(many.el('dn-success-sub').textContent, 'Your 7 pencil cases are on their way.');

    const lost = loadDonateScript({ search: '?donated=true' });
    assert.equal(lost.el('dn-success-sub').textContent, 'Your donation is on its way.');
  });

  it('?cancelled=true restores the amount without the failure state', () => {
    const page = loadDonateScript({ search: '?cancelled=true', storage: { gd_count: '20' } });
    assert.equal(String(page.el('dn-count').textContent), '20');
    assert.ok(!page.el('dn-stage').classes.has('is-failed'));
    assert.equal(page.focused, '', 'focus is not moved');
  });

  it('a stale saved count is ignored on a plain visit', () => {
    const page = loadDonateScript({ storage: { gd_count: '30' } });
    assert.equal(String(page.el('dn-count').textContent), '5');
    assert.equal(page.storage.gd_count, undefined);
  });

  describe('Back-arrow loop (Yoco sits behind the return page)', () => {
    const YOCO_BEHIND = { canGoBack: false, canGoForward: false };
    const returnUrl = (flag) => `?${flag}=true&attempt=${ATTEMPT}`;
    const confirms = (page) => page.fetches.filter((call) => call.url === '/api/confirm');
    const went = (page) => page.history.filter(([kind]) => kind === 'go');

    for (const [flag, signal] of [['cancelled', 'cancel'], ['failed', 'failure'], ['donated', 'success']]) {
      it(`?${flag}: first return confirms once, cleans the URL and stays put`, () => {
        const page = loadDonateScript({ search: returnUrl(flag), navigation: YOCO_BEHIND });
        assert.equal(confirms(page).length, 1);
        assert.deepEqual(JSON.parse(confirms(page)[0].init.body), { attemptId: ATTEMPT, signal });
        assert.deepEqual(page.history.filter(([kind]) => kind === 'replaceState').length, 1);
        assert.deepEqual(went(page), [], 'a fresh return never navigates');
        assert.deepEqual(JSON.parse(page.storage.gd_returns), [`${ATTEMPT}:${signal}`]);
      });

      it(`?${flag}: Yoco bouncing Back to the same return steps over Yoco, no second confirm, no charge`, () => {
        const first = loadDonateScript({ search: returnUrl(flag), navigation: YOCO_BEHIND });
        const again = loadDonateScript({ search: returnUrl(flag), storage: first.storage, navigation: YOCO_BEHIND });
        assert.equal(confirms(again).length, 0);
        assert.ok(!again.fetches.some((call) => call.url === '/api/charge'), 'never starts a payment');
        assert.deepEqual(went(again), [['go', -2]]);
        assert.equal(again.redirectedTo, '');
      });
    }

    it('cancel then a real payment on the same checkout: both outcomes are recorded, no skip', () => {
      const cancelled = loadDonateScript({ search: returnUrl('cancelled'), navigation: YOCO_BEHIND });
      const paid = loadDonateScript({ search: returnUrl('donated'), storage: cancelled.storage, navigation: YOCO_BEHIND });
      assert.equal(confirms(paid).length, 1);
      assert.equal(JSON.parse(confirms(paid)[0].init.body).signal, 'success');
      assert.deepEqual(went(paid), []);
      assert.ok(paid.el('dn-success').classes.has('is-shown'));
    });

    it('a repeat return stays put when the history shape is not certain', () => {
      const first = loadDonateScript({ search: returnUrl('cancelled') });
      for (const navigation of [undefined, { canGoBack: false, canGoForward: true }, { canGoBack: true, canGoForward: false }]) {
        const again = loadDonateScript({ search: returnUrl('cancelled'), storage: first.storage, navigation });
        assert.deepEqual(went(again), [], JSON.stringify(navigation));
        assert.equal(confirms(again).length, 0);
      }
    });

    it('a bounce still shows the outcome and restores the amount, in case the skip is a no-op', () => {
      const first = loadDonateScript({ search: returnUrl('failed'), storage: { gd_count: '9' }, navigation: YOCO_BEHIND });
      const again = loadDonateScript({ search: returnUrl('failed'), storage: { ...first.storage, gd_count: '9' }, navigation: YOCO_BEHIND });
      assert.ok(again.el('dn-stage').classes.has('is-failed'));
      assert.equal(String(again.el('dn-count').textContent), '9');
    });

    it('a plain visit or a bfcache restore never navigates or charges', () => {
      const page = loadDonateScript({ storage: { gd_returns: JSON.stringify([`${ATTEMPT}:cancel`]) }, navigation: YOCO_BEHIND });
      page.fire(page.window, 'pageshow', { persisted: true });
      assert.deepEqual(page.history, []);
      assert.deepEqual(page.fetches, []);
    });

    it('keeps only the last 10 handled returns and survives junk in storage', () => {
      const junk = loadDonateScript({ search: returnUrl('cancelled'), storage: { gd_returns: '{oops' } });
      assert.deepEqual(JSON.parse(junk.storage.gd_returns), [`${ATTEMPT}:cancel`]);
      const full = Array.from({ length: 10 }, (_, i) => `old-${i}:cancel`);
      const page = loadDonateScript({ search: returnUrl('cancelled'), storage: { gd_returns: JSON.stringify(full) } });
      const kept = JSON.parse(page.storage.gd_returns);
      assert.equal(kept.length, 10);
      assert.equal(kept.at(-1), `${ATTEMPT}:cancel`);
    });
  });

  it('a failing /api/donor still goes to Yoco', async () => {
    const page = loadDonateScript({ donorFails: true });
    page.click('dn-cta');
    page.el('dn-name').value = 'Sipho';
    page.fire(page.el('dn-details'), 'submit');
    await page.settle();
    assert.equal(page.redirectedTo, 'https://c.yoco.com/checkout/ch_abc');
  });
});

/**
 * Runs the real inline script from donate.astro in a VM with a minimal DOM:
 * just what the script touches, recording listeners so tests can fire them.
 */
function loadDonateScript({ donorFails = false, search = '', storage = {}, chargeStatus = 200, navigation } = {}) {
  const source = readFileSync(new URL('../src/pages/donate.astro', import.meta.url), 'utf8');
  const script = /<script is:inline>([\s\S]*?)<\/script>/.exec(source)[1];
  const listeners = new Map();
  const on = (target) => (type, fn) => {
    if (!listeners.has(target)) listeners.set(target, {});
    (listeners.get(target)[type] ||= []).push(fn);
  };
  const elements = {};
  const el = (id) => {
    if (!elements[id]) {
      const node = {
        id,
        disabled: false,
        value: '',
        textContent: '',
        style: {},
        classes: new Set(),
        classList: {
          add: (c) => node.classes.add(c),
          remove: (c) => node.classes.delete(c),
          contains: (c) => node.classes.has(c),
          toggle: (c, on) => (on ?? !node.classes.has(c)) ? node.classes.add(c) : node.classes.delete(c),
        },
        setAttribute() {},
        getAttribute: () => null,
        scrollIntoView() {},
        focus() { page.focused = id; },
        querySelector: () => el(`${id}-child`),
        querySelectorAll: () => [],
      };
      node.addEventListener = on(node);
      elements[id] = node;
    }
    return elements[id];
  };
  const pending = [];
  const page = { redirectedTo: '', fetches: [], focused: '', storage: { ...storage }, history: [] };
  const window = {
    location: { search, pathname: '/donate', replace: (url) => { page.redirectedTo = url; } },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    navigation,
  };
  window.addEventListener = on(window);
  const document = { getElementById: el, querySelector: (sel) => el(sel), querySelectorAll: () => [] };
  document.addEventListener = on(document);
  const context = {
    window,
    document,
    history: {
      replaceState: (state, title, url) => { page.history.push(['replaceState', url]); },
      go: (delta) => { page.history.push(['go', delta]); },
    },
    sessionStorage: {
      getItem: (key) => (key in page.storage ? page.storage[key] : null),
      setItem: (key, value) => { page.storage[key] = String(value); },
      removeItem: (key) => { delete page.storage[key]; },
    },
    URLSearchParams,
    Promise,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    console,
    fetch: (url, init) => {
      page.fetches.push({ url, init });
      if (url === '/api/donor' && donorFails) {
        const failed = Promise.reject(new Error('offline'));
        pending.push(failed.catch(() => {}));
        return failed;
      }
      if (url === '/api/charge' && chargeStatus !== 200) {
        const p = Promise.resolve({ ok: false, status: chargeStatus, json: async () => ({ error: 'unavailable' }) });
        pending.push(p);
        return p;
      }
      const p = Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ redirectUrl: 'https://c.yoco.com/checkout/ch_abc', attemptId: ATTEMPT }),
      });
      pending.push(p);
      return p;
    },
  };
  vm.runInNewContext(script, context);
  return Object.assign(page, {
    window,
    document,
    el,
    listenerCount: (target, type) => (listeners.get(target)?.[type] || []).length,
    fire(target, type, event = {}) {
      for (const fn of listeners.get(target)?.[type] || []) fn({ preventDefault() {}, ...event });
    },
    click(id) { this.fire(el(id), 'click'); },
    async settle() {
      await Promise.all(pending);
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  });
}

/** A D1-shaped wrapper over node:sqlite with the repo's real migrations applied. */
function sqliteDb(seed = [], { migrations = ['0001_create_payment_attempts.sql', '0002_add_refunded_cents.sql'] } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of migrations) sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = {
    failInserts: false,
    get rows() { return sqlite.prepare('SELECT * FROM payment_attempts ORDER BY attempted_at').all().map((r) => ({ ...r })); },
    get refunds() {
      try { return sqlite.prepare('SELECT * FROM payment_refunds').all().map((r) => ({ ...r })); } catch { return []; }
    },
    prepare(sql) {
      let binds = [];
      const statement = {
        bind(...values) {
          binds = values;
          return statement;
        },
        runSync() {
          if (db.failInserts && /^\s*INSERT INTO payment_attempts/i.test(sql)) throw new Error('D1_ERROR: simulated outage');
          const info = sqlite.prepare(sql).run(...binds);
          return { success: true, meta: { changes: Number(info.changes) } };
        },
        async run() {
          return statement.runSync();
        },
        async first() {
          const row = sqlite.prepare(sql).get(...binds);
          return row ? { ...row } : null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...binds).map((r) => ({ ...r })) };
        },
      };
      return statement;
    },
    // D1 runs a batch as one transaction and rolls it all back on error.
    async batch(statements) {
      // Synchronous on purpose: nothing else can interleave, as with D1.
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
  for (const row of seed) {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT INTO payment_attempts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }
  return db;
}

async function quiet(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    await fn();
  } finally {
    console.error = original;
  }
}

async function sendWebhook(db, event, extraEnv = {}) {
  const rawKey = Buffer.from('test-webhook-secret-key!!');
  const secret = `whsec_${rawKey.toString('base64')}`;
  return webhook({ request: signedRequest(secret, rawKey, event), env: { ...d1Env(db, extraEnv), YOCO_WEBHOOK_SECRET: secret } });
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

function createDb(seed = [], options = {}) {
  const rows = seed.map((row) => ({ ...row }));
  const updates = [];
  return {
    rows,
    updates,
    options,
    prepare(sql) {
      let binds = [];
      const statement = {
        bind(...values) {
          binds = values;
          return statement;
        },
        async run() {
          if (/^\s*INSERT/i.test(sql)) {
            if (options.failInsert) throw new Error('D1_ERROR: simulated outage');
            const cols = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map((col) => col.trim());
            const row = {};
            cols.forEach((col, index) => { row[col] = binds[index]; });
            // Same unique indexes as migration 0001.
            const clash = rows.some((item) => item.tenant_id === row.tenant_id
              && (item.attempt_id === row.attempt_id || (row.checkout_id && item.checkout_id === row.checkout_id)));
            if (clash) throw new Error('D1_ERROR: UNIQUE constraint failed');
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
