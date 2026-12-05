import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { onRequestPost as contact } from '../functions/api/contact.js';
import { CONTACT_CC, CONTACT_FROM, CONTACT_TO } from '../lib/contact-recipients.js';
import {
  buildResendEmail,
  cleanSubject,
  deliverViaResend,
  isTestSecret,
  looksAutomated,
  rateLimited,
  resetRateLimit,
  validateContact,
} from '../lib/contact.js';
import { MAX_MAILTO_LENGTH, escapeHtml, formatSentAt, messageToHtml, replyHref } from '../lib/contact-email.js';

const SECRET = '0x4AAAAAAATESTSECRET';
const RESEND_KEY = 're_test_not_a_real_key';
const ENV = { TURNSTILE_SECRET_KEY: SECRET, RESEND_API_KEY: RESEND_KEY };
const GOOD = {
  name: 'Thandi',
  email: 'thandi@example.com',
  subject: 'press',
  message: 'Hello there.\nSecond line.',
  _elapsed: '12000',
  'cf-turnstile-response': 'token-abc',
};

let calls;

beforeEach(() => {
  resetRateLimit();
  calls = [];
});

afterEach(() => {
  delete globalThis.fetch;
});

/** Route fetches by host. Each handler returns a Response or throws. */
function mockFetch({ siteverify, resend }) {
  globalThis.fetch = async (url, init) => {
    const host = new URL(url).hostname;
    calls.push({ host, url: String(url), init, body: JSON.parse(init.body) });
    if (host === 'challenges.cloudflare.com') return siteverify();
    if (host === 'api.resend.com') return resend();
    throw new Error(`unexpected fetch ${url}`);
  };
}

const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
const passVerify = () => ok({ success: true, action: 'contact', hostname: 'greendegree.org', 'error-codes': [] });
const passSend = () => ok({ id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' });
const resendError = (status, name, message = 'nope') =>
  new Response(JSON.stringify({ statusCode: status, name, message }), { status, headers: { 'Content-Type': 'application/json' } });

function post(fields, { json = true, headers = {}, ip = '203.0.113.7' } = {}) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return new Request('https://greendegree.org/api/contact', {
    method: 'POST',
    headers: {
      Origin: 'https://greendegree.org',
      'CF-Connecting-IP': ip,
      ...(json ? { Accept: 'application/json' } : {}),
      ...headers,
    },
    body,
  });
}

const run = (request, env = ENV) => contact({ request, env });

describe('field checks', () => {
  it('accepts a normal message and trims it', () => {
    const r = validateContact({ ...GOOD, name: '  Thandi  ' });
    assert.equal(r.ok, true);
    assert.equal(r.value.name, 'Thandi');
    assert.equal(r.value.message, 'Hello there.\nSecond line.');
  });

  it('rejects missing, oversized, bad-email, and linked names', () => {
    assert.equal(validateContact({ ...GOOD, message: '   ' }).reason, 'missing');
    assert.equal(validateContact({ ...GOOD, message: 'x'.repeat(5001) }).reason, 'too_long');
    assert.equal(validateContact({ ...GOOD, subject: '' }).reason, 'missing');
    assert.equal(validateContact({ ...GOOD, subject: ' \u200B\t ' }).reason, 'missing');
    assert.equal(validateContact({ ...GOOD, subject: 'x'.repeat(121) }).reason, 'too_long');
    assert.equal(validateContact({ ...GOOD, email: 'not-an-email' }).reason, 'email');
    assert.equal(validateContact({ ...GOOD, name: 'Visit https://spam.example' }).reason, 'name_link');
  });

  it('takes any free-text subject up to 120 characters', () => {
    assert.equal(validateContact({ ...GOOD, subject: 'bags for our school fête — 40 learners' }).value.subject, 'bags for our school fête — 40 learners');
    assert.equal(validateContact({ ...GOOD, subject: 'x'.repeat(120) }).ok, true);
  });

  it('makes the subject header-safe', () => {
    assert.equal(cleanSubject('hi\r\nBcc: x@y.z'), 'hi Bcc: x@y.z');
    assert.equal(cleanSubject('a\u2028b\u0085c\u0090d'), 'a b cd');
    assert.equal(cleanSubject('pay\u202Emoc.lam\u200B'), 'paymoc.lam');
    assert.equal(cleanSubject('  lots   of\t\tspace  '), 'lots of space');
    assert.equal(cleanSubject('\u0000\u0007bell'), 'bell');
    assert.equal(cleanSubject(undefined), '');
  });

  it('flattens line breaks out of single-line fields', () => {
    assert.equal(validateContact({ ...GOOD, name: 'A\r\nBcc: x@y.z' }).value.name, 'A Bcc: x@y.z');
  });

  it('flags the honeypot and too-fast sends, but not a blank timer', () => {
    assert.equal(looksAutomated({ ...GOOD, website: 'http://x' }), 'honeypot');
    assert.equal(looksAutomated({ ...GOOD, _elapsed: '900' }), 'too_fast');
    assert.equal(looksAutomated({ ...GOOD, _elapsed: '' }), null);
    assert.equal(looksAutomated(GOOD), null);
  });

  it('builds a header-safe email even from raw input', () => {
    const email = buildResendEmail({
      name: 'Eve\r\nBcc: victim@example.com',
      email: 'eve@example.com\r\nBcc: victim@example.com',
      subject: 'hi\r\nBcc: victim@example.com\u2028X-Evil: 1',
      message: 'line one\nline two',
    });
    for (const value of [email.subject, ...email.reply_to]) assert.ok(!/[\r\n\u2028]/.test(value), value);
    assert.equal(email.subject, '[greendegree.org] hi Bcc: victim@example.com X-Evil: 1');
    // Two reply-to addresses: the visitor's (one header-safe token) and the group.
    assert.equal(email.reply_to.length, 2);
    for (const value of email.reply_to) assert.ok(!/\s/.test(value), value);
    assert.equal(email.reply_to[0], 'eve@example.comBcc:victim@example.com');
    assert.equal(email.reply_to[1], CONTACT_TO);
    assert.ok(email.text.includes('Name: Eve Bcc: victim@example.com\n'));
    assert.equal(email.bcc, undefined);
    assert.equal(email.cc, undefined);
    assert.deepEqual(email.to, [CONTACT_TO]);
  });

  it('replies to the visitor and the group, listing the group once', () => {
    const msg = { name: 'Thandi', email: 'thandi@example.com', subject: 'press', message: 'Hi.' };
    assert.deepEqual(buildResendEmail(msg).reply_to, ['thandi@example.com', 'hello@greendegree.org']);
    // A visitor writing from the group's own address: no duplicate.
    assert.deepEqual(buildResendEmail({ ...msg, email: 'Hello@GreenDegree.org' }).reply_to, ['hello@greendegree.org']);
  });

  it('recognises only Cloudflare dummy secrets as test secrets', () => {
    assert.equal(isTestSecret('1x0000000000000000000000000000000AA'), true);
    assert.equal(isTestSecret('2x0000000000000000000000000000000AA'), true);
    assert.equal(isTestSecret(SECRET), false);
  });

  it('rate limits a burst from one address', () => {
    for (let i = 0; i < 5; i++) assert.equal(rateLimited('198.51.100.1', 1000 + i), false);
    assert.equal(rateLimited('198.51.100.1', 2000), true);
    assert.equal(rateLimited('198.51.100.2', 2000), false);
    assert.equal(rateLimited('198.51.100.1', 1000 + 10 * 60 * 1000 + 5), false);
  });
});

describe('POST /api/contact', () => {
  it('verifies the token, then forwards to the configured recipients', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const res = await run(post(GOOD));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.secret, SECRET);
    assert.equal(calls[0].body.response, 'token-abc');
    assert.equal(calls[0].body.remoteip, '203.0.113.7');
    assert.equal(calls[0].body.idempotency_key, undefined);

    const sent = calls[1];
    assert.equal(CONTACT_TO, 'hello@greendegree.org');
    assert.deepEqual(CONTACT_CC, []);
    assert.equal(CONTACT_FROM, 'greendegree website <contact@mail.greendegree.org>');
    assert.equal(sent.url, 'https://api.resend.com/emails');
    assert.equal(sent.init.method, 'POST');
    assert.equal(sent.init.headers.Authorization, `Bearer ${RESEND_KEY}`);
    assert.match(sent.init.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
    assert.equal(sent.body.from, CONTACT_FROM);
    assert.deepEqual(sent.body.to, ['hello@greendegree.org']);
    assert.equal(sent.body.cc, undefined);
    assert.deepEqual(sent.body.reply_to, ['thandi@example.com', 'hello@greendegree.org']);
    assert.equal(sent.body.subject, '[greendegree.org] press');
    assert.ok(sent.body.text.includes('Name: Thandi\n'));
    assert.ok(sent.body.text.includes('Email: thandi@example.com\n'));
    assert.ok(sent.body.text.includes(GOOD.message));
    assert.match(sent.body.html, /^<!DOCTYPE html>/);
    assert.ok(sent.body.html.includes('Hello there.<br>\nSecond line.'));
    assert.ok(!JSON.stringify(sent.body).includes('token-abc'), 'no Turnstile token forwarded');
  });

  it('uses a fresh Idempotency-Key for each submission', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    await run(post(GOOD));
    await run(post(GOOD));
    const keys = calls.filter((c) => c.host === 'api.resend.com').map((c) => c.init.headers['Idempotency-Key']);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  });

  it('retries once, with the same Idempotency-Key, after a network error or 5xx', async () => {
    let n = 0;
    mockFetch({ siteverify: passVerify, resend: () => (n++ === 0 ? resendError(500, 'internal_server_error') : passSend()) });
    let res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: true });
    let sends = calls.filter((c) => c.host === 'api.resend.com');
    assert.equal(sends.length, 2);
    assert.equal(sends[0].init.headers['Idempotency-Key'], sends[1].init.headers['Idempotency-Key']);

    calls = [];
    n = 0;
    mockFetch({ siteverify: passVerify, resend: () => { if (n++ === 0) throw new TypeError('fetch failed'); return passSend(); } });
    res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls.filter((c) => c.host === 'api.resend.com').length, 2);
  });

  it('does not retry a 4xx or a timeout', async () => {
    for (const resend of [() => resendError(422, 'validation_error'), () => { throw new DOMException('t', 'TimeoutError'); }]) {
      calls = [];
      resetRateLimit();
      mockFetch({ siteverify: passVerify, resend });
      const res = await run(post(GOOD));
      assert.equal(res.status, 503);
      assert.equal(calls.filter((c) => c.host === 'api.resend.com').length, 1);
    }
  });

  it('does not call Resend without an API key', async () => {
    const r = await deliverViaResend({ apiKey: '  ', message: validateContact(GOOD).value });
    assert.deepEqual(r, { ok: false, cause: 'resend_no_key', detail: 'RESEND_API_KEY not set' });
  });

  it('pretends to succeed for the honeypot and sends nothing', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const res = await run(post({ ...GOOD, website: 'https://seo.example' }));
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls.length, 0);
  });

  it('pretends to succeed for a form filled in under three seconds', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const res = await run(post({ ...GOOD, _elapsed: '1200' }));
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls.length, 0);
  });

  it('refuses a missing or failed Turnstile token and does not send', async () => {
    mockFetch({ siteverify: () => ok({ success: false, 'error-codes': ['invalid-input-response'] }), resend: passSend });
    let res = await run(post({ ...GOOD, 'cf-turnstile-response': '' }));
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { ok: false, error: 'verify' });
    assert.equal(calls.length, 0);

    res = await run(post(GOOD));
    assert.equal(res.status, 403);
    assert.equal(calls.filter((c) => c.host === 'api.resend.com').length, 0);
  });

  it('rejects a token minted for another action or hostname', async () => {
    mockFetch({ siteverify: () => ok({ success: true, action: 'login' }), resend: passSend });
    let res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: false, error: 'verify' });

    mockFetch({ siteverify: () => ok({ success: true, action: 'contact', hostname: 'evil.example' }), resend: passSend });
    res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: false, error: 'verify' });
    assert.equal(calls.filter((c) => c.host === 'api.resend.com').length, 0);
  });

  it('lets Cloudflare test secrets through the hostname check (they answer example.com)', async () => {
    mockFetch({ siteverify: () => ok({ success: true, action: 'contact', hostname: 'example.com' }), resend: passSend });
    const res = await run(post(GOOD), { ...ENV, TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' });
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('says unavailable (not "you failed") when Turnstile cannot be reached', async () => {
    mockFetch({ siteverify: () => { throw new TypeError('network'); }, resend: passSend });
    let res = await run(post(GOOD));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });

    mockFetch({ siteverify: () => ok({ success: false, 'error-codes': ['internal-error'] }), resend: passSend });
    res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });
  });

  it('says unavailable when Resend refuses or is down', async () => {
    mockFetch({ siteverify: passVerify, resend: () => resendError(403, 'invalid_from_address') });
    let res = await run(post(GOOD));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });

    mockFetch({ siteverify: passVerify, resend: () => new Response('<html>', { status: 502 }) });
    res = await run(post(GOOD));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });
  });

  it('says unavailable, after the Turnstile check, when RESEND_API_KEY is missing', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const res = await run(post(GOOD), { TURNSTILE_SECRET_KEY: SECRET });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });
    assert.deepEqual(calls.map((c) => c.host), ['challenges.cloudflare.com']);
  });

  it('logs one distinct cause for each "unavailable", with no secret or visitor details', async () => {
    const cases = [
      [{ siteverify: () => { throw new TypeError('fetch failed'); } }, 'turnstile_network'],
      [{ siteverify: () => { throw new DOMException('t', 'TimeoutError'); } }, 'turnstile_timeout'],
      [{ siteverify: () => new Response('', { status: 502 }) }, 'turnstile_http_502'],
      [{ siteverify: () => new Response('<html>', { status: 200 }) }, 'turnstile_bad_json'],
      [{ siteverify: () => ok({ success: false, 'error-codes': ['invalid-input-secret'] }) }, 'turnstile_invalid-input-secret'],
      [{ siteverify: () => ok({ success: false, 'error-codes': ['internal-error'] }) }, 'turnstile_internal-error'],
      // Resend's message can echo the addresses; only its error name is logged.
      [{ resend: () => resendError(422, 'validation_error', `Invalid reply_to: ${GOOD.email}`) }, 'resend_http_422'],
      [{ resend: () => resendError(401, 'missing_api_key') }, 'resend_http_401'],
      [{ resend: () => resendError(403, 'invalid_from_address') }, 'resend_http_403'],
      [{ resend: () => resendError(429, 'rate_limit_exceeded') }, 'resend_http_429'],
      [{ resend: () => resendError(500, 'internal_server_error') }, 'resend_http_500'],
      [{ resend: () => new Response('<html>', { status: 503 }) }, 'resend_http_503'],
      [{ resend: () => { throw new TypeError('fetch failed'); } }, 'resend_network'],
      [{ resend: () => { throw new DOMException('t', 'TimeoutError'); } }, 'resend_timeout'],
      [{ env: { TURNSTILE_SECRET_KEY: SECRET } }, 'resend_no_key'],
    ];
    const original = console.error;
    try {
      for (const [{ env = ENV, ...routes }, cause] of cases) {
        const lines = [];
        console.error = (...args) => lines.push(args);
        mockFetch({ siteverify: passVerify, resend: passSend, ...routes });
        resetRateLimit();
        const res = await run(post(GOOD), env);
        assert.equal(res.status, 503, cause);
        assert.equal(lines.length, 1, cause);
        assert.equal(lines[0][0], 'Contact: unavailable');
        assert.equal(lines[0][1].cause, cause);
        const logged = JSON.stringify(lines);
        assert.ok(!logged.includes(SECRET) && !logged.includes(RESEND_KEY), 'no secret in logs');
        assert.ok(!logged.includes(GOOD.email) && !logged.includes(GOOD.message), 'no visitor details in logs');
      }
    } finally {
      console.error = original;
    }
  });

  it('answers unavailable, not a bare 500, if the function throws', async () => {
    const original = console.error;
    const lines = [];
    console.error = (...args) => lines.push(args);
    try {
      mockFetch({ siteverify: passVerify, resend: passSend });
      const env = { get TURNSTILE_SECRET_KEY() { throw new Error('boom'); } };
      const res = await run(post(GOOD), env);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });
      assert.equal(lines[0][1].cause, 'exception');
    } finally {
      console.error = original;
    }
  });

  it('still delivers, without verification, before the secret is set', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const res = await run(post({ ...GOOD, 'cf-turnstile-response': '' }), { RESEND_API_KEY: RESEND_KEY });
    assert.deepEqual(await res.json(), { ok: true });
    assert.deepEqual(calls.map((c) => c.host), ['api.resend.com']);
  });

  it('rejects bad fields before calling anyone', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const res = await run(post({ ...GOOD, email: 'nope' }));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: 'invalid' });
    assert.equal(calls.length, 0);
  });

  it('rejects other origins and oversized bodies', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    let res = await run(post(GOOD, { headers: { Origin: 'https://evil.example' } }));
    assert.equal(res.status, 400);
    res = await run(post(GOOD, { headers: { 'Content-Length': '999999' } }));
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  });

  it('caps a streamed body with no Content-Length', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const chunk = new TextEncoder().encode('message=' + 'x'.repeat(10_000));
    let pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls > 100) return controller.close();
        controller.enqueue(chunk);
      },
    });
    const request = new Request('https://greendegree.org/api/contact', {
      method: 'POST',
      headers: { Origin: 'https://greendegree.org', Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: stream,
      duplex: 'half',
    });
    assert.equal(request.headers.get('Content-Length'), null);
    const res = await run(request);
    assert.equal(res.status, 400);
    assert.ok(pulls < 10, `stopped reading early (pulled ${pulls} chunks)`);
    assert.equal(calls.length, 0);
  });

  it('accepts a plain urlencoded post', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    const request = new Request('https://greendegree.org/api/contact', {
      method: 'POST',
      headers: { Origin: 'https://greendegree.org', Accept: 'application/json' },
      body: new URLSearchParams(GOOD),
    });
    assert.deepEqual(await (await run(request)).json(), { ok: true });
  });

  it('returns 429 after a burst from one address', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    for (let i = 0; i < 5; i++) await run(post(GOOD));
    const res = await run(post(GOOD));
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { ok: false, error: 'rate_limited' });
  });

  it('does not count junk posts toward the rate limit', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    for (let i = 0; i < 20; i++) await run(post({ ...GOOD, email: 'nope' }));
    for (let i = 0; i < 20; i++) await run(post({ ...GOOD, website: 'x' }));
    const res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('redirects plain form posts back to the page with the outcome', async () => {
    mockFetch({ siteverify: passVerify, resend: passSend });
    let res = await run(post(GOOD, { json: false }));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('Location'), 'https://greendegree.org/contact?sent=1#ct-nojs-sent');

    res = await run(post({ ...GOOD, 'cf-turnstile-response': '' }, { json: false }));
    assert.equal(res.headers.get('Location'), 'https://greendegree.org/contact?error=verify#ct-nojs-error');
  });
});

describe('contact email HTML', () => {
  const SENT = new Date('2026-12-05T12:32:00Z');
  const HOSTILE = {
    name: `<script>alert(1)</script> "Eve" O'Neil\r\nBcc: x@y.z`,
    email: `eve"onmouseover="alert(1)@example.com`,
    subject: `<img src=x onerror=alert(1)> 'quoted' & "double"`,
    message: `<script>alert("x")</script>\r\n<a href="javascript:alert(1)">click</a>\nline & 'three'\u2028four`,
  };

  it('sends both an html and a text part', () => {
    const email = buildResendEmail(
      { name: 'Thandi', email: 'thandi@example.com', subject: 'press', message: 'Hi.\nBye.' },
      { sentAt: SENT },
    );
    assert.equal(typeof email.text, 'string');
    assert.equal(typeof email.html, 'string');
    assert.match(email.html, /^<!DOCTYPE html>/);
    assert.ok(email.text.includes('Hi.\nBye.'));
    assert.ok(email.text.includes('Sent 5 December 2026, 14:32 SAST via the contact form on greendegree.org.'));
    assert.ok(email.html.includes('Hi.<br>\nBye.'));
    assert.ok(email.html.includes('>Reply to Thandi</a>'));
    assert.ok(
      email.html.includes(
        'href="mailto:thandi@example.com?cc=hello@greendegree.org&amp;subject=Re%3A%20press&amp;body=' +
          '%0D%0A%0D%0AOn%205%20December%202026%2C%2014%3A32%20SAST%2C%20Thandi%20%3Cthandi%40example.com%3E%20wrote%3A' +
          '%0D%0A%3E%20Hi.%0D%0A%3E%20Bye."',
      ),
    );
    assert.ok(email.html.includes('Sent 5 December 2026, 14:32 SAST'));
  });

  it('keeps no external resources or tracking in the html', () => {
    const { html } = buildResendEmail(
      { name: 'Thandi', email: 'thandi@example.com', subject: 'press', message: 'Hi.' },
      { sentAt: SENT },
    );
    assert.ok(!/<(img|script|link|style|iframe)\b|\ssrc=|https?:\/\//i.test(html), 'no remote assets');
  });

  it('escapes every visitor value, however hostile', () => {
    const { html } = buildResendEmail(HOSTILE, { sentAt: SENT });
    // No visitor-made tags or attributes survive.
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<a href="javascript'));
    // No tag carries an event handler (escaped text may mention one; tags may not).
    assert.ok(!/<[a-z][^>]*\son\w+=/i.test(html));
    // The text is still there, escaped.
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &quot;Eve&quot; O&#39;Neil Bcc: x@y.z'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt; &#39;quoted&#39; &amp; &quot;double&quot;'));
    assert.ok(html.includes('&lt;a href=&quot;javascript:alert(1)&quot;&gt;click&lt;/a&gt;'));
    // Line breaks (CRLF, LF, U+2028) become <br>, nothing else.
    assert.ok(html.includes('&lt;/script&gt;<br>\n&lt;a href'));
    assert.ok(html.includes('line &amp; &#39;three&#39;<br>\nfour'));
    // Every href is a mailto with no raw quote, space or angle bracket inside.
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    assert.equal(hrefs.length, 2);
    for (const href of hrefs) {
      assert.ok(href.startsWith('mailto:'), href);
      assert.ok(!/[\s<>"]/.test(href), href);
    }
  });

  it('builds a mailto that cannot add recipients or headers', () => {
    const href = replyHref('a@b.co?cc=boss@x.com&bcc=c@d.e', 'hi\r\nbody=evil');
    assert.equal(
      href,
      'mailto:a@b.co%3Fcc%3Dboss@x.com%26bcc%3Dc@d.e?cc=hello@greendegree.org&amp;subject=Re%3A%20hi%0D%0Abody%3Devil',
    );
    assert.equal(replyHref(`x'@y.co`, ''), 'mailto:x&#39;@y.co?cc=hello@greendegree.org');
  });

  /** Decode an href back to { to, params } the way a mail app would. */
  function parseMailto(href) {
    const raw = href.replace(/&amp;/g, '&').replace(/&#39;/g, "'");
    assert.ok(!/&(?!amp;|#39;)/.test(href.replace(/&amp;|&#39;/g, '')), 'href is HTML-escaped');
    const url = new URL(raw);
    assert.equal(url.protocol, 'mailto:');
    return { to: decodeURIComponent(url.pathname), params: [...url.searchParams] };
  }

  it('prefills the reply with the original message quoted', () => {
    const href = replyHref('thandi@example.com', 'press', {
      name: 'Thandi Mokoena',
      message: 'Hi Anne,\r\n\r\nCan we order 40 bags?\nThanks',
      sentAt: SENT,
    });
    const { to, params } = parseMailto(href);
    assert.equal(to, 'thandi@example.com');
    assert.deepEqual(params.map(([k]) => k), ['cc', 'subject', 'body']);
    assert.equal(params[0][1], 'hello@greendegree.org');
    assert.equal(params[1][1], 'Re: press');
    assert.equal(
      params[2][1],
      '\r\n\r\nOn 5 December 2026, 14:32 SAST, Thandi Mokoena <thandi@example.com> wrote:\r\n' +
        '> Hi Anne,\r\n> \r\n> Can we order 40 bags?\r\n> Thanks',
    );
    // Line breaks are CRLF, fully percent-encoded.
    assert.ok(href.includes('%0D%0A%3E%20Thanks'));
    assert.ok(!/%0A/.test(href.replace(/%0D%0A/g, '')), 'no bare LF');
  });

  it('shortens a long quote to keep the link short', () => {
    const long = Array.from({ length: 400 }, (_, i) => `Line ${i} of a very long message, fête.`).join('\n');
    const href = replyHref('thandi@example.com', 'press', { name: 'Thandi', message: long, sentAt: SENT });
    const raw = href.replace(/&amp;/g, '&');
    assert.ok(raw.length <= MAX_MAILTO_LENGTH, `length ${raw.length}`);
    assert.ok(raw.length > MAX_MAILTO_LENGTH - 60, 'uses most of the room');
    const body = parseMailto(href).params.find(([k]) => k === 'body')[1];
    assert.ok(body.includes('wrote:\r\n> Line 0 of a very long message, fête.\r\n> Line 1'));
    assert.ok(body.endsWith(' […]'));
    assert.ok(!body.includes('Line 399'));
    // A short message is not cut.
    const short = replyHref('a@b.co', 'x', { name: 'A', message: 'Hi.', sentAt: SENT });
    assert.ok(!decodeURIComponent(short.replace(/&amp;/g, '&')).includes('[…]'));
  });

  it('keeps hostile input inert inside the quoted reply', () => {
    const href = replyHref('eve@example.com', 'hi&cc=boss@x.com', {
      name: 'Eve</a><a href="javascript:alert(1)">\r\nBcc: v@x.com',
      message: 'a&cc=boss@x.com&bcc=c@d.e?to=x@y.z&subject=evil\r\nBcc: v@x.com\n</a><script>x</script>\njavascript:alert(1)\uD800',
      sentAt: SENT,
    });
    assert.ok(href.startsWith('mailto:eve@example.com?cc=hello@greendegree.org&amp;subject='));
    assert.ok(!/[\s<>"]/.test(href), 'no raw specials in the href');
    assert.ok(!/javascript:/i.test(href), 'javascript: is encoded');
    const { to, params } = parseMailto(href);
    assert.equal(to, 'eve@example.com');
    // Exactly the fixed cc, one subject and one body: no extra cc, bcc, to or second subject.
    assert.deepEqual(params.map(([k]) => k), ['cc', 'subject', 'body']);
    assert.equal(params[0][1], CONTACT_TO);
    assert.equal(params[1][1], 'Re: hi&cc=boss@x.com');
    const body = params[2][1];
    assert.ok(body.includes('Eve</a><a href="javascript:alert(1)"> Bcc: v@x.com <eve@example.com> wrote:'));
    assert.ok(body.includes('> a&cc=boss@x.com&bcc=c@d.e?to=x@y.z&subject=evil\r\n> Bcc: v@x.com\r\n> </a>'));
    assert.ok(body.endsWith('> javascript:alert(1)\uFFFD'));
  });

  it('never puts anything but the visitor and the fixed group cc in the reply link', () => {
    const hostile = { ...HOSTILE, subject: 'x&cc=boss@x.com&bcc=c@d.e', message: '?cc=boss@x.com&to=y@z.co' };
    const { html } = buildResendEmail(hostile, { sentAt: SENT });
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    assert.equal(hrefs.length, 2);
    for (const href of hrefs) {
      const { params } = parseMailto(href);
      assert.deepEqual(params.map(([k]) => k), ['cc', 'subject', 'body']);
      assert.deepEqual(params.filter(([k]) => k === 'cc'), [['cc', 'hello@greendegree.org']]);
      const query = href.split('?')[1];
      assert.equal(query.match(/(^|&(amp;)?)cc=/gi).length, 1, href);
      assert.ok(!/(^|&(amp;)?)(bcc|to)=/i.test(query), href);
    }
  });

  it('leaves the cc out when the visitor writes from the group address', () => {
    const { params, to } = parseMailto(replyHref('hello@greendegree.org', 'hi', { name: 'A', message: 'x', sentAt: SENT }));
    assert.equal(to, 'hello@greendegree.org');
    assert.deepEqual(params.map(([k]) => k), ['subject', 'body']);
  });

  it('escapes the five HTML specials and keeps line breaks', () => {
    assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
    assert.equal(escapeHtml(undefined), '');
    assert.equal(messageToHtml('a\r\nb\rc\n<d>'), 'a<br>\nb<br>\nc<br>\n&lt;d&gt;');
  });

  it('strips invisible bidi characters from the displayed name', () => {
    const { html } = buildResendEmail({ ...HOSTILE, name: 'Ann\u202Eevil\u200B' }, { sentAt: SENT });
    assert.ok(html.includes('>Reply to Annevil</a>'));
    assert.ok(!/[\u202E\u200B]/.test(html));
  });

  it('shows the time in South African time', () => {
    assert.equal(formatSentAt(SENT), '5 December 2026, 14:32 SAST');
  });
});
