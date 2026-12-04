import { json, requestOriginAllowed } from '../../lib/yoco.js';
import { saveClientDevice } from '../../lib/client-device.js';

const MAX_BODY_BYTES = 1024;

/**
 * Coarse device note for an attempt /api/charge just created (lib/client-device.js).
 * Separate from charge on purpose: nothing here can block or change a payment.
 * The answer never says whether the attempt exists or whether anything was saved.
 */
export async function onRequestPost(context) {
  const originCheck = requestOriginAllowed(context.request);
  if (!originCheck.ok) {
    return json({ error: 'Forbidden' }, originCheck.reason === 'mismatch' ? 403 : 400);
  }

  let body;
  try {
    const raw = await context.request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: 'Invalid request body' }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: 'Invalid request body' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ error: 'Invalid request body' }, 400);
  }

  const result = await saveClientDevice(context.env, {
    attemptId: body.attemptId,
    userAgent: context.request.headers.get('User-Agent') || '',
    applePay: body.applePay,
    touch: body.touch,
  });
  if (result.ok) return json({ ok: true }, 200);
  if (result.reason === 'invalid_attempt') return json({ error: 'Invalid attempt' }, 400);
  return json({ error: 'Could not save' }, 503);
}
