import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, it } from 'node:test';
import { onRequestGet as page } from '../functions/admin/payments/index.js';
import { onRequestGet as exportCsv } from '../functions/admin/payments/export.js';
import { onRequestPost as donor } from '../functions/api/donor.js';
import {
  DONOR_RETENTION_DAYS,
  DONOR_RETENTION_YEARS,
  eraseExpiredDonorDetails,
  maybeEraseExpiredDonorDetails,
  resetRetentionGuard,
  retentionCutoff,
} from '../lib/donor-retention.js';

const MIGRATIONS = ['0001_create_payment_attempts.sql', '0002_add_refunded_cents.sql', '0003_add_donor_details.sql'];
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2031-06-15T10:00:00.000Z');

/** D1-shaped wrapper over node:sqlite with the repo's real migrations applied. */
function sqliteDb(seed = []) {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of MIGRATIONS) sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  for (const row of seed) {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT INTO payment_attempts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }
  const db = {
    writes: 0,
    row: (attemptId) => ({ ...sqlite.prepare('SELECT * FROM payment_attempts WHERE attempt_id = ?').get(attemptId) }),
    prepare(sql) {
      let binds = [];
      const statement = {
        bind(...values) { binds = values; return statement; },
        async run() {
          db.writes += 1;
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

let n = 0;
function attempt(overrides = {}) {
  n += 1;
  const at = overrides.attempted_at || new Date(NOW).toISOString();
  return {
    id: crypto.randomUUID(),
    tenant_id: 'greendegree',
    attempt_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`,
    checkout_id: `ch_${n}`,
    payment_id: `p_${n}`,
    amount_cents: 75000,
    refunded_cents: 0,
    status: 'succeeded',
    processing_mode: 'live',
    history: '[{"status":"succeeded"}]',
    metadata: '{"source":"donate"}',
    donor_name: 'Thandi Nkosi',
    donor_contact: 'thandi@example.com',
    attempted_at: at,
    updated_at: at,
    ...overrides,
  };
}

const daysAgo = (days, extraMs = 0) => new Date(NOW - days * DAY_MS - extraMs).toISOString();

async function quiet(fn) {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = error; }
}

beforeEach(() => resetRetentionGuard());

describe('donor retention: the setting', () => {
  it('is 2 years, which is 730 days', () => {
    assert.equal(DONOR_RETENTION_YEARS, 2);
    assert.equal(DONOR_RETENTION_DAYS, 730);
    assert.equal(retentionCutoff(NOW), new Date(NOW - 730 * DAY_MS).toISOString());
  });

  it('privacy page takes its wording from the same constant, with no hard-coded period', () => {
    const source = readFileSync(new URL('../src/pages/privacy.astro', import.meta.url), 'utf8');
    assert.match(source, /import \{ DONOR_RETENTION_YEARS \} from '\.\.\/\.\.\/lib\/donor-retention\.js'/);
    assert.match(source, /\{DONOR_RETENTION_YEARS\} years/);
    assert.doesNotMatch(source, /\b(\d+|two|five) years\b/i);
  });
});

describe('donor retention: erase', () => {
  it('nulls name and contact on expired rows and leaves every other column as it was', async () => {
    const old = attempt({ attempted_at: daysAgo(730, 1), refunded_cents: 5000, status: 'succeeded' });
    const db = sqliteDb([old]);
    const before = db.row(old.attempt_id);

    const result = await quiet(() => eraseExpiredDonorDetails({ DB: db }, NOW));
    assert.deepEqual(result, { ok: true, erased: 1 });

    const after = db.row(old.attempt_id);
    assert.equal(after.donor_name, null);
    assert.equal(after.donor_contact, null);
    assert.deepEqual({ ...after, donor_name: before.donor_name, donor_contact: before.donor_contact }, before);
  });

  it('keeps details on rows inside the period, including exactly at the cutoff', async () => {
    const recent = attempt({ attempted_at: daysAgo(729) });
    const edge = attempt({ attempted_at: daysAgo(730) });
    const db = sqliteDb([recent, edge]);

    assert.deepEqual(await eraseExpiredDonorDetails({ DB: db }, NOW), { ok: true, erased: 0 });
    assert.equal(db.row(recent.attempt_id).donor_name, 'Thandi Nkosi');
    assert.equal(db.row(edge.attempt_id).donor_contact, 'thandi@example.com');
  });

  it('erases a row that has only one of the two details', async () => {
    const nameOnly = attempt({ attempted_at: daysAgo(800), donor_contact: null });
    const contactOnly = attempt({ attempted_at: daysAgo(800), donor_name: null });
    const db = sqliteDb([nameOnly, contactOnly]);

    assert.deepEqual(await quiet(() => eraseExpiredDonorDetails({ DB: db }, NOW)), { ok: true, erased: 2 });
    assert.equal(db.row(nameOnly.attempt_id).donor_name, null);
    assert.equal(db.row(contactOnly.attempt_id).donor_contact, null);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const db = sqliteDb([attempt({ attempted_at: daysAgo(1000) }), attempt({ attempted_at: daysAgo(10) })]);
    assert.equal((await quiet(() => eraseExpiredDonorDetails({ DB: db }, NOW))).erased, 1);
    assert.deepEqual(await eraseExpiredDonorDetails({ DB: db }, NOW), { ok: true, erased: 0 });
  });

  it('only touches this tenant', async () => {
    const other = attempt({ attempted_at: daysAgo(1000), tenant_id: 'someone-else' });
    const db = sqliteDb([other]);
    assert.deepEqual(await eraseExpiredDonorDetails({ DB: db }, NOW), { ok: true, erased: 0 });
    assert.equal(db.row(other.attempt_id).donor_name, 'Thandi Nkosi');
  });

  it('reports, without throwing, when there is no database or the write fails', async () => {
    assert.deepEqual(await eraseExpiredDonorDetails({}, NOW), { ok: false, reason: 'not_configured' });
    const broken = { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('D1 down'); } }) }) };
    assert.deepEqual(await quiet(() => eraseExpiredDonorDetails({ DB: broken }, NOW)), { ok: false, reason: 'write_failed' });
  });
});

describe('donor retention: once a day', () => {
  it('runs once per UTC day, then again the next day', async () => {
    const db = sqliteDb([attempt({ attempted_at: daysAgo(1000) })]);
    assert.equal((await quiet(() => maybeEraseExpiredDonorDetails({ DB: db }, NOW))).erased, 1);
    assert.deepEqual(await maybeEraseExpiredDonorDetails({ DB: db }, NOW + 60_000), { ok: true, skipped: true });
    // Two statements per run: payment_attempts, then donation_references (migration 0006).
    assert.equal(db.writes, 2);
    assert.deepEqual(await maybeEraseExpiredDonorDetails({ DB: db }, NOW + DAY_MS), { ok: true, erased: 0 });
    assert.equal(db.writes, 4);
  });

  it('retries on the next request after a failure', async () => {
    let calls = 0;
    const flaky = { prepare: () => ({ bind: () => ({ run: async () => { calls += 1; if (calls === 1) throw new Error('busy'); return { meta: { changes: 0 } }; } }) }) };
    assert.equal((await quiet(() => maybeEraseExpiredDonorDetails({ DB: flaky }, NOW))).ok, false);
    assert.deepEqual(await maybeEraseExpiredDonorDetails({ DB: flaky }, NOW), { ok: true, erased: 0 });
    // 1 failed + 2 (payment_attempts and donation_references) on the retry.
    assert.equal(calls, 3);
  });
});

describe('donor retention: where it runs', () => {
  it('admin page erases expired details before showing them', async () => {
    const old = attempt({ attempted_at: new Date(Date.now() - 800 * DAY_MS).toISOString(), donor_name: 'Old Donor', donor_contact: 'old@example.com' });
    const fresh = attempt({ attempted_at: new Date().toISOString(), donor_name: 'New Donor' });
    const db = sqliteDb([old, fresh]);

    const response = await quiet(() => page({ env: { DB: db }, data: { adminEmail: 'anne@greendegree.org' } }));
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(html, /Old Donor|old@example\.com/);
    assert.match(html, /New Donor/);
    assert.equal(db.row(old.attempt_id).amount_cents, 75000);
  });

  it('CSV export erases expired details before exporting', async () => {
    const old = attempt({ attempted_at: new Date(Date.now() - 800 * DAY_MS).toISOString(), donor_name: 'Old Donor' });
    const db = sqliteDb([old]);

    const csv = await (await quiet(() => exportCsv({ env: { DB: db }, data: {} }))).text();
    assert.doesNotMatch(csv, /Old Donor|thandi@example\.com/);
    assert.match(csv, /750\.00/);
  });

  it('admin page still loads when the cleanup fails', async () => {
    const db = sqliteDb([attempt()]);
    db.prepare = ((prepare) => (sql) => (sql.startsWith('UPDATE') ? { bind: () => ({ run: async () => { throw new Error('locked'); } }) } : prepare(sql)))(db.prepare);
    const response = await quiet(() => page({ env: { DB: db }, data: {} }));
    assert.equal(response.status, 200);
  });

  it('/api/donor schedules the cleanup with waitUntil after saving details', async () => {
    const now = new Date().toISOString();
    const fresh = attempt({ attempted_at: now, donor_name: null, donor_contact: null });
    const old = attempt({ attempted_at: new Date(Date.now() - 800 * DAY_MS).toISOString() });
    const db = sqliteDb([fresh, old]);
    const waited = [];

    const response = await quiet(() => donor({
      env: { DB: db },
      waitUntil: (promise) => waited.push(promise),
      request: new Request('https://greendegree.org/api/donor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://greendegree.org' },
        body: JSON.stringify({ attemptId: fresh.attempt_id, name: 'Sipho' }),
      }),
    }));
    assert.equal(response.status, 200);
    assert.equal(waited.length, 1);
    await quiet(() => Promise.all(waited));
    assert.equal(db.row(fresh.attempt_id).donor_name, 'Sipho');
    assert.equal(db.row(old.attempt_id).donor_name, null);
  });
});
