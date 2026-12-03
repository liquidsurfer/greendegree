import { json, requestOriginAllowed } from '../../lib/yoco.js';
import {
  MAX_BODY_BYTES,
  deliverViaFormSubmit,
  looksAutomated,
  rateLimited,
  readTurnstileSecret,
  validateContact,
  verifyTurnstile,
} from '../../lib/contact.js';

/**
 * POST /api/contact
 *
 * The contact page posts here, by fetch when JS runs (Accept: application/json)
 * or as a plain form post otherwise. Order: origin, size, rate limit, bot
 * signals, fields, Turnstile, then delivery. Spam stops before it is sent on.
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

  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > MAX_BODY_BYTES) return reply('invalid');

  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (rateLimited(ip)) {
    console.warn('Contact: rate limited');
    return reply('rate_limited');
  }

  let fields;
  try {
    const form = await request.formData();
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

  const secret = readTurnstileSecret(env?.TURNSTILE_SECRET_KEY);
  if (secret) {
    const verdict = await verifyTurnstile({
      secret,
      token: fields['cf-turnstile-response'],
      ip,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!verdict.ok) {
      console.warn('Contact: Turnstile did not pass', { reason: verdict.reason, codes: verdict.codes });
      return reply(verdict.reason === 'unavailable' ? 'unavailable' : 'verify');
    }
  } else {
    console.error('Contact: TURNSTILE_SECRET_KEY is not set. Sending without bot verification.');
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

  return reply(null);
}

const STATUS = { invalid: 400, verify: 403, rate_limited: 429, unavailable: 503 };

function respond({ wantsJson, error, origin }) {
  if (wantsJson) {
    return error ? json({ ok: false, error }, STATUS[error] || 400) : json({ ok: true }, 200);
  }
  // No-JS form post: send the visitor back to the page with the outcome.
  const location = `${origin}/contact?${error ? `error=${error}` : 'sent=1'}`;
  return new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

function safeOrigin(request) {
  try {
    return new URL(request.url).origin;
  } catch {
    return '';
  }
}
