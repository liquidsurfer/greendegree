import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { onRequestPost as contact } from '../functions/api/contact.js';
import { CONTACT_CC, CONTACT_TO } from '../lib/contact-recipients.js';
import {
  formSubmitUrl,
  isTestSecret,
  looksAutomated,
  rateLimited,
  resetRateLimit,
  validateContact,
} from '../lib/contact.js';

const SECRET = '0x4AAAAAAATESTSECRET';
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
function mockFetch({ siteverify, formsubmit }) {
  globalThis.fetch = async (url, init) => {
    const host = new URL(url).hostname;
    calls.push({ host, url: String(url), init, body: JSON.parse(init.body) });
    if (host === 'challenges.cloudflare.com') return siteverify();
    if (host === 'formsubmit.co') return formsubmit();
    throw new Error(`unexpected fetch ${url}`);
  };
}

const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
const passVerify = () => ok({ success: true, action: 'contact', hostname: 'greendegree.org', 'error-codes': [] });
const passSend = () => ok({ success: 'true', message: 'The form was submitted successfully.' });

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

const run = (request, env = { TURNSTILE_SECRET_KEY: SECRET }) => contact({ request, env });

describe('field checks', () => {
  it('accepts a normal message and trims it', () => {
    const r = validateContact({ ...GOOD, name: '  Thandi  ' });
    assert.equal(r.ok, true);
    assert.equal(r.value.name, 'Thandi');
    assert.equal(r.value.message, 'Hello there.\nSecond line.');
  });

  it('rejects missing, oversized, unknown-subject, bad-email, and linked names', () => {
    assert.equal(validateContact({ ...GOOD, message: '   ' }).reason, 'missing');
    assert.equal(validateContact({ ...GOOD, message: 'x'.repeat(5001) }).reason, 'too_long');
    assert.equal(validateContact({ ...GOOD, subject: 'seo services' }).reason, 'subject');
    assert.equal(validateContact({ ...GOOD, email: 'not-an-email' }).reason, 'email');
    assert.equal(validateContact({ ...GOOD, name: 'Visit https://spam.example' }).reason, 'name_link');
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

  it('only sends to a plain email or alias', () => {
    assert.equal(formSubmitUrl(undefined), `https://formsubmit.co/ajax/${CONTACT_TO}`);
    assert.equal(formSubmitUrl(' a1b2c3d4e5 '), 'https://formsubmit.co/ajax/a1b2c3d4e5');
    assert.equal(formSubmitUrl('../evil?x=1'), `https://formsubmit.co/ajax/${CONTACT_TO}`);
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
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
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
    assert.equal(sent.url, 'https://formsubmit.co/ajax/hello@greendegree.org');
    assert.equal(sent.body._cc, undefined);
    assert.equal(sent.body._replyto, 'thandi@example.com');
    assert.equal(sent.body.message, GOOD.message);
    assert.equal(sent.body.website, undefined);
    assert.equal(sent.body['cf-turnstile-response'], undefined);
    assert.equal(sent.init.headers.Referer, 'https://greendegree.org/contact');
  });

  it('uses the FormSubmit alias when one is set', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    await run(post(GOOD), { TURNSTILE_SECRET_KEY: SECRET, FORMSUBMIT_TARGET: 'abc123alias' });
    assert.equal(calls[1].url, 'https://formsubmit.co/ajax/abc123alias');
  });

  it('pretends to succeed for the honeypot and sends nothing', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    const res = await run(post({ ...GOOD, website: 'https://seo.example' }));
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls.length, 0);
  });

  it('pretends to succeed for a form filled in under three seconds', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    const res = await run(post({ ...GOOD, _elapsed: '1200' }));
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls.length, 0);
  });

  it('refuses a missing or failed Turnstile token and does not send', async () => {
    mockFetch({ siteverify: () => ok({ success: false, 'error-codes': ['invalid-input-response'] }), formsubmit: passSend });
    let res = await run(post({ ...GOOD, 'cf-turnstile-response': '' }));
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { ok: false, error: 'verify' });
    assert.equal(calls.length, 0);

    res = await run(post(GOOD));
    assert.equal(res.status, 403);
    assert.equal(calls.filter((c) => c.host === 'formsubmit.co').length, 0);
  });

  it('rejects a token minted for another action or hostname', async () => {
    mockFetch({ siteverify: () => ok({ success: true, action: 'login' }), formsubmit: passSend });
    let res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: false, error: 'verify' });

    mockFetch({ siteverify: () => ok({ success: true, action: 'contact', hostname: 'evil.example' }), formsubmit: passSend });
    res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: false, error: 'verify' });
    assert.equal(calls.filter((c) => c.host === 'formsubmit.co').length, 0);
  });

  it('lets Cloudflare test secrets through the hostname check (they answer example.com)', async () => {
    mockFetch({ siteverify: () => ok({ success: true, action: 'contact', hostname: 'example.com' }), formsubmit: passSend });
    const res = await run(post(GOOD), { TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' });
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('says unavailable (not "you failed") when Turnstile cannot be reached', async () => {
    mockFetch({ siteverify: () => { throw new TypeError('network'); }, formsubmit: passSend });
    let res = await run(post(GOOD));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });

    mockFetch({ siteverify: () => ok({ success: false, 'error-codes': ['internal-error'] }), formsubmit: passSend });
    res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });
  });

  it('says unavailable when FormSubmit refuses or is down', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: () => ok({ success: 'false', message: 'This form needs Activation.' }) });
    let res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' });

    mockFetch({ siteverify: passVerify, formsubmit: () => new Response('<html>', { status: 500 }) });
    res = await run(post(GOOD));
    assert.equal(res.status, 503);
  });

  it('still delivers, without verification, before the secret is set', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    const res = await run(post({ ...GOOD, 'cf-turnstile-response': '' }), {});
    assert.deepEqual(await res.json(), { ok: true });
    assert.deepEqual(calls.map((c) => c.host), ['formsubmit.co']);
  });

  it('rejects bad fields before calling anyone', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    const res = await run(post({ ...GOOD, email: 'nope' }));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: 'invalid' });
    assert.equal(calls.length, 0);
  });

  it('rejects other origins and oversized bodies', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    let res = await run(post(GOOD, { headers: { Origin: 'https://evil.example' } }));
    assert.equal(res.status, 400);
    res = await run(post(GOOD, { headers: { 'Content-Length': '999999' } }));
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  });

  it('caps a streamed body with no Content-Length', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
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
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    const request = new Request('https://greendegree.org/api/contact', {
      method: 'POST',
      headers: { Origin: 'https://greendegree.org', Accept: 'application/json' },
      body: new URLSearchParams(GOOD),
    });
    assert.deepEqual(await (await run(request)).json(), { ok: true });
  });

  it('returns 429 after a burst from one address', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    for (let i = 0; i < 5; i++) await run(post(GOOD));
    const res = await run(post(GOOD));
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { ok: false, error: 'rate_limited' });
  });

  it('does not count junk posts toward the rate limit', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    for (let i = 0; i < 20; i++) await run(post({ ...GOOD, email: 'nope' }));
    for (let i = 0; i < 20; i++) await run(post({ ...GOOD, website: 'x' }));
    const res = await run(post(GOOD));
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('redirects plain form posts back to the page with the outcome', async () => {
    mockFetch({ siteverify: passVerify, formsubmit: passSend });
    let res = await run(post(GOOD, { json: false }));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('Location'), 'https://greendegree.org/contact?sent=1#ct-nojs-sent');

    res = await run(post({ ...GOOD, 'cf-turnstile-response': '' }, { json: false }));
    assert.equal(res.headers.get('Location'), 'https://greendegree.org/contact?error=verify#ct-nojs-error');
  });
});
