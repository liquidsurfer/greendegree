import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { onRequestPost as device } from '../functions/api/device.js';
import { saveClientDevice, summarizeUserAgent, WINDOW_MS } from '../lib/client-device.js';
import { eraseExpiredDonorDetails } from '../lib/donor-retention.js';
import {
  ADMIN_HEADERS,
  deviceLine,
  donorPackLines,
  evidencePack,
  heardVia,
  loadSummary,
  PACK_SCRIPT,
  renderSummaryPage,
} from '../lib/payment-admin.js';

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const BASE = ['0001_create_payment_attempts.sql', '0002_add_refunded_cents.sql', '0003_add_donor_details.sql'];
const ALL = [...BASE, '0004_add_payment_rechecks.sql', '0005_add_client_device.sql'];

const UA = {
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  iphoneSafari26: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  iphoneInstagram: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 330.0.0.0 (iPhone14,5; iOS 17_5; en_ZA; en; scale=3.00; 1170x2532; 123456789)',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  iphoneWebview: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  androidChrome: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  androidSamsung: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  androidFacebook: 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/490.0.0.0;]',
  androidWebview: 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
  ipadDesktop: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  windowsEdge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  macFirefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.1; rv:133.0) Gecko/20100101 Firefox/133.0',
};

function sqliteDb(seed = [], migrations = ALL) {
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

function post(body, { db, origin = 'https://greendegree.org', ua = UA.iphoneSafari, raw } = {}) {
  const headers = { 'Content-Type': 'application/json', 'User-Agent': ua };
  if (origin) headers.Origin = origin;
  return device({
    env: db ? { DB: db } : {},
    request: new Request('https://greendegree.org/api/device', { method: 'POST', headers, body: raw ?? JSON.stringify(body) }),
  });
}

async function quiet(fn) {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

describe('device summary from the user agent', () => {
  it('reduces common user agents to device, OS and browser', () => {
    assert.equal(summarizeUserAgent(UA.iphoneSafari), 'iPhone, iOS 18, Safari');
    assert.equal(summarizeUserAgent(UA.iphoneSafari26), 'iPhone, iOS 26, Safari');
    assert.equal(summarizeUserAgent(UA.iphoneInstagram), 'iPhone, iOS 17, Instagram in-app browser');
    assert.equal(summarizeUserAgent(UA.iphoneChrome), 'iPhone, iOS 18, Chrome');
    assert.equal(summarizeUserAgent(UA.iphoneWebview), 'iPhone, iOS 18, in-app browser');
    assert.equal(summarizeUserAgent(UA.androidChrome), 'Android phone, Chrome');
    assert.equal(summarizeUserAgent(UA.androidSamsung), 'Android phone, Samsung Internet');
    assert.equal(summarizeUserAgent(UA.androidFacebook), 'Android phone, Facebook in-app browser');
    assert.equal(summarizeUserAgent(UA.androidWebview), 'Android phone, Android in-app browser');
    assert.equal(summarizeUserAgent(UA.windowsEdge), 'Windows computer, Edge');
    assert.equal(summarizeUserAgent(UA.macFirefox), 'Mac, Firefox');
  });

  it('treats a "Macintosh" with touch as an iPad', () => {
    assert.equal(summarizeUserAgent(UA.ipadDesktop), 'Mac, Safari');
    assert.equal(summarizeUserAgent(UA.ipadDesktop, { touch: true }), 'iPad, iPadOS 18, Safari');
  });

  it('never echoes anything from the user agent beyond fixed words and a version number', () => {
    assert.equal(summarizeUserAgent(''), 'unknown device');
    assert.equal(summarizeUserAgent(undefined), 'unknown device');
    assert.equal(summarizeUserAgent('<script>alert(1)</script> thandi@example.org'), 'unknown device, unknown browser');
    const summary = summarizeUserAgent(UA.iphoneInstagram);
    assert.doesNotMatch(summary, /iPhone14,5|1170x2532|123456789|en_ZA/);
  });
});

describe('/api/device', () => {
  it('saves the summary and Apple Pay once, inside the window', async () => {
    const db = sqliteDb([attempt()]);
    const res = await post({ attemptId: ATTEMPT, applePay: true, touch: false }, { db });
    assert.equal(res.status, 200);
    const row = db.row(ATTEMPT);
    assert.equal(row.client_device, 'iPhone, iOS 18, Safari');
    assert.equal(row.client_apple_pay, 1);

    // Write once: a second post (other browser) changes nothing, and says the same.
    const again = await post({ attemptId: ATTEMPT, applePay: false }, { db, ua: UA.windowsEdge });
    assert.equal(again.status, 200);
    assert.equal(db.row(ATTEMPT).client_device, 'iPhone, iOS 18, Safari');
    assert.equal(db.row(ATTEMPT).client_apple_pay, 1);
  });

  it('stores unknown Apple Pay as NULL and never the raw user agent', async () => {
    const db = sqliteDb([attempt()]);
    await post({ attemptId: ATTEMPT, applePay: 'yes' }, { db, ua: UA.androidChrome });
    const row = db.row(ATTEMPT);
    assert.equal(row.client_device, 'Android phone, Chrome');
    assert.equal(row.client_apple_pay, null);
    assert.ok(!Object.values(row).some((value) => typeof value === 'string' && value.includes('Mozilla')));
  });

  it('refuses after the 15-minute window and for unknown attempts, without saying so', async () => {
    const now = Date.now();
    const db = sqliteDb([attempt({ attempted_at: new Date(now - WINDOW_MS - 1000).toISOString() })]);
    assert.equal((await post({ attemptId: ATTEMPT, applePay: true }, { db })).status, 200);
    assert.equal(db.row(ATTEMPT).client_device, null);
    assert.equal((await post({ attemptId: OTHER, applePay: true }, { db })).status, 200);
  });

  it('checks origin, body and attempt id', async () => {
    const db = sqliteDb([attempt()]);
    assert.equal((await post({ attemptId: ATTEMPT }, { db, origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(null, { db, raw: 'not json' })).status, 400);
    assert.equal((await post(null, { db, raw: 'x'.repeat(2000) })).status, 413);
    assert.equal((await post(null, { db, raw: '[]' })).status, 400);
    assert.equal((await post({ attemptId: 'nope' }, { db })).status, 400);
    assert.equal(db.row(ATTEMPT).client_device, null);
  });

  it('saves nothing (and does not error) before migration 0005 or without a database', async () => {
    const db = sqliteDb([attempt()], BASE);
    assert.deepEqual(await saveClientDevice({ DB: db }, { attemptId: ATTEMPT, userAgent: UA.iphoneSafari }), { ok: true, saved: false });
    assert.equal((await post({ attemptId: ATTEMPT }, {})).status, 200);
  });

  it('reports a real write failure as 503', async () => {
    const db = { prepare() { return { bind() { return this; }, async run() { throw new Error('D1 down'); } }; } };
    const res = await quiet(() => post({ attemptId: ATTEMPT }, { db }));
    assert.equal(res.status, 503);
  });

  it('is left alone by the donor-details retention job', async () => {
    const old = new Date(Date.now() - 3 * 365 * 24 * 3600 * 1000).toISOString();
    const db = sqliteDb([attempt({ attempted_at: old, donor_name: 'Thandi', client_device: 'iPhone, iOS 18, Safari', client_apple_pay: 1 })]);
    await eraseExpiredDonorDetails({ DB: db });
    const row = db.row(ATTEMPT);
    assert.equal(row.donor_name, null);
    assert.equal(row.client_device, 'iPhone, iOS 18, Safari');
  });
});

const FAILED_ROW = {
  attempt_id: ATTEMPT,
  checkout_id: 'ch_abc123',
  payment_id: null,
  amount_cents: 75050,
  currency: 'ZAR',
  refunded_cents: 0,
  status: 'failed',
  provider_status: 'started',
  last_source: 'return',
  error_code: 'payment_failed',
  error_message: 'Card declined\nby issuer',
  processing_mode: 'live',
  attempted_at: '2026-12-02T12:05:31.000Z',
  updated_at: '2026-12-02T12:07:02.000Z',
  history: [
    '2026-12-02T12:05:31.000Z checkout created',
    '2026-12-02T12:06:40.000Z recheck created started',
    '2026-12-02T12:07:02.000Z return failed payment_failed Card declined',
  ].join('\n'),
  donor_name: 'Thandi Nkosi',
  donor_contact: 'thandi@example.org',
  client_device: 'iPhone, iOS 18, Safari',
  client_apple_pay: 1,
};

describe('evidence pack', () => {
  it('has the ids, amount, statuses, both times, how we know, error, mode and device', () => {
    const text = evidencePack(FAILED_ROW);
    const lines = text.split('\n');
    assert.ok(lines.includes(`Our attempt id: ${ATTEMPT}`));
    assert.ok(lines.includes('Yoco checkout id: ch_abc123'));
    assert.ok(lines.includes('Yoco payment id: none'));
    assert.ok(lines.includes('Amount: R750.50 (75050 cents ZAR)'));
    assert.ok(lines.includes('Our status: failed'));
    assert.ok(lines.includes('Yoco status: started'));
    assert.ok(lines.includes('Created: 2026-12-02 14:05 SAST (2026-12-02T12:05:31.000Z UTC)'));
    assert.ok(lines.includes('Last updated: 2026-12-02 14:07 SAST (2026-12-02T12:07:02.000Z UTC)'));
    assert.ok(lines.includes('How we know: last heard by return; heard via checkout, recheck, return'));
    assert.ok(lines.includes('Error: payment_failed: Card declined by issuer'));
    assert.ok(lines.includes('Processing mode: live'));
    assert.ok(lines.includes('Donor device: iPhone, iOS 18, Safari; Apple Pay available'));
    assert.ok(lines.includes('  2026-12-02T12:06:40.000Z recheck created started'));
  });

  it('never has the donor name or contact; those come only from donorPackLines', () => {
    const text = evidencePack(FAILED_ROW);
    assert.doesNotMatch(text, /Thandi|thandi@example\.org/);
    assert.equal(donorPackLines(FAILED_ROW), 'Donor name: Thandi Nkosi\nDonor contact: thandi@example.org');
    assert.equal(donorPackLines({ donor_name: 'Thandi' }), 'Donor name: Thandi\nDonor contact: not given');
    assert.equal(donorPackLines({}), '');
  });

  it('copes with a bare row: no history, no device, no error', () => {
    const text = evidencePack({ attempt_id: ATTEMPT, amount_cents: 15000, status: 'created', attempted_at: '2026-12-02T12:05:31.000Z', updated_at: '2026-12-02T12:05:31.000Z' });
    assert.match(text, /Yoco checkout id: none/);
    assert.match(text, /Yoco status: not reported/);
    assert.match(text, /Error: none/);
    assert.match(text, /Donor device: not recorded/);
    assert.doesNotMatch(text, /Last updated|Timeline/);
    assert.equal(deviceLine({ client_device: 'Mac, Safari', client_apple_pay: 0 }), 'Mac, Safari; Apple Pay not available');
    assert.equal(deviceLine({ client_device: 'Mac, Safari', client_apple_pay: null }), 'Mac, Safari');
  });

  it('drops a cut-off first history line and keeps sources in first-heard order', () => {
    assert.deepEqual(heardVia({ history: 'Z return failed\n2026-12-02T12:00:00.000Z webhook succeeded completed\n2026-12-02T12:01:00.000Z return succeeded completed' }), ['webhook', 'return']);
  });
});

describe('admin page: copy for Yoco', () => {
  const now = Date.parse('2026-12-03T12:00:00.000Z');

  it('renders a copy button per row with the pack, donor lines kept apart, the box off by default', async () => {
    const db = sqliteDb([attempt({ ...FAILED_ROW, history: FAILED_ROW.history, donor_name: '<b>Thandi</b>' })]);
    const summary = await loadSummary({ DB: db }, now);
    const html = renderSummaryPage({ summary, email: 'anne@greendegree.org', now: new Date(now) });
    assert.match(html, /<input type="checkbox" id="ad-pack-donor">/);
    assert.doesNotMatch(html, /id="ad-pack-donor" checked/);
    const button = html.match(/<button type="button" class="ad-copy"[^>]*>/)[0];
    const pack = button.match(/data-pack="([^"]*)"/)[1];
    assert.match(pack, /Our attempt id: 11111111/);
    assert.match(pack, /Donor device: iPhone, iOS 18, Safari; Apple Pay available/);
    assert.doesNotMatch(pack, /Last rechecked/);
    assert.doesNotMatch(pack, /Thandi|thandi@/);
    assert.match(button, /data-donor="Donor name: &lt;b&gt;Thandi&lt;\/b&gt;\nDonor contact: thandi@example\.org"/);
  });

  it('still loads before migration 0005, with the device "not recorded"', async () => {
    const { client_device: _d, client_apple_pay: _p, ...rest } = FAILED_ROW;
    const db = sqliteDb([attempt(rest)], BASE);
    const summary = await loadSummary({ DB: db }, now);
    const html = renderSummaryPage({ summary, email: '', now: new Date(now) });
    assert.match(html, /Donor device: not recorded/);
  });

  it('says when the row was last rechecked with Yoco (migration 0004)', async () => {
    const db = sqliteDb([attempt({ ...FAILED_ROW, rechecked_at: '2026-12-02T12:30:00.000Z' })]);
    const summary = await loadSummary({ DB: db }, now);
    const pack = evidencePack(summary.recent[0]);
    assert.match(pack, /Last rechecked with Yoco: 2026-12-02 14:30 SAST \(2026-12-02T12:30:00\.000Z UTC\)/);
  });

  it('still loads with 0004 applied but not 0005', async () => {
    const { client_device: _d, client_apple_pay: _p, ...rest } = FAILED_ROW;
    const db = sqliteDb([attempt(rest)], [...BASE, '0004_add_payment_rechecks.sql']);
    const summary = await loadSummary({ DB: db }, now);
    const html = renderSummaryPage({ summary, email: '', now: new Date(now) });
    assert.match(html, /Donor device: not recorded/);
  });

  it('allows exactly the copy script by hash in the CSP, and the recheck form', () => {
    const hash = createHash('sha256').update(PACK_SCRIPT).digest('base64');
    const csp = ADMIN_HEADERS['Content-Security-Policy'];
    assert.ok(csp.includes(`script-src 'sha256-${hash}'`), `update script-src in ADMIN_HEADERS to 'sha256-${hash}'`);
    assert.doesNotMatch(csp, /unsafe-inline'[^;]*;?\s*$|script-src[^;]*unsafe/);
    assert.equal(csp.match(/script-src [^;]*/)[0], `script-src 'sha256-${hash}'`);
    assert.match(csp, /form-action 'self'/);
    assert.equal(ADMIN_HEADERS['Referrer-Policy'], 'same-origin');
  });
});
