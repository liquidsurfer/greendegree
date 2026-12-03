import { loadSummary, renderMessagePage, renderSummaryPage } from '../../../lib/payment-admin.js';
import { maybeEraseExpiredDonorDetails } from '../../../lib/donor-retention.js';

const HTML = { 'Content-Type': 'text/html; charset=utf-8' };

/**
 * /admin/payments: totals, months and the latest attempts. Auth is in _middleware.js.
 * First erases donor details past retention (lib/donor-retention.js), so they are never shown.
 */
export async function onRequestGet(context) {
  const email = context.data?.adminEmail || '';
  await maybeEraseExpiredDonorDetails(context.env);
  let summary;
  try {
    summary = await loadSummary(context.env);
  } catch (err) {
    console.error('payments_admin_read_failed', String(err?.message || 'read failed').slice(0, 200));
    return new Response(renderMessagePage('Could not read payments. Try again shortly.', email), { status: 500, headers: HTML });
  }
  if (!summary) {
    return new Response(renderMessagePage('Payments database is not connected.', email), { status: 503, headers: HTML });
  }
  return new Response(renderSummaryPage({ summary, email }), { status: 200, headers: HTML });
}

/** Pages only routes HEAD to an onRequestHead export; same headers, no body. */
export async function onRequestHead(context) {
  const response = await onRequestGet(context);
  return new Response(null, { status: response.status, headers: response.headers });
}
