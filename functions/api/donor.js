import { json, requestOriginAllowed } from '../../lib/yoco.js';
import { saveDonorDetails } from '../../lib/donor-details.js';
import { linkAttemptToReference } from '../../lib/donation-reference.js';
import { maybeEraseExpiredDonorDetails } from '../../lib/donor-retention.js';

const MAX_BODY_BYTES = 4096;

/**
 * Optional donor name and contact for an attempt /api/charge just created,
 * and the donation reference (GD-7K4M) the donor was shown, if any
 * (lib/donation-reference.js). Separate from charge on purpose: nothing here
 * can block or change a payment. The answer never says whether the attempt exists.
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

  // The reference link is best effort and independent of the details: an
  // anonymous donor still has one, and a bad reference never blocks the details.
  if (body.reference !== undefined && body.reference !== null && body.reference !== '') {
    await linkAttemptToReference(context.env, { attemptId: body.attemptId, reference: body.reference, secret: body.referenceSecret });
  }

  const result = await saveDonorDetails(context.env, {
    attemptId: body.attemptId,
    name: body.name,
    contact: body.contact,
  });
  // Retention cleanup after the response is sent (at most once a day; see lib/donor-retention.js).
  if (result.saved) context.waitUntil?.(maybeEraseExpiredDonorDetails(context.env));
  if (result.ok) return json({ ok: true }, 200);
  if (result.reason === 'invalid_contact') return json({ error: 'Invalid contact' }, 400);
  if (result.reason === 'invalid_attempt') return json({ error: 'Invalid attempt' }, 400);
  return json({ error: 'Could not save details' }, 503);
}
