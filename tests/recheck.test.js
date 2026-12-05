import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { onRequest as middleware } from '../functions/admin/payments/_middleware.js';
import { onRequestGet as page } from '../functions/admin/payments/index.js';
import { onRequestPost as recheckRoute } from '../functions/admin/payments/recheck.js';
import { resetAccessKeyCache } from '../lib/cf-access.js';
import { buttonHealth, loadSummary, recheckNote, renderSummaryPage, sameOriginPost } from '../lib/payment-admin.js';
import { RECHECK_MAX_ROWS, outcomeFromRecheck, runRecheck } from '../lib/payment-recheck.js';

const LIVE_KEY = 'sk_live_TESTSECRET123';
const MIGRATIONS = ['0001_create_payment_attempts.sql', '0002_add_refunded_cents.sql', '0003_add_donor_details.sql', '0004_add_payment_rechecks.sql'];
const MINUTE = 60_000;
const SITE = 'https://greendegree.org';

/** D1-shaped wrapper over node:sqlite with the repo's real migrations applied. */
function sqliteDb(seed = [], migrations = MIGRATIONS) {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of migrations) sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  for (const row of seed) {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT INTO payment_attempts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }
  const db = {
    sqlite,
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

let counter = 0;
function attempt(overrides = {}) {
  counter += 1;
  const at = overrides.attempted_at || new Date(Date.now() - 60 * MINUTE).toISOString();
  return {
    id: crypto.randomUUID(),
    tenant_id: 'greendegree',
    attempt_id: crypto.randomUUID(),
    checkout_id: `ch_test${counter}`,
    amount_cents: 15000,
    status: 'created',
    provider_status: 'created',
    processing_mode: 'live',
    last_source: 'checkout',
    history: `${at} checkout created ch_test${counter}`,
    attempted_at: at,
    updated_at: at,
    ...overrides,
  };
}

/** GET /api/checkouts/{id} as Yoco would answer for one of our checkouts. */
function ourCheckout(row, overrides = {}) {
  return {
    id: row.checkout_id,
    status: 'created',
    amount: row.amount_cents,
    currency: 'ZAR',
    processingMode: 'live',
    externalId: row.attempt_id,
    metadata: { attemptId: row.attempt_id, source: 'greendegree.org' },
    ...overrides,
  };
}

let yocoCalls;
let answers;
let certs;

/** One fake fetch for Yoco and the Access certs. answers: checkout id -> body | (init) => Response. */
function installFetch() {
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (certs && u === certs.url) return Response.json(certs.body);
    if (!u.startsWith('https://payments.yoco.com/api/checkouts/')) return new Response('nope', { status: 404 });
    yocoCalls.push({ url: u, init });
    assert.equal(init?.headers?.Authorization, `Bearer ${LIVE_KEY}`);
    const answer = answers[u.split('/').pop()];
    if (typeof answer === 'function') return answer(init);
    if (!answer) return Response.json({ message: 'not found' }, { status: 404 });
    return Response.json(answer);
  };
}

async function quiet(fn) {
  const { error, log, warn } = console;
  console.error = () => {};
  console.log = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { error, log, warn });
  }
}

const env = (db, extra = {}) => ({ DB: db, YOCO_SECRET_KEY: LIVE_KEY, ...extra });
const recheck = (db, options = {}) => quiet(() => runRecheck(env(db), { trigger: 'button', ...options }));
const historyLines = (row) => row.history.split('\n');

beforeEach(() => {
  yocoCalls = [];
  answers = {};
  installFetch();
});

afterEach(() => {
  delete globalThis.fetch;
});

describe('recheck: each Yoco status (real SQLite, real migrations)', () => {
  it('completed -> succeeded, with the payment id and a history line', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'completed', paymentId: 'p_abc123' });
    const result = await recheck(db);
    assert.deepEqual({ checked: result.checked, updated: result.updated }, { checked: 1, updated: 1 });
    const after = db.row(row.attempt_id);
    assert.equal(after.status, 'succeeded');
    assert.equal(after.provider_status, 'completed');
    assert.equal(after.payment_id, 'p_abc123');
    assert.equal(after.error_code, '');
    assert.equal(after.last_source, 'checkout', 'last_source CHECK allows no "recheck"; left as it was');
    assert.ok(after.rechecked_at);
    assert.notEqual(after.updated_at, row.updated_at);
    assert.equal(historyLines(after)[0], row.history, 'earlier history kept');
    assert.match(historyLines(after).at(-1), /^\S+ recheck succeeded completed$/);
  });

  it('expired -> abandoned', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'expired' });
    await recheck(db);
    const after = db.row(row.attempt_id);
    assert.equal(after.status, 'abandoned');
    assert.equal(after.provider_status, 'expired');
    assert.equal(after.error_code, 'expired');
    assert.match(historyLines(after).at(-1), / recheck abandoned expired expired /);
  });

  it('started / processing: stays created, provider_status recorded once', async () => {
    for (const status of ['started', 'processing']) {
      const row = attempt();
      const db = sqliteDb([row]);
      answers[row.checkout_id] = ourCheckout(row, { status, paymentId: 'p_inflight' });
      await recheck(db);
      const after = db.row(row.attempt_id);
      assert.equal(after.status, 'created', status);
      assert.equal(after.provider_status, status);
      assert.equal(after.payment_id, 'p_inflight', 'kept for reference; not proof of payment');
      assert.match(historyLines(after).at(-1), new RegExp(`^\\S+ recheck created ${status}$`));

      // Asking again with no change adds no history line and leaves updated_at alone.
      await recheck(db);
      const again = db.row(row.attempt_id);
      assert.equal(again.history, after.history);
      assert.equal(again.updated_at, after.updated_at);
      assert.notEqual(again.rechecked_at, null);
    }
  });

  it('created at Yoco: nothing written but rechecked_at', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row);
    const result = await recheck(db);
    assert.equal(result.updated, 0);
    const after = db.row(row.attempt_id);
    assert.equal(after.history, row.history);
    assert.equal(after.updated_at, row.updated_at);
    assert.ok(after.rechecked_at);
  });

  it('an undocumented status writes nothing', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'cancelled' });
    await recheck(db);
    assert.equal(db.row(row.attempt_id).status, 'created');
    assert.equal(db.row(row.attempt_id).history, row.history);
    assert.equal(outcomeFromRecheck({ status: 'failed' }), null);
    assert.equal(outcomeFromRecheck(null), null);
  });
});

describe('recheck: what it never does', () => {
  it('never touches a succeeded row, even when Yoco says expired', async () => {
    const paid = attempt({ status: 'succeeded', provider_status: 'completed', payment_id: 'p_paid' });
    const db = sqliteDb([paid]);
    answers[paid.checkout_id] = ourCheckout(paid, { status: 'expired' });
    await recheck(db);
    assert.equal(yocoCalls.length, 0, 'not even asked');
    const after = db.row(paid.attempt_id);
    assert.equal(after.status, 'succeeded');
    assert.equal(after.provider_status, 'completed');
    assert.equal(after.history, paid.history);
  });

  it('a webhook success that lands while Yoco is being asked always wins', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = () => {
      // payment.succeeded arrives mid-recheck.
      db.sqlite.prepare("UPDATE payment_attempts SET status = 'succeeded', provider_status = 'completed', last_source = 'webhook', updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), row.id);
      return Response.json(ourCheckout(row, { status: 'expired' }));
    };
    const result = await recheck(db);
    assert.equal(result.updated, 0);
    const after = db.row(row.attempt_id);
    assert.equal(after.status, 'succeeded');
    assert.equal(after.provider_status, 'completed');
    assert.equal(after.last_source, 'webhook');
  });

  it('a cancel return that lands mid-recheck is not overwritten back to created', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = () => {
      db.sqlite.prepare("UPDATE payment_attempts SET status = 'cancelled', last_source = 'return', updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), row.id);
      return Response.json(ourCheckout(row, { status: 'started' }));
    };
    await recheck(db);
    assert.equal(db.row(row.attempt_id).status, 'cancelled');
    assert.equal(db.row(row.attempt_id).provider_status, 'created');
  });

  it('skips test rows, and a live row Yoco says is test', async () => {
    const test = attempt({ processing_mode: 'test' });
    const live = attempt();
    const db = sqliteDb([test, live]);
    answers[test.checkout_id] = ourCheckout(test, { status: 'completed', processingMode: 'test' });
    answers[live.checkout_id] = ourCheckout(live, { status: 'completed', processingMode: 'test' });
    await recheck(db);
    assert.deepEqual(yocoCalls.map((c) => c.url.split('/').pop()), [live.checkout_id], 'test row never asked');
    assert.equal(db.row(test.attempt_id).status, 'created');
    assert.equal(db.row(live.attempt_id).status, 'created');
  });

  it('rejects a checkout that is not ours: other attempt, other source, other id, or 404', async () => {
    const rows = [attempt(), attempt(), attempt(), attempt(), attempt()];
    const db = sqliteDb(rows);
    answers[rows[0].checkout_id] = ourCheckout(rows[0], { status: 'completed', externalId: rows[1].attempt_id, metadata: { attemptId: rows[1].attempt_id, source: 'greendegree.org' } });
    answers[rows[1].checkout_id] = ourCheckout(rows[1], { status: 'completed', metadata: { attemptId: rows[1].attempt_id, source: 'someone-else.org' } });
    answers[rows[2].checkout_id] = ourCheckout(rows[2], { status: 'completed', id: 'ch_other' });
    answers[rows[3].checkout_id] = ourCheckout(rows[3], { status: 'completed', metadata: {}, externalId: undefined });
    // rows[4]: Yoco answers 404.
    const result = await recheck(db);
    assert.equal(result.checked, 5);
    assert.equal(result.updated, 0);
    for (const row of rows) {
      const after = db.row(row.attempt_id);
      assert.equal(after.status, 'created');
      assert.equal(after.history, row.history);
    }
  });

  it('a completed checkout whose amount differs from what we charged is not marked paid', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'completed', amount: 100 });
    await recheck(db);
    assert.equal(db.row(row.attempt_id).status, 'created');
  });

  it('only asks about rows older than 15 minutes with a checkout id, at most 20 per run', async () => {
    const fresh = attempt({ attempted_at: new Date(Date.now() - 5 * MINUTE).toISOString() });
    const noCheckout = attempt({ checkout_id: null });
    const old = Array.from({ length: RECHECK_MAX_ROWS + 5 }, () => attempt());
    const db = sqliteDb([fresh, noCheckout, ...old]);
    for (const row of old) answers[row.checkout_id] = ourCheckout(row);
    const first = await recheck(db);
    assert.equal(first.checked, RECHECK_MAX_ROWS);
    assert.ok(!yocoCalls.some((c) => c.url.endsWith(fresh.checkout_id)));
    // The next run takes turns: the 5 never asked come first.
    const neverAsked = old.filter((row) => db.row(row.attempt_id).rechecked_at === null).map((row) => row.checkout_id);
    assert.equal(neverAsked.length, 5);
    yocoCalls = [];
    await recheck(db);
    assert.deepEqual(new Set(yocoCalls.slice(0, 5).map((c) => c.url.split('/').pop())), new Set(neverAsked));
  });
});

describe('recheck: throttle', () => {
  it('auto runs at most once per 5 minutes; the button always runs', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'started' });
    const now = Date.now();
    const auto = (at) => quiet(() => runRecheck(env(db), { trigger: 'auto', now: at }));

    assert.equal((await auto(now)).checked, 1);
    const second = await auto(now + 2 * MINUTE);
    assert.equal(second.skipped, true);
    assert.equal(yocoCalls.length, 1);

    assert.equal((await recheck(db, { now: now + 3 * MINUTE })).checked, 1, 'button ignores the throttle');
    assert.equal(yocoCalls.length, 2);
    // The button run counts as the latest run for the auto throttle.
    assert.equal((await auto(now + 6 * MINUTE)).skipped, true);
    assert.equal((await auto(now + 9 * MINUTE)).checked, 1);
    assert.equal(yocoCalls.length, 3);
  });

  it('does nothing without migration 0004, a key, or a DB', async () => {
    const row = attempt();
    answers[row.checkout_id] = ourCheckout(row, { status: 'completed' });
    const old = sqliteDb([row], MIGRATIONS.slice(0, 3));
    assert.equal((await recheck(old)).reason, 'not_ready');
    assert.equal((await quiet(() => runRecheck({ DB: sqliteDb([row]) }))).reason, 'no_key');
    assert.equal((await quiet(() => runRecheck({ YOCO_SECRET_KEY: LIVE_KEY }))).reason, 'not_configured');
    assert.equal(yocoCalls.length, 0);
    assert.equal(old.row(row.attempt_id).status, 'created');
  });
});

describe('recheck: Yoco failing never breaks anything', () => {
  it('network errors, 5xx and timeouts change no row, and the run stops after 2 in a row', async () => {
    // Recheck goes newest first (attempted_at DESC). Fixed, distinct times keep
    // the two failures first; Date.now() per row was flaky when the clock
    // ticked between rows and put the completed ones ahead.
    const base = Date.now() - 60 * MINUTE;
    const rows = [0, 1, 2, 3].map((i) => attempt({ attempted_at: new Date(base - i * 1000).toISOString() }));
    const db = sqliteDb(rows);
    answers[rows[0].checkout_id] = () => { throw new TypeError('network down'); };
    answers[rows[1].checkout_id] = () => Response.json({ message: 'oops' }, { status: 503 });
    answers[rows[2].checkout_id] = ourCheckout(rows[2], { status: 'completed' });
    answers[rows[3].checkout_id] = ourCheckout(rows[3], { status: 'completed' });
    const result = await recheck(db);
    assert.equal(result.ok, true);
    assert.equal(result.unanswered, 2);
    assert.equal(result.checked, 2, 'stopped: Yoco looks down');
    for (const row of rows) assert.equal(db.row(row.attempt_id).status, 'created');
  });

  it('a slow answer is cut off by the per-fetch timeout', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = (init) => new Promise((resolve, reject) => {
      assert.ok(init.signal, 'timeout signal is passed');
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
    const started = Date.now();
    // Node's AbortSignal.timeout timer doesn't hold the event loop open; this does.
    const keepAlive = setTimeout(() => {}, 5000);
    const result = await recheck(db, { timeoutMs: 30 });
    clearTimeout(keepAlive);
    assert.ok(Date.now() - started < 2000);
    assert.equal(result.unanswered, 1);
    assert.equal(db.row(row.attempt_id).status, 'created');
  });

  it('the admin page loads, without waiting, when Yoco is down', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = () => { throw new TypeError('network down'); };
    const waits = [];
    const res = await quiet(() => page({ env: env(db), data: { adminEmail: 'anne@greendegree.org' }, request: new Request(`${SITE}/admin/payments`), waitUntil: (p) => waits.push(p) }));
    assert.equal(res.status, 200);
    assert.equal(waits.length, 1, 'recheck runs in waitUntil');
    await quiet(() => Promise.all(waits));
    assert.equal(db.row(row.attempt_id).status, 'created');
    // Next load shows the run.
    const html = await (await quiet(() => page({ env: env(db), data: {}, request: new Request(`${SITE}/admin/payments`), waitUntil: () => {} }))).text();
    assert.match(html, /Last rechecked with Yoco \d{4}-\d{2}-\d{2} \d{2}:\d{2} SAST, automatically: 1 open checkout asked, 0 updated, 1 got no answer\./);
  });

  it('the admin page loads when migration 0004 has not run, and says so', async () => {
    const db = sqliteDb([attempt()], MIGRATIONS.slice(0, 3));
    const waits = [];
    const res = await quiet(() => page({ env: env(db), data: {}, request: new Request(`${SITE}/admin/payments`), waitUntil: (p) => waits.push(p) }));
    await quiet(() => Promise.all(waits));
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Recheck with Yoco is off until database migration 0004 is applied\./);
    assert.equal(yocoCalls.length, 0);
  });
});

describe('recheck button: Access + same-origin', () => {
  const TEAM = 'greendegree-test';
  const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
  const AUD = 'aud-tag-123';
  const RSA = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  let key;
  const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
  const b64json = (value) => b64url(Buffer.from(JSON.stringify(value)));

  before(async () => {
    const pair = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
    key = pair.privateKey;
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    certs = { url: `${ISSUER}/cdn-cgi/access/certs`, body: { keys: [{ kty: 'RSA', n: jwk.n, e: jwk.e, kid: 'k1', alg: 'RS256', use: 'sig' }] } };
  });
  beforeEach(() => resetAccessKeyCache());

  async function token() {
    const now = Math.floor(Date.now() / 1000);
    const head = b64json({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const body = b64json({ iss: ISSUER, aud: [AUD], email: 'anne@greendegree.org', iat: now, nbf: now, exp: now + 300 });
    const sig = await crypto.subtle.sign(RSA, key, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
  }

  async function post(db, { path = '/admin/payments/recheck', headers = {}, method = 'POST', handler = recheckRoute } = {}) {
    const context = {
      request: new Request(`${SITE}${path}`, { method, headers }),
      env: { ...env(db), ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD },
      data: {},
    };
    let reached = false;
    context.next = async () => { reached = true; return handler(context); };
    const response = await quiet(() => middleware(context));
    return { response, reached };
  }

  it('runs with a valid Access token from the same origin, then goes back to the page', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'completed' });
    const { response, reached } = await post(db, { headers: { 'Cf-Access-Jwt-Assertion': await token(), Origin: SITE, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(reached, true);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('Location'), '/admin/payments');
    assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
    assert.equal(db.row(row.attempt_id).status, 'succeeded');
  });

  it('refuses without a valid Access token, and never asks Yoco', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'completed' });
    for (const headers of [{ Origin: SITE }, { Origin: SITE, 'Cf-Access-Authenticated-User-Email': 'anne@greendegree.org' }, { Origin: SITE, 'Cf-Access-Jwt-Assertion': 'a.b.c' }]) {
      const { response, reached } = await post(db, { headers });
      assert.equal(response.status, 403);
      assert.equal(reached, false);
    }
    assert.equal(yocoCalls.length, 0);
    assert.equal(db.row(row.attempt_id).status, 'created');
  });

  it('refuses a cross-site or origin-less POST even with a valid token (CSRF)', async () => {
    const row = attempt();
    const db = sqliteDb([row]);
    answers[row.checkout_id] = ourCheckout(row, { status: 'completed' });
    const jwt = await token();
    for (const extra of [{ Origin: 'https://evil.example' }, {}, { Origin: 'null' }, { Origin: SITE, 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'http://greendegree.org' }]) {
      const { response, reached } = await post(db, { headers: { 'Cf-Access-Jwt-Assertion': jwt, ...extra } });
      assert.equal(reached, true);
      assert.equal(response.status, 403, JSON.stringify(extra));
    }
    assert.equal(yocoCalls.length, 0);
    assert.equal(sameOriginPost(new Request(`${SITE}/x`, { method: 'POST', headers: { Origin: SITE } })).ok, true);
  });

  it('POST is allowed only on the recheck path; PUT/DELETE never', async () => {
    const db = sqliteDb([]);
    const jwt = await token();
    const ok = async () => new Response('reached');
    for (const [method, path] of [['POST', '/admin/payments'], ['POST', '/admin/payments/export'], ['PUT', '/admin/payments/recheck'], ['DELETE', '/admin/payments/recheck']]) {
      const { response, reached } = await post(db, { method, path, handler: ok, headers: { 'Cf-Access-Jwt-Assertion': jwt, Origin: SITE } });
      assert.equal(response.status, 405, `${method} ${path}`);
      assert.equal(reached, false);
    }
    const slash = await post(db, { path: '/admin/payments/recheck/', handler: ok, headers: { 'Cf-Access-Jwt-Assertion': jwt, Origin: SITE } });
    assert.equal(slash.response.status, 200);
  });
});

describe('admin page: card step signal, health rule, legend', () => {
  const now = Date.now();
  const hoursAgo = (h) => new Date(now - h * 3_600_000).toISOString();

  it('health: 2+ live attempts reached the card step in 24h and none succeeded -> check', async () => {
    const db = sqliteDb([
      attempt({ provider_status: 'started', attempted_at: hoursAgo(1) }),
      attempt({ provider_status: 'processing', status: 'cancelled', attempted_at: hoursAgo(3) }),
      attempt({ provider_status: 'started', processing_mode: 'test', attempted_at: hoursAgo(2) }),
      attempt({ provider_status: 'started', attempted_at: hoursAgo(30) }),
    ]);
    const summary = await loadSummary({ DB: db }, now);
    assert.equal(summary.health.windowCardStep, 2, 'test row and the 30h-old row left out');
    const verdict = buttonHealth(summary.health);
    assert.equal(verdict.word, 'check');
    assert.equal(verdict.line, '2 donors reached the card step in the last 24 hours and none finished.');

    const html = renderSummaryPage({ summary, email: '', recheck: { ready: true, last: null } });
    assert.match(html, /<td class="ad-soft">started<span class="ad-sub ad-faint">reached card entry<\/span><\/td>/);
    assert.match(html, /<td class="ad-soft">processing<span class="ad-sub ad-faint">reached card entry<\/span><\/td>/);
    assert.match(html, /At least 2 donors reached the card step in the last 24 hours \(Yoco status started or processing\) and none succeeded\./);
    assert.match(html, /<dt class="ad-status--failed">failed<\/dt><dd>[^<]*or Yoco reported the payment failed\.<\/dd>/);
    assert.match(html, /<form class="ad-form" method="post" action="\/admin\/payments\/recheck"><button class="ad-link ad-button" type="submit">recheck with yoco<\/button><\/form>/);
    assert.match(html, /Not rechecked with Yoco yet\./);
  });

  it('health: 1 card-step attempt, or a success, does not trigger it', () => {
    const base = { lastSuccess: '', windowAttempts: 1, windowSucceeded: 0, windowFailed: 0, windowCardStep: 1, latest: [] };
    assert.equal(buttonHealth(base).word, 'quiet');
    assert.equal(buttonHealth({ ...base, windowAttempts: 3, windowCardStep: 2, windowSucceeded: 1 }).word, 'working');
    // A failure in the window is reported first (rule order).
    assert.match(buttonHealth({ ...base, windowAttempts: 3, windowCardStep: 2, windowFailed: 1 }).line, /1 attempt failed/);
  });

  it('a succeeded row is never marked "reached card entry"', async () => {
    const db = sqliteDb([attempt({ status: 'succeeded', provider_status: 'processing' })]);
    const html = renderSummaryPage({ summary: await loadSummary({ DB: db }, now), email: '' });
    assert.doesNotMatch(html, /<td class="ad-soft">processing<span/);
  });

  it('"last rechecked" note', () => {
    const at = '2026-12-04T08:05:00.000Z';
    assert.equal(recheckNote({ ready: true, last: { finishedAt: at, trigger: 'button', checked: 3, updated: 1, unanswered: 0 } }),
      'Last rechecked with Yoco 2026-12-04 10:05 SAST, by hand: 3 open checkouts asked, 1 updated.');
    assert.equal(recheckNote(null), 'Recheck with Yoco is off until database migration 0004 is applied.');
  });
});
