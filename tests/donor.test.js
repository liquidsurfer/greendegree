import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { onRequestPost as donor } from '../functions/api/donor.js';
import { cleanContact, cleanName, NAME_MAX, saveDonorDetails, WINDOW_MS } from '../lib/donor-details.js';
import { buttonHealth, loadExportRows, loadSummary, renderSummaryPage, toCsv } from '../lib/payment-admin.js';

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const ALL_MIGRATIONS = ['0001_create_payment_attempts.sql', '0002_add_refunded_cents.sql', '0003_add_donor_details.sql'];

/** D1-shaped wrapper over node:sqlite with the repo's real migrations applied. */
function sqliteDb(seed = [], migrations = ALL_MIGRATIONS) {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of migrations) sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  for (const row of seed) {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT INTO payment_attempts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }
  const db = {
    row: (attemptId) => ({ ...sqlite.prepare('SELECT * FROM payment_attempts WHERE attempt_id = ?').get(attemptId) }),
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
    checkout_id: null,
    amount_cents: 75000,
    status: 'created',
    processing_mode: 'live',
    attempted_at: at,
    updated_at: at,
    ...overrides,
  };
}

function post(body, { db, origin = 'https://greendegree.org', raw } = {}) {
  return donor({
    env: db ? { DB: db } : {},
    request: new Request('https://greendegree.org/api/donor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: raw ?? JSON.stringify(body),
    }),
  });
}

async function quiet(fn) {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

describe('donor details: cleaning', () => {
  it('trims, single-spaces, strips control and bidi characters, caps the name', () => {
    assert.equal(cleanName('  Thandi \n\t Nkosi  '), 'Thandi Nkosi');
    assert.equal(cleanName('Evil\u202Eeman'), 'Evil eman');
    assert.equal(cleanName('a'.repeat(200)).length, NAME_MAX);
    assert.equal(cleanName(42), '');
    assert.equal(cleanName(null), '');
  });

  it('accepts an email or a phone number, nothing else', () => {
    assert.deepEqual(cleanContact(' anne@greendegree.org '), { ok: true, contact: 'anne@greendegree.org' });
    assert.deepEqual(cleanContact('+27 82 123 4567'), { ok: true, contact: '+27 82 123 4567' });
    assert.deepEqual(cleanContact('(021) 555-0100'), { ok: true, contact: '(021) 555-0100' });
    assert.deepEqual(cleanContact(''), { ok: true, contact: '' });
    assert.deepEqual(cleanContact(undefined), { ok: true, contact: '' });
    for (const bad of ['hello', 'a@b', 'a@b.c', '<x>@evil.com', '12345', '=1+2', `${'a'.repeat(250)}@x.org`, '+27 82 123 4567 8901 23']) {
      assert.equal(cleanContact(bad).ok, false, bad);
    }
  });
});

describe('donor details: /api/donor', () => {
  it('saves a cleaned name and contact on a fresh attempt, and leaves the payment alone', async () => {
    const db = sqliteDb([attempt()]);
    const res = await post({ attemptId: ATTEMPT, name: '  Thandi ', contact: 'thandi@example.org' }, { db });
    assert.equal(res.status, 200);
    const row = db.row(ATTEMPT);
    assert.equal(row.donor_name, 'Thandi');
    assert.equal(row.donor_contact, 'thandi@example.org');
    assert.equal(row.status, 'created');
    assert.equal(row.amount_cents, 75000);
  });

  it('name only or contact only is fine; blank is a no-op', async () => {
    const db = sqliteDb([attempt(), attempt({ attempt_id: OTHER })]);
    await post({ attemptId: ATTEMPT, name: 'Sipho' }, { db });
    await post({ attemptId: OTHER, name: '   ', contact: '' }, { db });
    assert.equal(db.row(ATTEMPT).donor_name, 'Sipho');
    assert.equal(db.row(ATTEMPT).donor_contact, null);
    assert.equal(db.row(OTHER).donor_name, null);
  });

  it('writes once: a later post cannot change saved details', async () => {
    const db = sqliteDb([attempt()]);
    await post({ attemptId: ATTEMPT, name: 'First' }, { db });
    const res = await post({ attemptId: ATTEMPT, name: 'Second', contact: 'x@example.org' }, { db });
    assert.equal(res.status, 200);
    assert.equal(db.row(ATTEMPT).donor_name, 'First');
    assert.equal(db.row(ATTEMPT).donor_contact, null);
  });

  it('only within the window after the attempt started', async () => {
    const old = new Date(Date.now() - WINDOW_MS - 60_000).toISOString();
    const db = sqliteDb([attempt({ attempted_at: old })]);
    assert.equal((await post({ attemptId: ATTEMPT, name: 'Late' }, { db })).status, 200);
    assert.equal(db.row(ATTEMPT).donor_name, null);
  });

  it('answers the same for an unknown attempt (no oracle)', async () => {
    const db = sqliteDb([attempt()]);
    const res = await post({ attemptId: OTHER, name: 'Nobody' }, { db });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('rejects bad input, other origins and oversized bodies', async () => {
    const db = sqliteDb([attempt()]);
    assert.equal((await post({ attemptId: ATTEMPT, contact: 'nope' }, { db })).status, 400);
    assert.equal((await post({ attemptId: 'not-a-uuid', name: 'x' }, { db })).status, 400);
    assert.equal((await post(null, { db, raw: '[1]' })).status, 400);
    assert.equal((await post(null, { db, raw: '{' })).status, 400);
    assert.equal((await post({ attemptId: ATTEMPT, name: 'x' }, { db, origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ attemptId: ATTEMPT, name: 'x'.repeat(5000) }, { db })).status, 413);
    assert.equal(db.row(ATTEMPT).donor_name, null);
  });

  it('without a DB binding it is a quiet no-op', async () => {
    assert.equal((await post({ attemptId: ATTEMPT, name: 'x' })).status, 200);
  });

  it('before migration 0003 it fails soft (503), never throws', async () => {
    const db = sqliteDb([attempt()], ALL_MIGRATIONS.slice(0, 2));
    const res = await quiet(() => post({ attemptId: ATTEMPT, name: 'x' }, { db }));
    assert.equal(res.status, 503);
    assert.deepEqual(await quiet(() => saveDonorDetails({ DB: db }, { attemptId: ATTEMPT, name: 'x' })), { ok: false, reason: 'write_failed' });
  });
});

describe('admin: totals, health and donors (real SQLite)', () => {
  const now = Date.parse('2026-12-03T10:00:00.000Z');
  const hoursAgo = (h) => new Date(now - h * 3_600_000).toISOString();
  const id = () => crypto.randomUUID();
  const seed = () => sqliteDb([
    attempt({ attempt_id: id(), status: 'succeeded', amount_cents: 75000, attempted_at: hoursAgo(2), donor_name: '<b>Thandi</b>', donor_contact: 'thandi@example.org' }),
    attempt({ attempt_id: id(), status: 'succeeded', amount_cents: 15000, refunded_cents: 5000, attempted_at: hoursAgo(30) }),
    attempt({ attempt_id: id(), status: 'failed', amount_cents: 15000, attempted_at: hoursAgo(1), error_code: 'http_502' }),
    attempt({ attempt_id: id(), status: 'cancelled', amount_cents: 15000, attempted_at: hoursAgo(40) }),
    attempt({ attempt_id: id(), status: 'abandoned', amount_cents: 15000, attempted_at: hoursAgo(50), donor_contact: '+27 82 123 4567' }),
    attempt({ attempt_id: id(), status: 'succeeded', amount_cents: 999900, processing_mode: 'test', attempted_at: hoursAgo(70) }),
  ]);

  it('money is net of refunds and test mode is left out', async () => {
    const summary = await loadSummary({ DB: seed() }, now);
    assert.equal(summary.byStatus.succeeded.count, 2);
    assert.equal(summary.byStatus.succeeded.cents, 75000 + 15000 - 5000);
    assert.equal(summary.byStatus.succeeded.refunded, 5000);
    assert.equal(summary.months.reduce((sum, m) => sum + m.cents, 0), 85000);
    assert.deepEqual(summary.health, {
      lastSuccess: hoursAgo(2),
      dayAttempts: 2,
      daySucceeded: 1,
      dayFailed: 1,
      latestIsTest: false,
    });
  });

  it('renders the health signal, headline totals and donors, escaped', async () => {
    const summary = await loadSummary({ DB: seed() }, now);
    const html = renderSummaryPage({ summary, email: 'anne@greendegree.org', now: new Date(now) });
    assert.match(html, /working<\/p>/);
    assert.match(html, /1 donation succeeded in the last 24 hours/);
    assert.match(html, /R850<\/div>/);
    assert.match(html, /2 payments, after refunds · <span class="ad-keep-case">R50<\/span> refunded/);
    assert.match(html, /<dt>attempts started<\/dt><dd>5<\/dd>/);
    assert.match(html, /<dt>success rate<\/dt><dd>40%<\/dd>/);
    assert.match(html, /<dt>failed<\/dt><dd>1<\/dd>/);
    assert.match(html, /<dt>cancelled or abandoned<\/dt><dd>2<\/dd>/);
    assert.match(html, /&lt;b&gt;Thandi&lt;\/b&gt;/);
    assert.doesNotMatch(html, /<b>Thandi/);
    assert.match(html, /thandi@example\.org/);
    assert.match(html, /<span class="ad-faint">anonymous<\/span>/);
    assert.match(html, /R50 refunded<\/span>/);
  });

  it('CSV carries donor columns, formula-guarded', async () => {
    const csv = toCsv(await loadExportRows({ DB: seed() }));
    const [head, ...rows] = csv.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.match(head, /,refunded_cents,donor_name,donor_contact$/);
    assert.ok(rows.some((line) => line.endsWith(',0,<b>Thandi</b>,thandi@example.org')));
    assert.ok(rows.some((line) => line.endsWith(",0,,'+27 82 123 4567")));
  });

  it('says plainly when the button needs a look', () => {
    const base = { lastSuccess: '', dayAttempts: 0, daySucceeded: 0, dayFailed: 0, latestIsTest: false };
    assert.equal(buttonHealth({ ...base, dayAttempts: 3, dayFailed: 3 }).tone, 'warn');
    assert.equal(buttonHealth({ ...base, latestIsTest: true, daySucceeded: 4 }).tone, 'warn');
    assert.equal(buttonHealth({ ...base, dayAttempts: 2, daySucceeded: 1, dayFailed: 1 }).tone, 'ok');
    assert.equal(buttonHealth(base).tone, 'quiet');
    assert.match(buttonHealth({ ...base, dayAttempts: 2 }).line, /2 attempts in the last 24 hours, none finished yet/);
  });
});
