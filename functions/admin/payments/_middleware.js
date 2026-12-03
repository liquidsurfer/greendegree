import { ADMIN_HEADERS, adminAccess } from '../../../lib/payment-admin.js';

/**
 * Guards everything under /admin/payments. GET and HEAD, plus POST to
 * /admin/payments/recheck only (the "recheck with Yoco" button; recheck.js also
 * checks the request is same-origin). The writes behind it are the automatic
 * donor-details retention cleanup (lib/donor-retention.js) and the Yoco
 * recheck (lib/payment-recheck.js).
 * Fail closed: no valid Cloudflare Access JWT for an allowed email, no page.
 */
const POST_PATHS = new Set(['/admin/payments/recheck']);

function methodAllowed(request) {
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  if (request.method !== 'POST') return false;
  try {
    return POST_PATHS.has(new URL(request.url).pathname.replace(/\/+$/, ''));
  } catch {
    return false;
  }
}
export async function onRequest(context) {
  const { request, env } = context;

  let response;
  if (!methodAllowed(request)) {
    response = new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  } else {
    const access = await adminAccess(request, env);
    if (!access.ok) {
      console.warn('admin_access_denied', { reason: access.reason });
      response = new Response(request.method === 'HEAD' ? null : 'Forbidden', {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    } else {
      context.data.adminEmail = access.email;
      response = await context.next();
    }
  }

  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(ADMIN_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
