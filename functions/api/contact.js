import { json, requestOriginAllowed } from '../../lib/yoco.js';
import {
  MAX_BODY_BYTES,
  deliverViaFormSubmit,
  looksAutomated,
  rateLimited,
  readBodyCapped,
  readTurnstileSecret,
  validateContact,
  verifyTurnstile,
} from '../../lib/contact.js';

/**
 * POST /api/contact
 *
 * The contact page posts here, by fetch when JS runs (Accept: application/json)
 * or as a plain form post otherwise. Order: origin, size, bot signals, fields,
 * rate limit, Turnstile, then delivery. Spam stops before it is sent on.
 *
 * Error codes the page knows: invalid, verify, unavailable, rate_limited.
 *
 * Every 'unavailable' reply logs one line, `Contact: unavailable`, with a
 * `cause` naming which step failed (see logUnavailable below), so the
 * Pages real-time logs say why without exposing secrets or the message.
 */
export async function onRequestPost(context) {
  const { request } = context;
  const wantsJson = (request.headers.get('Accept') || '').includes('application/json');
  const reply = (error) => respond({ wantsJson, error, origin: safeOrigin(request) });
  try {
    return await handle(context, reply);
  } catch (err) {
    // A bug or runtime fault. Answer in the page's terms rather than with a
    // bare 500 page, which the page script can only read as 'unavailable'.
    logUnavailable('exception', { error: `${err?.name || 'Error'}: ${String(err?.message || '').slice(0, 200)}` });
    return reply('unavailable');
  }
}

/**
 * Log why a visitor saw "something went wrong on our side". cause is one of:
 *   turnstile_network, turnstile_timeout   siteverify could not be reached
 *   turnstile_http_<status>                siteverify answered with an HTTP error
 *   turnstile_bad_json                     siteverify answered with something unreadable
 *   turnstile_invalid-input-secret         TURNSTILE_SECRET_KEY is wrong (another widget's, or the site key)
 *   turnstile_missing-input-secret         the secret reached Cloudflare empty
 *   turnstile_internal-error               Cloudflare fault on their side
 *   formsubmit_not_activated               hello@ has not clicked FormSubmit's "Activate Form" email
 *   formsubmit_refused                     FormSubmit said no for another reason (see detail)
 *   formsubmit_non_json                    FormSubmit answered with an HTML page (see detail for status)
 *   formsubmit_network, formsubmit_timeout FormSubmit could not be reached
 *   exception                              an unexpected error in this function
 */
function logUnavailable(cause, extra = {}) {
  console.error('Contact: unavailable', { cause, ...extra });
}

async function handle(context, reply) {
  const { request, env } = context;

  const originCheck = requestOriginAllowed(request);
  if (!originCheck.ok) return reply('invalid');
  const { origin } = originCheck;

  // Cheap early refusal when the client admits a big body; the streamed read
  // below enforces the cap either way.
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return reply('invalid');

  let fields;
  try {
    const bytes = await readBodyCapped(request, MAX_BODY_BYTES);
    if (!bytes) return reply('invalid');
    const contentType = request.headers.get('Content-Type') || '';
    const form = await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData();
    fields = Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === 'string'));
  } catch {
    return reply('invalid');
  }

  const bot = looksAutomated(fields);
  if (bot) {
    console.log('Contact: dropped automated submission', { signal: bot });
    return reply(null);
  }

  const checked = validateContact(fields);
  if (!checked.ok) {
    console.log('Contact: rejected fields', { reason: checked.reason });
    return reply('invalid');
  }

  // Counted only for well-formed messages, so junk posts cannot lock out a
  // real person sharing the same address.
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (rateLimited(ip)) {
    console.warn('Contact: rate limited');
    return reply('rate_limited');
  }

  const secret = readTurnstileSecret(env?.TURNSTILE_SECRET_KEY);
  if (secret) {
    const verdict = await verifyTurnstile({
      secret,
      token: fields['cf-turnstile-response'],
      ip,
      hostname: new URL(origin).hostname,
    });
    if (!verdict.ok) {
      if (verdict.reason === 'unavailable') {
        logUnavailable(`turnstile_${verdict.codes.join('+') || 'unknown'}`, { codes: verdict.codes });
        return reply('unavailable');
      }
      console.warn('Contact: Turnstile did not pass', { reason: verdict.reason, codes: verdict.codes });
      return reply('verify');
    }
  } else {
    console.error('Contact: TURNSTILE_SECRET_KEY is not set. Bot verification is off.');
  }

  const sent = await deliverViaFormSubmit({
    target: env?.FORMSUBMIT_TARGET,
    origin,
    message: checked.value,
  });
  if (!sent.ok) {
    logUnavailable(sent.cause, { detail: sent.detail });
    return reply('unavailable');
  }

  if (!secret) console.warn('Contact: message sent WITHOUT Turnstile verification (secret not set)');
  return reply(null);
}

const STATUS = { invalid: 400, verify: 403, rate_limited: 429, unavailable: 503 };

function respond({ wantsJson, error, origin }) {
  if (wantsJson) {
    return error ? json({ ok: false, error }, STATUS[error] || 400) : json({ ok: true }, 200);
  }
  // No-JS form post: back to the page. The fragment lets CSS show the
  // outcome without scripts (see the <noscript> block in contact.astro);
  // the query lets the page script show the specific message.
  const location = error
    ? `${origin}/contact?error=${error}#ct-nojs-error`
    : `${origin}/contact?sent=1#ct-nojs-sent`;
  return new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

function safeOrigin(request) {
  try {
    return new URL(request.url).origin;
  } catch {
    return '';
  }
}
