import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { onRequestPost as webhook } from '../functions/api/yoco-webhook.js';
import {
  ADMIN_URL,
  DONATIONS_FROM,
  DONATIONS_TO,
  buildDonationEmail,
  firstName,
  formatRand,
  formatWhen,
  pencilCases,
} from '../lib/donation-notify.js';

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const CHECKOUT = 'ch_abc123';
const RESEND_KEY = 're_test_key';
const MIGRATIONS = [
  '0001_create_payment_attempts.sql',
  '0002_add_refunded_cents.sql',
  '0003_add_donor_details.sql',
  '0004_add_payment_rechecks.sql',
  '0005_add_client_device.sql',
  '0006_add_donation_references.sql',
  '0007_add_notified_at.sql',
];

// Every clock read in this file (row times, webhook signature timestamp, the
// ledger's updated_at, the claim) sees the same fixed instant, so no test
// depends on when, or how fast, it runs. Only Date is faked; real timers stay.
const NOW = '2026-12-05T12:32:00.000Z';

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
});

afterEach(() => {
  mock.timers.reset();
  delete globalThis.fetch;
});

describe('donation email content', () => {
  it('reads like "New donation: R150, 1 pencil case" with first name, time and admin link', () => {
    const email = buildDonationEmail({
      amountInCents: 15000,
      donorName: 'Thandi Mokoena',
      processingMode: 'live',
      at: new Date('2026-12-05T12:32:00Z'),
    });
    assert.equal(email.from, DONATIONS_FROM);
    assert.deepEqual(email.to, [DONATIONS_TO]);
    assert.equal(email.to[0], 'donations@greendegree.org');
    assert.match(email.from, /<donations@mail\.greendegree\.org>$/);
    assert.equal(email.subject, 'New donation: R150, 1 pencil case');
    assert.match(email.text, /^Amount: R150, 1 pencil case$/m);
    assert.match(email.text, /^From: Thandi$/m);
    assert.match(email.text, /^When: Sat 5 Dec 2026, 14:32$/m, 'Cape Town time');
    assert.ok(email.text.includes(ADMIN_URL));
    assert.equal(email.text.includes('Mokoena'), false, 'first name only');
    assert.equal(email.html, undefined, 'plain text only');
    assert.equal(email.reply_to, undefined);
  });

  it('says Anonymous when no name was left', () => {
    for (const donorName of [null, undefined, '', '   ']) {
      assert.match(buildDonationEmail({ amountInCents: 15000, donorName }).text, /^From: Anonymous$/m);
    }
  });

  it('marks Yoco test-mode payments so nobody counts them', () => {
    const email = buildDonationEmail({ amountInCents: 30000, processingMode: 'test' });
    assert.equal(email.subject, '[test] New donation: R300, 2 pencil cases');
    assert.match(email.text, /TEST donation/);
  });

  it('formats amounts and pencil cases', () => {
    assert.equal(formatRand(15000), 'R150');
    assert.equal(formatRand(750000), 'R7 500');
    assert.equal(formatRand(15050), 'R150.50');
    assert.equal(formatRand(undefined), 'R?');
    assert.equal(pencilCases(15000), '1 pencil case');
    assert.equal(pencilCases(750000), '50 pencil cases');
    assert.equal(pencilCases(20000), '');
    assert.equal(buildDonationEmail({ amountInCents: 20000 }).subject, 'New donation: R200');
  });

  it('keeps the first name one header-safe word', () => {
    assert.equal(firstName('  anne\r\nBcc: x@example.com'), 'anne');
    assert.equal(firstName('<script>Bob'), 'scriptBob');
    assert.equal(firstName('x'.repeat(80)).length, 40);
    assert.equal(formatWhen(new Date('2026-01-01T22:05:00Z')), 'Fri 2 Jan 2026, 00:05');
  });
});

describe('donation email from the webhook', () => {
  it('sends one email per paid attempt, in waitUntil, with no contact details', async () => {
    const db = sqliteDb([attempt({ donor_name: 'Thandi Mokoena', donor_contact: 'thandi@example.com' })]);
    const resend = mockResend();

    const first = await deliver(db, succeeded('evt_1'));
    assert.equal(first.res.status, 200);
    assert.equal(first.waits.length, 1, 'email runs in waitUntil');
    await Promise.all(first.waits);

    assert.equal(resend.calls.length, 1);
    const call = resend.calls[0];
    assert.equal(call.headers.Authorization, `Bearer ${RESEND_KEY}`);
    assert.equal(call.headers['Idempotency-Key'], `donation-notify/${ATTEMPT}`);
    assert.equal(call.body.subject, 'New donation: R150, 1 pencil case');
    assert.match(call.body.text, /^From: Thandi$/m);
    const sent = JSON.stringify(call.body);
    assert.equal(sent.includes('thandi@example.com'), false);
    assert.equal(sent.includes('Mokoena'), false);
    assert.ok(db.row().notified_at);
    assert.equal(db.row().status, 'succeeded');
    assert.equal(db.row().updated_at, NOW);
    assert.match(call.body.text, /^When: Sat 5 Dec 2026, 14:32$/m);

    // Yoco redelivers the same event, then sends a second succeeded event.
    for (const id of ['evt_1', 'evt_2']) {
      const again = await deliver(db, succeeded(id));
      assert.equal(again.res.status, 200);
      await Promise.all(again.waits);
    }
    assert.equal(resend.calls.length, 1, 'never a second email');
  });

  it('"When" is the payment time from the ledger, not the send time', async () => {
    const db = sqliteDb([attempt({ status: 'succeeded', updated_at: '2026-12-05T08:15:00.000Z' })]);
    const resend = mockResend();
    const { notifyDonation } = await import('../lib/donation-notify.js');
    const out = await quiet(() => notifyDonation(
      { DB: db, RESEND_API_KEY: RESEND_KEY },
      succeeded('evt_1'),
      new Date('2026-12-05T20:00:00Z'),
    ));
    assert.equal(out.sent, true);
    assert.match(resend.calls[0].body.text, /^When: Sat 5 Dec 2026, 10:15$/m);
    assert.equal(db.row().updated_at, '2026-12-05T08:15:00.000Z', 'the claim leaves updated_at alone');
  });

  it('two deliveries at once still send one email', async () => {
    const db = sqliteDb([attempt()]);
    const resend = mockResend();
    const [a, b] = await Promise.all([deliver(db, succeeded('evt_1')), deliver(db, succeeded('evt_1'))]);
    await Promise.all([...a.waits, ...b.waits]);
    assert.equal(resend.calls.length, 1);
  });

  it('a Resend failure never fails the webhook; the email is lost and only logged', async () => {
    const db = sqliteDb([attempt()]);
    const resend = mockResend({ status: 500 });

    const first = await quiet(async () => {
      const out = await deliver(db, succeeded('evt_1'));
      await Promise.all(out.waits);
      return out;
    });
    assert.equal(first.res.status, 200);
    assert.equal(db.row().status, 'succeeded', 'ledger write stands');
    assert.equal(resend.calls.length, 2, 'one retry on a 5xx');
    assert.equal(db.row().notified_at, null, 'claim released');

    // Yoco does not redeliver after a 200. Only a stray duplicate would get
    // here, and it is not blocked (same Idempotency-Key, so Resend sends one).
    resend.status = 200;
    const later = await deliver(db, succeeded('evt_1'));
    await Promise.all(later.waits);
    assert.equal(resend.calls.length, 3);
    assert.equal(resend.calls[2].headers['Idempotency-Key'], `donation-notify/${ATTEMPT}`);
    assert.ok(db.row().notified_at);
  });

  it('a thrown error in the send is caught', async () => {
    const db = sqliteDb([attempt()]);
    globalThis.fetch = async () => { throw new TypeError('network down'); };
    const out = await quiet(async () => {
      const r = await deliver(db, succeeded('evt_1'));
      await Promise.all(r.waits);
      return r;
    });
    assert.equal(out.res.status, 200);
    assert.equal(db.row().status, 'succeeded');
  });

  it('sends nothing, and keeps the claim, when RESEND_API_KEY is missing', async () => {
    const db = sqliteDb([attempt()]);
    const resend = mockResend();
    const out = await quiet(async () => {
      const r = await deliver(db, succeeded('evt_1'), { RESEND_API_KEY: '' });
      await Promise.all(r.waits);
      return r;
    });
    assert.equal(out.res.status, 200);
    assert.equal(resend.calls.length, 0);
    assert.equal(db.row().notified_at, null);
  });

  it('sends nothing for failed or expired payments', async () => {
    const db = sqliteDb([attempt()]);
    const resend = mockResend();
    for (const type of ['payment.failed', 'checkout.expired']) {
      const out = await quiet(async () => {
        const r = await deliver(db, { ...succeeded(`evt_${type}`), type });
        await Promise.all(r.waits);
        return r;
      });
      assert.equal(out.res.status, 200);
      assert.equal(out.waits.length, 0);
    }
    assert.equal(resend.calls.length, 0);
  });

  it('before migration 0007: records the payment, sends nothing', async () => {
    const db = sqliteDb([attempt()], MIGRATIONS.slice(0, 6));
    const resend = mockResend();
    const out = await quiet(async () => {
      const r = await deliver(db, succeeded('evt_1'));
      await Promise.all(r.waits);
      return r;
    });
    assert.equal(out.res.status, 200);
    assert.equal(db.row().status, 'succeeded');
    assert.equal(resend.calls.length, 0);
  });

  it('migration 0007 marks donations paid before it ran as already notified', () => {
    const db = sqliteDb(
      [
        attempt({ status: 'succeeded', updated_at: '2026-12-01T10:00:00.000Z' }),
        attempt({ attempt_id: '33333333-3333-4333-8333-333333333333', checkout_id: 'ch_other' }),
      ],
      MIGRATIONS.slice(0, 6),
    );
    db.exec(readFileSync(new URL('../migrations/0007_add_notified_at.sql', import.meta.url), 'utf8'));
    assert.equal(db.row().notified_at, '2026-12-01T10:00:00.000Z');
    assert.equal(db.row('33333333-3333-4333-8333-333333333333').notified_at, null);
  });
});

function attempt(overrides = {}) {
  const at = NOW;
  return {
    id: crypto.randomUUID(),
    tenant_id: 'greendegree',
    attempt_id: ATTEMPT,
    checkout_id: CHECKOUT,
    amount_cents: 15000,
    status: 'created',
    processing_mode: 'live',
    attempted_at: at,
    updated_at: at,
    ...overrides,
  };
}

function succeeded(id) {
  return {
    id,
    type: 'payment.succeeded',
    payload: {
      id: 'p_live123',
      amount: 15000,
      currency: 'ZAR',
      mode: 'live',
      metadata: { attemptId: ATTEMPT, checkoutId: CHECKOUT },
    },
  };
}

function mockResend({ status = 200 } = {}) {
  const state = { calls: [], status };
  globalThis.fetch = async (url, init = {}) => {
    assert.equal(String(url), 'https://api.resend.com/emails', 'only Resend is called here');
    state.calls.push({ headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(state.status === 200 ? { id: 'email_1' } : { name: 'internal_server_error' }), {
      status: state.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return state;
}

async function deliver(db, event, extraEnv = {}) {
  const rawKey = Buffer.from('test-webhook-secret-key!!');
  const secret = `whsec_${rawKey.toString('base64')}`;
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.parse(NOW) / 1000);
  const signature = createHmac('sha256', rawKey).update(`msg_x.${timestamp}.${body}`).digest('base64');
  const waits = [];
  const res = await webhook({
    request: new Request('https://greendegree.org/api/yoco-webhook', {
      method: 'POST',
      headers: { 'webhook-id': 'msg_x', 'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${signature}` },
      body,
    }),
    env: { YOCO_SECRET_KEY: 'sk_live_TESTSECRET123', YOCO_WEBHOOK_SECRET: secret, RESEND_API_KEY: RESEND_KEY, DB: db, ...extraEnv },
    waitUntil: (promise) => waits.push(promise),
  });
  return { res, waits };
}

async function quiet(fn) {
  const { error, log } = console;
  console.error = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
    console.log = log;
  }
}

/** D1-shaped wrapper over node:sqlite with the repo's real migrations applied. */
function sqliteDb(seed = [], migrations = MIGRATIONS) {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of migrations) sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  for (const row of seed) {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT INTO payment_attempts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }
  const db = {
    exec: (sql) => sqlite.exec(sql),
    row: (attemptId = ATTEMPT) => ({ ...sqlite.prepare('SELECT * FROM payment_attempts WHERE attempt_id = ?').get(attemptId) }),
    prepare(sql) {
      let binds = [];
      const statement = {
        bind(...values) { binds = values; return statement; },
        async run() {
          const info = sqlite.prepare(sql).run(...binds);
          return { success: true, meta: { changes: Number(info.changes) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...binds).map((r) => ({ ...r })) }; },
        async first() { const r = sqlite.prepare(sql).get(...binds); return r ? { ...r } : null; },
      };
      return statement;
    },
  };
  return db;
}
