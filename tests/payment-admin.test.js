import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';
import { onRequest as middleware } from '../functions/admin/payments/_middleware.js';
import { onRequestGet as page, onRequestHead as pageHead } from '../functions/admin/payments/index.js';
import { onRequestGet as exportCsv, onRequestHead as exportHead } from '../functions/admin/payments/export.js';
import { resetAccessKeyCache, teamIssuer, verifyAccessJwt } from '../lib/cf-access.js';
import {
  allowedEmailDomain,
  csvCell,
  emailInDomain,
  escapeHtml,
  formatDateTime,
  formatMonth,
  formatRand,
  PACK_SCRIPT,
  toCsv,
} from '../lib/payment-admin.js';

const TEAM = 'greendegree-test';
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const CERTS_URL = `${ISSUER}/cdn-cgi/access/certs`;
const AUD = 'aud-tag-123';
const ACCESS_ENV = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
const RSA = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };

let signingKey;
let otherKey;
let certFetches;

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64json = (value) => b64url(Buffer.from(JSON.stringify(value)));

async function sign(claims = {}, { key = signingKey, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64json({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...header });
  const body = b64json({ iss: ISSUER, aud: [AUD], email: 'anne@greendegree.org', iat: now, nbf: now, exp: now + 300, ...claims });
  const signature = await crypto.subtle.sign(RSA, key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
}

function req({ path = '/admin/payments', method = 'GET', headers = {} } = {}) {
  return new Request(`https://greendegree.org${path}`, { method, headers });
}

/** Middleware then handler, the way Pages chains them. */
async function run(handler, { env = ACCESS_ENV, ...request } = {}) {
  const context = { request: req(request), env, data: {} };
  let reached = false;
  context.next = async () => { reached = true; return handler(context); };
  const response = await middleware(context);
  return { response, reached, context };
}

const ok = async () => new Response('ok');

before(async () => {
  const pair = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
  signingKey = pair.privateKey;
  otherKey = (await crypto.subtle.generateKey(RSA, true, ['sign', 'verify'])).privateKey;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  globalThis.fetch = async (url) => {
    certFetches.push(String(url));
    if (String(url) !== CERTS_URL) return new Response('nope', { status: 404 });
    return Response.json({ keys: [{ kty: 'RSA', n: jwk.n, e: jwk.e, kid: 'k1', alg: 'RS256', use: 'sig' }] });
  };
});

beforeEach(() => {
  certFetches = [];
  resetAccessKeyCache();
});

describe('admin access: Cloudflare Access JWT', () => {
  it('lets a valid token for a greendegree.org email through', async () => {
    const { response, reached, context } = await run(ok, { headers: { 'Cf-Access-Jwt-Assertion': await sign({ email: 'Cheryl@GreenDegree.org' }) } });
    assert.equal(response.status, 200);
    assert.equal(reached, true);
    assert.equal(context.data.adminEmail, 'cheryl@greendegree.org');
    assert.deepEqual(certFetches, [CERTS_URL]);
  });

  it('refuses a forged email header with no JWT', async () => {
    const { response, reached } = await run(ok, { headers: { 'Cf-Access-Authenticated-User-Email': 'anne@greendegree.org' } });
    assert.equal(response.status, 403);
    assert.equal(reached, false);
    assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  });

  it('fails closed when ACCESS_TEAM_DOMAIN or ACCESS_AUD is missing', async () => {
    const token = await sign();
    for (const env of [{}, { ACCESS_AUD: AUD }, { ACCESS_TEAM_DOMAIN: TEAM }, { ...ACCESS_ENV, ACCESS_AUD: '  ' }, { ...ACCESS_ENV, ACCESS_TEAM_DOMAIN: 'evil.example' }]) {
      const { response, reached } = await run(ok, { env, headers: { 'Cf-Access-Jwt-Assertion': token } });
      assert.equal(response.status, 403, JSON.stringify(env));
      assert.equal(reached, false);
    }
  });

  it('refuses a bad aud, wrong iss, expired or not-yet-valid token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = {
      aud: await sign({ aud: ['someone-else'] }),
      iss: await sign({ iss: 'https://other.cloudflareaccess.com' }),
      expired: await sign({ exp: now - 120, nbf: now - 600 }),
      noExp: await sign({ exp: undefined }),
      nbf: await sign({ nbf: now + 600, exp: now + 900 }),
    };
    for (const [name, token] of Object.entries(cases)) {
      const { response, reached } = await run(ok, { headers: { 'Cf-Access-Jwt-Assertion': token } });
      assert.equal(response.status, 403, name);
      assert.equal(reached, false, name);
    }
  });

  it('refuses a token signed by another key, a tampered payload, or a non-RS256 alg', async () => {
    const good = await sign();
    const [head, , sig] = good.split('.');
    const tampered = `${head}.${b64json({ iss: ISSUER, aud: [AUD], email: 'anne@greendegree.org', exp: 9999999999 })}.${sig}`;
    const none = `${b64json({ alg: 'none', kid: 'k1' })}.${good.split('.')[1]}.`;
    const hs = `${b64json({ alg: 'HS256', kid: 'k1' })}.${good.split('.')[1]}.${sig}`;
    for (const [name, token] of Object.entries({ other: await sign({}, { key: otherKey }), tampered, none, hs, junk: 'a.b.c' })) {
      const { response } = await run(ok, { headers: { 'Cf-Access-Jwt-Assertion': token } });
      assert.equal(response.status, 403, name);
    }
  });

  it('refuses emails outside the exact domain, and tokens with no email', async () => {
    for (const email of ['x@evil.com', 'anne@greendegree.org.evil.com', 'anne@sub.greendegree.org', 'anne@greendegree.org@evil.com', 'anne@xgreendegree.org', undefined]) {
      const { response, reached } = await run(ok, { headers: { 'Cf-Access-Jwt-Assertion': await sign({ email }) } });
      assert.equal(response.status, 403, String(email));
      assert.equal(reached, false);
    }
  });

  it('uses ADMIN_EMAIL_DOMAIN when set, and denies everyone when it is malformed', async () => {
    const env = { ...ACCESS_ENV, ADMIN_EMAIL_DOMAIN: ' @Example.ORG ' };
    assert.equal((await run(ok, { env, headers: { 'Cf-Access-Jwt-Assertion': await sign({ email: 'a@example.org' }) } })).response.status, 200);
    assert.equal((await run(ok, { env, headers: { 'Cf-Access-Jwt-Assertion': await sign() } })).response.status, 403);
    const bad = { ...ACCESS_ENV, ADMIN_EMAIL_DOMAIN: 'not a domain' };
    assert.equal((await run(ok, { env: bad, headers: { 'Cf-Access-Jwt-Assertion': await sign() } })).response.status, 403);
  });

  it('matches domains exactly and normalises the team domain', () => {
    assert.equal(allowedEmailDomain({}), 'greendegree.org');
    assert.equal(emailInDomain('A@GREENDEGREE.ORG', 'greendegree.org'), true);
    assert.equal(emailInDomain('a@greendegree.org.evil.com', 'greendegree.org'), false);
    assert.equal(emailInDomain('@greendegree.org', 'greendegree.org'), false);
    assert.equal(teamIssuer('greendegree'), 'https://greendegree.cloudflareaccess.com');
    assert.equal(teamIssuer('https://GreenDegree.cloudflareaccess.com/'), 'https://greendegree.cloudflareaccess.com');
    assert.equal(teamIssuer('greendegree.cloudflareaccess.com.evil.com'), null);
    assert.equal(teamIssuer(''), null);
  });

  it('caches keys and rate-limits refetches for unknown kids', async () => {
    const token = await sign();
    await verifyAccessJwt(token, { issuer: ISSUER, audience: AUD });
    await verifyAccessJwt(token, { issuer: ISSUER, audience: AUD });
    assert.equal(certFetches.length, 1);
    const unknown = await sign({}, { header: { kid: 'k-unknown' } });
    assert.equal((await verifyAccessJwt(unknown, { issuer: ISSUER, audience: AUD })).reason, 'unknown_key');
    assert.equal(certFetches.length, 1);
    // After the minute, an unknown kid may refetch once (key rotation).
    await verifyAccessJwt(unknown, { issuer: ISSUER, audience: AUD, now: Date.now() + 61_000 });
    assert.equal(certFetches.length, 2);
  });
});

describe('admin routes', () => {
  it('rejects writes even with a valid token', async () => {
    const { response } = await run(ok, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': await sign() } });
    assert.equal(response.status, 405);
  });

  it('answers HEAD with headers and no body, and refuses HEAD without a token', async () => {
    const allowed = await run(pageHead, { method: 'HEAD', env: { ...ACCESS_ENV, DB: emptyDb() }, headers: { 'Cf-Access-Jwt-Assertion': await sign() } });
    assert.equal(allowed.response.status, 200);
    assert.match(allowed.response.headers.get('Content-Type'), /text\/html/);
    assert.match(allowed.response.headers.get('X-Robots-Tag'), /noindex/);
    assert.equal(await allowed.response.text(), '');
    const denied = await run(pageHead, { method: 'HEAD' });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.reached, false);
    assert.equal(await denied.response.text(), '');
    const csvHead = await run(exportHead, { method: 'HEAD', path: '/admin/payments/export', env: { ...ACCESS_ENV, DB: emptyDb() }, headers: { 'Cf-Access-Jwt-Assertion': await sign() } });
    assert.match(csvHead.response.headers.get('Content-Type'), /text\/csv/);
    assert.equal(await csvHead.response.text(), '');
  });

  it('guards the trailing-slash path the same way', async () => {
    assert.equal((await run(ok, { path: '/admin/payments/' })).response.status, 403);
    assert.equal((await run(ok, { path: '/admin/payments/', headers: { 'Cf-Access-Jwt-Assertion': await sign() } })).response.status, 200);
  });

  it('guards the export route', async () => {
    const denied = await run(exportCsv, { path: '/admin/payments/export', env: { ...ACCESS_ENV, DB: emptyDb() }, headers: { 'Cf-Access-Authenticated-User-Email': 'anne@greendegree.org' } });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.reached, false);
    const allowed = await run(exportCsv, { path: '/admin/payments/export', env: { ...ACCESS_ENV, DB: emptyDb() }, headers: { 'Cf-Access-Jwt-Assertion': await sign() } });
    assert.equal(allowed.response.status, 200);
    assert.match(allowed.response.headers.get('Content-Disposition'), /attachment/);
    assert.match(allowed.response.headers.get('X-Robots-Tag'), /noindex/);
  });
});

/** Minimal D1 stand-in. Records SQL, returns canned results by SQL substring. */
function fakeDb(resultsByMatch) {
  const calls = [];
  const resultFor = (sql) => {
    for (const [needle, results] of resultsByMatch) if (sql.includes(needle)) return { results };
    return { results: [] };
  };
  return {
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
}

function emptyDb() {
  return fakeDb([]);
}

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

  it('writes the ledger columns in order, SAST date first, amount last', () => {
    const csv = toCsv([{
      attempted_at: '2026-12-01T10:00:00.000Z', amount_cents: 75000, refunded_cents: 2500, status: 'succeeded',
      provider_status: 'completed', last_source: 'webhook', donor_name: '@SUM(A1)', donor_contact: '=1+1',
    }]);
    const lines = csv.replace(/^﻿/, '').trimEnd().split('\r\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[0], 'date_sast,donor_name,donor_contact,status,yoco_status,via,mode,error_code,error_message,attempt_id,checkout_id,payment_id,attempted_at_utc,updated_at_utc,currency,refunded_rand,amount_rand');
    assert.equal(lines[1], "2026-12-01 12:00,'@SUM(A1),'=1+1,succeeded,completed,webhook,,,,,,,2026-12-01T10:00:00.000Z,,,25.00,750.00");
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
    ['LIMIT 200', [
      { attempted_at: '2026-12-01T10:00:00.000Z', amount_cents: 75000, status: 'succeeded', provider_status: 'completed', last_source: 'webhook', error_code: null, processing_mode: 'live' },
      { attempted_at: '2026-11-30T10:00:00.000Z', amount_cents: 15000, status: 'failed', provider_status: '<i>', last_source: 'return', error_code: '<script>', processing_mode: 'test' },
    ]],
    ['AS all_rows', [{ last_success: '2026-12-01T10:00:00.000Z', window_attempts: 0, window_succeeded: 0, window_failed: 0, test_rows: 1, all_rows: 250 }]],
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
    assert.match(html, /<dt>attempts started<\/dt><dd>6<\/dd>/);
    assert.match(html, /<dt>cancelled or abandoned<\/dt><dd>1<\/dd>/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /&lt;i&gt;/);
    assert.match(html, /Showing the latest 2 of 250 attempts/);
    assert.match(html, /1 test payment ignored/);
    // The only script is the copy-for-Yoco one; donor and Yoco text stays escaped.
    assert.equal(html.match(/<script/g).length, 1);
    assert.ok(html.includes(`<script>${PACK_SCRIPT}</script>`));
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
