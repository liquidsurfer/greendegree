import { ADMIN_HEADERS, adminAccess } from '../../../lib/payment-admin.js';

/**
 * Guards everything under /admin/payments. GET and HEAD only. The only write
 * behind it is the automatic donor-details retention cleanup (lib/donor-retention.js).
 * Fail closed: no valid Cloudflare Access JWT for an allowed email, no page.
 */
export async function onRequest(context) {
  const { request, env } = context;

  let response;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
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
