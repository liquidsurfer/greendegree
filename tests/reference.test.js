import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, it } from 'node:test';
import { onRequestPost as reference } from '../functions/api/reference.js';
import { onRequestPost as donor } from '../functions/api/donor.js';
import {
  createReference,
  generateReference,
  isReference,
  LINK_WINDOW_MS,
  linkAttemptToReference,
  loadReferences,
  REFERENCE_ALPHABET,
  referenceRateLimited,
  resetReferenceRateLimit,
  hashSecret,
  SECRET_RE,
} from '../lib/donation-reference.js';
import { eraseExpiredDonorDetails, resetRetentionGuard } from '../lib/donor-retention.js';
import { loadSummary, referencesSection } from '../lib/payment-admin.js';

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const BASE = ['0001_create_payment_attempts.sql', '0002_add_refunded_cents.sql', '0003_add_donor_details.sql'];
const ALL = [...BASE, '0004_add_payment_rechecks.sql', '0005_add_client_device.sql', '0006_add_donation_references.sql'];
const DAY_MS = 24 * 60 * 60 * 1000;

function sqliteDb(seed = [], migrations = ALL) {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of migrations) sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  for (const row of seed) {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT INTO payment_attempts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }
  const db = {
    sqlite,
    attempt: (id) => ({ ...sqlite.prepare('SELECT * FROM payment_attempts WHERE attempt_id = ?').get(id) }),
    refs: () => sqlite.prepare('SELECT * FROM donation_references ORDER BY created_at').all().map((r) => ({ ...r })),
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
    async batch(statements) { return Promise.all(statements.map((s) => s.all())); },
  };
  return db;
}

function attempt(overrides = {}) {
  const at = overrides.attempted_at || new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    tenant_id: 'greendegree',
    attempt_id: ATTEMPT,
    amount_cents: 75000,
    status: 'created',
    processing_mode: 'live',
    attempted_at: at,
    updated_at: at,
    ...overrides,
  };
}

function post(handler, path, body, { db, origin = 'https://greendegree.org', ip = '203.0.113.9', raw } = {}) {
  const calls = [];
  return handler({
    env: db ? { DB: db } : {},
    waitUntil: (p) => calls.push(p),
    request: new Request(`https://greendegree.org${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': ip },
      body: raw ?? JSON.stringify(body),
    }),
  });
}

async function quiet(fn) {
  const { error, warn, log } = console;
  console.error = () => {}; console.warn = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.error = error; console.warn = warn; console.log = log; }
}

beforeEach(() => { resetReferenceRateLimit(); resetRetentionGuard(); });

describe('reference: format', () => {
  it('is GD- plus 4 unambiguous characters, 7 long, fits any bank reference field', () => {
    for (let i = 0; i < 500; i += 1) {
      const ref = generateReference();
      assert.match(ref, /^GD-[2-9A-HJKMNP-Z]{4}$/);
      assert.ok(ref.length <= 10);
      assert.ok(isReference(ref));
    }
    for (const ch of '01OIL') assert.ok(!REFERENCE_ALPHABET.includes(ch), ch);
  });

  it('rejects anything else', () => {
    for (const bad of ['GD-7K4', 'GD-7K4MM', 'gd-7k4m', 'GD-0K4M', 'GD-IK4M', 'XX-7K4M', ' GD-7K4M', 42, null]) {
      assert.equal(isReference(bad), false, String(bad));
    }
  });

  it('draws without bias: bytes past the last full alphabet cycle are skipped', () => {
    const bytes = [255, 254, 248, 0, 1, 2, 3];
    const ref = generateReference((a) => { a.set(bytes.slice(0, a.length)); return a; });
    assert.equal(ref, `GD-${REFERENCE_ALPHABET.slice(0, 4)}`);
  });
});

describe('reference: create', () => {
  it('writes the reference, amount and optional details in one row, and no payment attempt', async () => {
    const db = sqliteDb();
    const result = await createReference({ DB: db }, { amountInCents: 75000, name: '  Thandi ', contact: 'thandi@example.com' });
    assert.equal(result.ok, true);
    assert.ok(isReference(result.reference));
    assert.match(result.secret, SECRET_RE);
    const [row] = db.refs();
    assert.equal(row.link_secret_hash, await hashSecret(result.secret), 'only the hash is stored');
    assert.ok(!Object.values(row).includes(result.secret));
    assert.equal(row.reference, result.reference);
    assert.equal(row.amount_cents, 75000);
    assert.equal(row.donor_name, 'Thandi');
    assert.equal(row.donor_contact, 'thandi@example.com');
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM payment_attempts').get().n, 0);
  });

  it('stores NULLs for an anonymous donor', async () => {
    const db = sqliteDb();
    assert.equal((await createReference({ DB: db }, { amountInCents: 15000 })).ok, true);
    assert.equal(db.refs()[0].donor_name, null);
    assert.equal(db.refs()[0].donor_contact, null);
  });

  it('draws again when a reference is taken', async () => {
    const db = sqliteDb();
    const fixed = (a) => { a.fill(0); return a; };
    const first = await createReference({ DB: db }, { amountInCents: 15000 }, Date.now(), fixed);
    assert.equal(first.reference, 'GD-2222');
    let call = 0;
    const second = await createReference({ DB: db }, { amountInCents: 15000 }, Date.now(), (a) => { call += 1; a.fill(call === 1 ? 0 : 1); return a; });
    assert.equal(second.reference, 'GD-3333');
  });

  it('refuses bad amounts and bad contacts', async () => {
    const db = sqliteDb();
    for (const amountInCents of [0, 14999, 750001, 150.5, '15000', undefined]) {
      assert.deepEqual(await createReference({ DB: db }, { amountInCents }), { ok: false, reason: 'invalid_amount' });
    }
    assert.deepEqual(await createReference({ DB: db }, { amountInCents: 15000, contact: 'not a contact' }), { ok: false, reason: 'invalid_contact' });
    assert.equal(db.refs().length, 0);
  });

  it('reports not_ready before migration 0006 and not_configured with no database', async () => {
    assert.deepEqual(await createReference({ DB: sqliteDb([], BASE) }, { amountInCents: 15000 }), { ok: false, reason: 'not_ready' });
    assert.deepEqual(await createReference({}, { amountInCents: 15000 }), { ok: false, reason: 'not_configured' });
  });
});

describe('reference: /api/reference', () => {
  it('answers with the reference', async () => {
    const db = sqliteDb();
    const res = await post(reference, '/api/reference', { amountInCents: 30000, name: 'Thandi', contact: '' }, { db });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    const body = await res.json();
    assert.ok(isReference(body.reference));
    assert.match(body.secret, SECRET_RE);
    assert.deepEqual(Object.keys(body).sort(), ['reference', 'secret']);
  });

  it('is same-origin only', async () => {
    const res = await post(reference, '/api/reference', { amountInCents: 30000 }, { db: sqliteDb(), origin: 'https://evil.example' });
    assert.equal(res.status, 403);
  });

  it('rejects bad bodies', async () => {
    const db = sqliteDb();
    assert.equal((await post(reference, '/api/reference', null, { db, raw: '{nope' })).status, 400);
    assert.equal((await post(reference, '/api/reference', null, { db, raw: '[]' })).status, 400);
    assert.equal((await post(reference, '/api/reference', null, { db, raw: JSON.stringify({ name: 'x'.repeat(5000) }) })).status, 413);
    assert.equal((await post(reference, '/api/reference', { amountInCents: 1 }, { db })).status, 400);
    assert.equal((await post(reference, '/api/reference', { amountInCents: 15000, contact: '@@' }, { db })).status, 400);
  });

  it('answers 503 (the page falls back) before the migration or without a database', async () => {
    assert.equal((await post(reference, '/api/reference', { amountInCents: 15000 }, { db: sqliteDb([], BASE) })).status, 503);
    assert.equal((await post(reference, '/api/reference', { amountInCents: 15000 }, {})).status, 503);
  });

  it('is rate limited per IP', async () => {
    const db = sqliteDb();
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await post(reference, '/api/reference', { amountInCents: 15000 }, { db })).status, 200);
    }
    assert.equal((await quiet(() => post(reference, '/api/reference', { amountInCents: 15000 }, { db }))).status, 429);
    assert.equal((await post(reference, '/api/reference', { amountInCents: 15000 }, { db, ip: '198.51.100.1' })).status, 200);
    assert.equal(referenceRateLimited(''), false);
  });
});

describe('reference: linking a card attempt', () => {
  it('links once, via /api/donor, even for an anonymous donor', async () => {
    const db = sqliteDb([attempt()]);
    const { reference: ref, secret } = await createReference({ DB: db }, { amountInCents: 75000 });
    const res = await post(donor, '/api/donor', { attemptId: ATTEMPT, name: '', contact: '', reference: ref, referenceSecret: secret }, { db });
    assert.equal(res.status, 200);
    assert.equal(db.attempt(ATTEMPT).donation_reference, ref);

    const other = await createReference({ DB: db }, { amountInCents: 75000 });
    assert.deepEqual(await linkAttemptToReference({ DB: db }, { attemptId: ATTEMPT, reference: other.reference, secret: other.secret }), { ok: true, saved: false });
    assert.equal(db.attempt(ATTEMPT).donation_reference, ref);
  });

  it('never changes status or amount', async () => {
    const db = sqliteDb([attempt()]);
    const before = db.attempt(ATTEMPT);
    const { reference: ref, secret } = await createReference({ DB: db }, { amountInCents: 15000 });
    await linkAttemptToReference({ DB: db }, { attemptId: ATTEMPT, reference: ref, secret });
    const after = db.attempt(ATTEMPT);
    assert.deepEqual({ ...after, donation_reference: null }, before);
  });

  it('skips unknown references, stale attempts and stale references', async () => {
    const now = Date.now();
    const db = sqliteDb([attempt({ attempted_at: new Date(now - 16 * 60 * 1000).toISOString() })]);
    const { reference: ref, secret } = await createReference({ DB: db }, { amountInCents: 15000 });
    assert.deepEqual(await linkAttemptToReference({ DB: db }, { attemptId: ATTEMPT, reference: ref, secret }, now), { ok: true, saved: false });

    const fresh = sqliteDb([attempt()]);
    assert.deepEqual(await linkAttemptToReference({ DB: fresh }, { attemptId: ATTEMPT, reference: 'GD-ZZZZ', secret }), { ok: true, saved: false });
    const old = await createReference({ DB: fresh }, { amountInCents: 15000 }, now - LINK_WINDOW_MS - 1000);
    assert.deepEqual(await linkAttemptToReference({ DB: fresh }, { attemptId: ATTEMPT, reference: old.reference, secret: old.secret }, now), { ok: true, saved: false });
  });

  it('rejects malformed input, and a bad reference never blocks the donor details', async () => {
    assert.deepEqual(await linkAttemptToReference({}, { attemptId: 'x', reference: 'GD-2222' }), { ok: false, reason: 'invalid_attempt' });
    assert.deepEqual(await linkAttemptToReference({}, { attemptId: ATTEMPT, reference: 'nope' }), { ok: false, reason: 'invalid_reference' });
    for (const secret of [undefined, '', 'short', 'x'.repeat(43) + '!', 42]) {
      assert.deepEqual(await linkAttemptToReference({}, { attemptId: ATTEMPT, reference: 'GD-2222', secret }), { ok: false, reason: 'invalid_secret' });
    }
    const db = sqliteDb([attempt()]);
    const res = await post(donor, '/api/donor', { attemptId: ATTEMPT, name: 'Thandi', contact: '', reference: 'nope' }, { db });
    assert.equal(res.status, 200);
    assert.equal(db.attempt(ATTEMPT).donor_name, 'Thandi');
  });

  it('does nothing before migration 0006', async () => {
    const db = sqliteDb([attempt()], BASE);
    assert.deepEqual(await linkAttemptToReference({ DB: db }, { attemptId: ATTEMPT, reference: 'GD-2222', secret: 'a'.repeat(43) }), { ok: true, saved: false });
  });

  it('knowing only the public code is not enough: a wrong or missing secret never links', async () => {
    const db = sqliteDb([attempt()]);
    const mine = await createReference({ DB: db }, { amountInCents: 75000, name: 'Thandi' });
    const theirs = await createReference({ DB: db }, { amountInCents: 15000 });
    // someone with their own fresh attempt and someone else's secret, or none
    assert.deepEqual(await linkAttemptToReference({ DB: db }, { attemptId: ATTEMPT, reference: mine.reference, secret: theirs.secret }), { ok: true, saved: false });
    const res = await post(donor, '/api/donor', { attemptId: ATTEMPT, name: '', contact: '', reference: mine.reference }, { db });
    assert.equal(res.status, 200, 'the answer gives nothing away');
    assert.equal(db.attempt(ATTEMPT).donation_reference, null);
    assert.deepEqual(await linkAttemptToReference({ DB: db }, { attemptId: ATTEMPT, reference: mine.reference, secret: mine.secret }), { ok: true, saved: true });
  });

  it('the secret never reaches the admin list', async () => {
    const db = sqliteDb();
    const made = await createReference({ DB: db }, { amountInCents: 15000 });
    const [row] = await loadReferences({ DB: db });
    assert.ok(!('link_secret_hash' in row));
    assert.ok(!JSON.stringify(row).includes(made.secret));
  });
});

describe('reference: not a donation', () => {
  it('ledger totals ignore references', async () => {
    const db = sqliteDb();
    await createReference({ DB: db }, { amountInCents: 750000 });
    const summary = await loadSummary({ DB: db });
    assert.equal(summary.recent.length, 0);
    assert.equal(summary.byStatus.succeeded.cents, 0);
  });

  it('admin list shows the newest linked card status, or null', async () => {
    const db = sqliteDb([attempt({ status: 'succeeded' })]);
    const card = await createReference({ DB: db }, { amountInCents: 75000, name: 'Thandi' });
    await linkAttemptToReference({ DB: db }, { attemptId: ATTEMPT, reference: card.reference, secret: card.secret });
    const offline = await createReference({ DB: db }, { amountInCents: 15000 }, Date.now() + 1000);
    const rows = await loadReferences({ DB: db });
    assert.deepEqual(rows.map((r) => [r.reference, r.card_status]), [[offline.reference, null], [card.reference, 'succeeded']]);
    assert.equal(await loadReferences({ DB: sqliteDb([], BASE) }), null);
  });
});

describe('reference: retention', () => {
  it('erases name and contact on old references and keeps the rest', async () => {
    const now = Date.parse('2031-06-15T10:00:00.000Z');
    const db = sqliteDb();
    const old = await createReference({ DB: db }, { amountInCents: 15000, name: 'Old', contact: '0821234567' }, now - 731 * DAY_MS);
    await createReference({ DB: db }, { amountInCents: 15000, name: 'New' }, now - 10 * DAY_MS);
    const result = await quiet(() => eraseExpiredDonorDetails({ DB: db }, now));
    assert.deepEqual(result, { ok: true, erased: 1 });
    const [a, b] = db.refs();
    assert.equal(a.reference, old.reference);
    assert.equal(a.donor_name, null);
    assert.equal(a.donor_contact, null);
    assert.equal(a.amount_cents, 15000);
    assert.equal(b.donor_name, 'New');
  });
});

describe('reference: admin section', () => {
  it('escapes donor text and says when the migration is missing', () => {
    const html = referencesSection([{ reference: 'GD-7K4M', amount_cents: 75000, donor_name: '<b>x</b>', donor_contact: null, created_at: '2026-12-04T10:00:00.000Z', card_status: null }]);
    assert.match(html, /GD-7K4M/);
    assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
    assert.doesNotMatch(html, /<b>x<\/b>/);
    assert.match(html, /no card attempt/);
    assert.match(referencesSection(null), /migration 0006/);
    assert.match(referencesSection([]), /No references yet/);
  });
});
