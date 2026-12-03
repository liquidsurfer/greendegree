import { sameOriginPost } from '../../../lib/payment-admin.js';
import { runRecheck } from '../../../lib/payment-recheck.js';

/**
 * POST /admin/payments/recheck: the "recheck with Yoco" button. Auth is in _middleware.js.
 * Refuses anything not posted from this site (CSRF), runs one recheck
 * (lib/payment-recheck.js), then sends the browser back to the page, which shows the result.
 */
export async function onRequestPost(context) {
  const check = sameOriginPost(context.request);
  if (!check.ok) {
    console.warn('admin_recheck_refused', { reason: check.reason });
    return new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  await runRecheck(context.env, { trigger: 'button' });
  return new Response(null, { status: 303, headers: { Location: '/admin/payments' } });
}
