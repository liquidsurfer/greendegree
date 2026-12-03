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
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  const wantsJson = (request.headers.get('Accept') || '').includes('application/json');
  const reply = (error) => respond({ wantsJson, error, origin: safeOrigin(request) });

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
      console.warn('Contact: Turnstile did not pass', { reason: verdict.reason, codes: verdict.codes });
      return reply(verdict.reason === 'unavailable' ? 'unavailable' : 'verify');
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
    console.error('Contact: FormSubmit delivery failed', { detail: sent.detail });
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
