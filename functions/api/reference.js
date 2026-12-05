import { json, requestOriginAllowed } from '../../lib/yoco.js';
import { createReference, referenceRateLimited } from '../../lib/donation-reference.js';
import { maybeEraseExpiredDonorDetails } from '../../lib/donor-retention.js';

const MAX_BODY_BYTES = 4096;

/**
 * A short donation reference (GD-7K4M) for the donor who just reached the pay
 * step, with their optional name and contact (lib/donation-reference.js).
 * Made for every donor, card or not, so SnapScan and bank-transfer payments
 * can be matched by hand. Never creates a payment attempt and never says
 * anything was paid. Separate from charge on purpose: if this fails, /donate
 * still shows the pay step and card payments work as before.
 */
export async function onRequestPost(context) {
  const originCheck = requestOriginAllowed(context.request);
  if (!originCheck.ok) {
    return json({ error: 'Forbidden' }, originCheck.reason === 'mismatch' ? 403 : 400);
  }

  const ip = context.request.headers.get('CF-Connecting-IP') || '';
  if (referenceRateLimited(ip)) {
    console.warn('Reference: rate limited');
    return json({ error: 'Too many requests' }, 429);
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

  const result = await createReference(context.env, {
    amountInCents: body.amountInCents,
    name: body.name,
    contact: body.contact,
  });
  if (result.ok) {
    // Retention cleanup after the response is sent (at most once a day; see lib/donor-retention.js).
    context.waitUntil?.(maybeEraseExpiredDonorDetails(context.env));
    // The secret is for linking a card attempt later (/api/donor). Never shown to the donor.
    return json({ reference: result.reference, secret: result.secret }, 200);
  }
  if (result.reason === 'invalid_amount') return json({ error: 'Amount out of range' }, 400);
  if (result.reason === 'invalid_contact') return json({ error: 'Invalid contact' }, 400);
  return json({ error: 'Could not make a reference' }, 503);
}
