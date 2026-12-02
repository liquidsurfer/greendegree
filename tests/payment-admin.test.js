import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { onRequest as middleware } from '../functions/admin/payments/_middleware.js';
import { onRequestGet as page } from '../functions/admin/payments/index.js';
import { onRequestGet as exportCsv } from '../functions/admin/payments/export.js';
import {
  adminAccess,
  csvCell,
  escapeHtml,
  formatDateTime,
  formatMonth,
  formatRand,
  toCsv,
} from '../lib/payment-admin.js';

const EMAIL_HEADER = 'Cf-Access-Authenticated-User-Email';

function req(headers = {}, method = 'GET') {
  return new Request('https://greendegree.org/admin/payments', { method, headers });
}

/** Minimal D1 stand-in. Records SQL, returns canned results in order of prepare(). */
function fakeDb(resultsByMatch) {
  const calls = [];
  const resultFor = (sql) => {
    for (const [needle, results] of resultsByMatch) if (sql.includes(needle)) return { results };
    return { results: [] };
  };
  const db = {
    calls,
    prepare(sql) {
      const stmt = {
        sql,
        binds: [],
        bind(...binds) { stmt.binds = binds; calls.push(stmt); return stmt; },
        async all() { return resultFor(sql); },
        async run() { throw new Error('admin must not write'); },
      };
      return stmt;
    },
    async batch(stmts) { return stmts.map((stmt) => resultFor(stmt.sql)); },
  };
  return db;
}

describe('admin access', () => {
  it('refuses when the Access header is missing or blank', () => {
    assert.equal(adminAccess(req(), {}).ok, false);
    assert.equal(adminAccess(req({ [EMAIL_HEADER]: '  ' }), {}).ok, false);
    assert.equal(adminAccess(req({ [EMAIL_HEADER]: 'not-an-email' }), {}).ok, false);
  });

  it('accepts any Access identity when ADMIN_EMAILS is unset', () => {
    const result = adminAccess(req({ [EMAIL_HEADER]: 'Someone@Example.org' }), {});
    assert.deepEqual(result, { ok: true, email: 'someone@example.org' });
  });

  it('applies ADMIN_EMAILS case-insensitively and fails closed when it lists no one', () => {
    const env = { ADMIN_EMAILS: ' a@example.org, B@example.org ' };
    assert.equal(adminAccess(req({ [EMAIL_HEADER]: 'b@example.org' }), env).ok, true);
    assert.equal(adminAccess(req({ [EMAIL_HEADER]: 'c@example.org' }), env).ok, false);
    assert.equal(adminAccess(req({ [EMAIL_HEADER]: 'a@example.org' }), { ADMIN_EMAILS: ' , ' }).ok, false);
  });

  it('middleware returns 403 with noindex headers and never calls the page', async () => {
    let reached = false;
    const res = await middleware({ request: req(), env: {}, data: {}, next: async () => { reached = true; return new Response('x'); } });
    assert.equal(res.status, 403);
    assert.equal(reached, false);
    assert.match(res.headers.get('X-Robots-Tag'), /noindex/);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  });

  it('middleware rejects writes even with an identity', async () => {
    const res = await middleware({ request: req({ [EMAIL_HEADER]: 'a@example.org' }, 'POST'), env: {}, data: {}, next: async () => new Response('x') });
    assert.equal(res.status, 405);
  });

  it('middleware passes the email through and adds headers', async () => {
    const context = { request: req({ [EMAIL_HEADER]: 'a@example.org' }), env: {}, data: {}, next: async () => new Response('ok') };
    const res = await middleware(context);
    assert.equal(res.status, 200);
    assert.equal(context.data.adminEmail, 'a@example.org');
    assert.match(res.headers.get('X-Robots-Tag'), /noindex/);
    assert.match(res.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  });
});

describe('formatting', () => {
  it('formats rand from cents', () => {
    assert.equal(formatRand(75000), 'R750');
    assert.equal(formatRand(123450), 'R1,234.50');
    assert.equal(formatRand(0), 'R0');
  });

  it('shows dates in South African time', () => {
    assert.equal(formatDateTime('2026-11-30T23:30:00.000Z'), '2026-12-01 01:30');
    assert.equal(formatDateTime('nonsense'), '');
    assert.equal(formatMonth('2026-12'), 'Dec 2026');
  });

  it('escapes HTML', () => {
    assert.equal(escapeHtml('<b a="1">&\'</b>'), '&lt;b a=&quot;1&quot;&gt;&amp;&#39;&lt;/b&gt;');
  });

  it('quotes CSV cells and neutralises spreadsheet formulas', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(-5), '-5');
  });

  it('writes a header row and rand amounts', () => {
    const csv = toCsv([{ attempted_at: '2026-12-01T10:00:00.000Z', amount_cents: 75000, status: 'succeeded' }]);
    const lines = csv.replace(/^﻿/, '').trimEnd().split('\r\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^attempted_at,updated_at,amount_rand,amount_cents,/);
    assert.match(lines[1], /^2026-12-01T10:00:00.000Z,,750.00,75000,,succeeded,/);
  });
});

describe('admin page', () => {
  const db = fakeDb([
    ['GROUP BY status', [
      { status: 'succeeded', n: 3, cents: 225000 },
      { status: 'failed', n: 2, cents: 30000 },
      { status: 'abandoned', n: 1, cents: 15000 },
    ]],
    ['GROUP BY month', [{ month: '2026-12', n: 2, cents: 150000 }, { month: '2026-11', n: 1, cents: 75000 }]],
    ['LIMIT 50', [
      { attempted_at: '2026-12-01T10:00:00.000Z', amount_cents: 75000, status: 'succeeded', error_code: null, processing_mode: 'live' },
      { attempted_at: '2026-11-30T10:00:00.000Z', amount_cents: 15000, status: 'failed', error_code: '<script>', processing_mode: 'test' },
    ]],
    ['FROM payment_attempts\n      WHERE tenant_id = ?\n      ORDER BY attempted_at DESC', [
      { attempted_at: '2026-12-01T10:00:00.000Z', amount_cents: 75000, status: 'succeeded' },
    ]],
  ]);

  it('renders totals, months and recent rows, scoped to the tenant', async () => {
    const res = await page({ env: { DB: db }, data: { adminEmail: 'a@example.org' } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /R2,250/);
    assert.match(html, /3 payments/);
    assert.match(html, /Dec 2026/);
    assert.match(html, /<dt>failed<\/dt><dd>2<\/dd>/);
    assert.match(html, /<dt>created<\/dt><dd>0<\/dd>/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /name="robots" content="noindex/);
    for (const call of db.calls) assert.equal(call.binds[0], 'greendegree');
    assert.ok(db.calls.some((call) => /processing_mode != 'test'/.test(call.sql)));
  });

  it('says so when the DB binding is missing', async () => {
    const res = await page({ env: {}, data: {} });
    assert.equal(res.status, 503);
  });

  it('exports CSV as an attachment', async () => {
    const res = await exportCsv({ env: { DB: db }, data: {} });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Type'), /text\/csv/);
    assert.match(res.headers.get('Content-Disposition'), /attachment; filename="greendegree-payments-\d{4}-\d{2}-\d{2}\.csv"/);
    assert.match(await res.text(), /750\.00/);
  });
});
