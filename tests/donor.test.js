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
      windowAttempts: 2,
      windowSucceeded: 1,
      windowFailed: 1,
      windowCardStep: 0,
      latest: [
        { status: 'failed', attemptedAt: hoursAgo(1) },
        { status: 'succeeded', attemptedAt: hoursAgo(2) },
        { status: 'succeeded', attemptedAt: hoursAgo(30) },
      ],
    });
    assert.equal(summary.testRows, 1);
    assert.equal(summary.allRows, 6);
  });

  it('renders health, activity, the ledger with amount last, and an escaped donor', async () => {
    const summary = await loadSummary({ DB: seed() }, now);
    const html = renderSummaryPage({ summary, email: 'anne@greendegree.org', now: new Date(now) });
    assert.match(html, /working<\/p>/);
    assert.match(html, /1 donation succeeded in the last 24 hours/);
    assert.match(html, /1 test payment ignored\./);
    assert.match(html, /how this is decided/);
    assert.match(html, /<dt>attempts<\/dt><dd>2<\/dd>/);
    assert.match(html, /R850<\/div>/);
    assert.match(html, /2 payments, after refunds · <span class="ad-keep-case">R50<\/span> refunded/);
    assert.match(html, /<dt>attempts started<\/dt><dd>5<\/dd>/);
    assert.match(html, /<dt>cancelled or abandoned<\/dt><dd>2<\/dd>/);
    assert.match(html, /&lt;b&gt;Thandi&lt;\/b&gt;/);
    assert.doesNotMatch(html, /<b>Thandi/);
    assert.match(html, /thandi@example\.org/);
    assert.match(html, /<span class="ad-faint">anonymous<\/span>/);

    // Column order: amount is the last header and the last cell of every row.
    const heads = [...html.match(/<table class="ad-table ad-ledger">[\s\S]*?<\/thead>/)[0].matchAll(/<th scope="col"[^>]*>([^<]+)/g)].map((m) => m[1].trim());
    assert.deepEqual(heads, ['date', 'donor', 'contact', 'status', 'yoco status', 'via', 'for yoco', 'refunded', 'amount']);
    for (const row of html.match(/<tbody>[\s\S]*?<\/tbody>/g).at(-1).split('</tr>').slice(0, -1)) {
      assert.match(row, /<td class="ad-num ad-col-amount">R[\d,.]+<\/td>\s*$/);
    }
    // Footer tally: all-time succeeded, net of refunds, test excluded and labelled.
    assert.match(html, /<tfoot>[\s\S]*succeeded total, net of refunds[\s\S]*2 payments · R50 refunded · 1 test row excluded[\s\S]*<td class="ad-num ad-col-amount">R850<\/td>/);
    assert.match(html, /<tr class="ad-row--test">/);
    // Legend covers every status.
    for (const status of ['created', 'succeeded', 'failed', 'cancelled', 'abandoned']) {
      assert.match(html, new RegExp(`<dt class="ad-status--${status}">${status}</dt><dd>`));
    }
    assert.doesNotMatch(html, /test mode/i);
  });

  it('CSV mirrors the ledger columns, amount last, formula-guarded', async () => {
    const csv = toCsv(await loadExportRows({ DB: seed() }));
    const [head, ...rows] = csv.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.match(head, /^date_sast,donor_name,donor_contact,status,yoco_status,via,/);
    assert.match(head, /,refunded_rand,amount_rand$/);
    assert.equal(rows.length, 6);
    assert.ok(rows.some((line) => /^2026-12-03 10:00,<b>Thandi<\/b>,thandi@example\.org,succeeded,/.test(line) && line.endsWith(',0.00,750.00')));
    assert.ok(rows.some((line) => line.includes(",,'+27 82 123 4567,abandoned,") && line.endsWith(',0.00,150.00')));
    assert.ok(rows.some((line) => line.endsWith(',50.00,150.00')));
  });

  it('health: documented rules, first match wins', () => {
    const base = { lastSuccess: '', windowAttempts: 0, windowSucceeded: 0, windowFailed: 0, latest: [] };
    const failed = (h) => ({ status: 'failed', attemptedAt: hoursAgo(h) });
    // Last 3 attempts all failed: check, even with an earlier success in the window, even if old.
    const streak = buttonHealth({ ...base, windowAttempts: 4, windowSucceeded: 1, windowFailed: 3, latest: [failed(1), failed(2), failed(3)] });
    assert.equal(streak.tone, 'warn');
    assert.match(streak.line, /The last 3 attempts all failed, the newest at 2026-12-03 11:00 SAST/);
    assert.equal(buttonHealth({ ...base, latest: [failed(100), failed(101), failed(102)] }).word, 'check');
    // Fewer than 3 attempts on record never makes a streak.
    assert.equal(buttonHealth({ ...base, latest: [failed(100), failed(101)] }).tone, 'quiet');
    // Any success in 24h: working.
    assert.equal(buttonHealth({ ...base, windowAttempts: 2, windowSucceeded: 1, windowFailed: 1, latest: [failed(1), { status: 'succeeded' }] }).tone, 'ok');
    // Failures in 24h, no success: check.
    assert.match(buttonHealth({ ...base, windowAttempts: 1, windowFailed: 1, latest: [failed(1)] }).line, /1 attempt failed in the last 24 hours and none succeeded/);
    // Otherwise quiet.
    assert.equal(buttonHealth(base).tone, 'quiet');
    assert.match(buttonHealth({ ...base, windowAttempts: 2 }).line, /2 attempts in the last 24 hours, none paid or failed yet/);
  });

  it('test rows never move health', async () => {
    const db = sqliteDb([
      attempt({ attempt_id: id(), status: 'failed', processing_mode: 'test', attempted_at: hoursAgo(1) }),
      attempt({ attempt_id: id(), status: 'failed', processing_mode: 'test', attempted_at: hoursAgo(2) }),
      attempt({ attempt_id: id(), status: 'failed', processing_mode: 'test', attempted_at: hoursAgo(3) }),
      attempt({ attempt_id: id(), status: 'succeeded', processing_mode: 'live', attempted_at: hoursAgo(4) }),
      attempt({ attempt_id: id(), status: 'failed', processing_mode: null, attempted_at: hoursAgo(5) }),
    ]);
    const summary = await loadSummary({ DB: db }, now);
    assert.equal(summary.testRows, 3);
    assert.equal(summary.health.windowAttempts, 2);
    assert.deepEqual(summary.health.latest.map((row) => row.status), ['succeeded', 'failed']);
    assert.equal(buttonHealth(summary.health).word, 'working');
  });
});
