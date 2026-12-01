import { isAttemptId, json, requestOriginAllowed } from '../../lib/yoco.js';
import { confirmAttempt } from '../../lib/payment-ledger.js';

const SIGNALS = new Set(['success', 'failure', 'cancel']);

/** Donor landed back on /donate. Verify with Yoco, then update the attempt row. */
export async function onRequestPost(context) {
  const originCheck = requestOriginAllowed(context.request);
  if (!originCheck.ok) {
    return json({ error: 'Forbidden' }, originCheck.reason === 'mismatch' ? 403 : 400);
  }

  let body;
  try {
    body = await context.request.json();
  } catch {
    return json({ error: 'Invalid request body' }, 400);
  }

  const attemptId = body?.attemptId;
  const signal = body?.signal;
  if (!isAttemptId(attemptId) || !SIGNALS.has(signal)) {
    return json({ error: 'Invalid attempt' }, 400);
  }

  const result = await confirmAttempt(context.env, { attemptId, signal });
  return json({ ok: true, status: result.status }, 200);
}
