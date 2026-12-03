import { loadExportRows, toCsv } from '../../../lib/payment-admin.js';
import { maybeEraseExpiredDonorDetails } from '../../../lib/donor-retention.js';

const TEXT = { 'Content-Type': 'text/plain; charset=utf-8' };

/**
 * /admin/payments/export: every payment_attempts row for this tenant as CSV. Auth is in _middleware.js.
 * First erases donor details past retention (lib/donor-retention.js), so they are never exported.
 */
export async function onRequestGet(context) {
  await maybeEraseExpiredDonorDetails(context.env);
  let rows;
  try {
    rows = await loadExportRows(context.env);
  } catch (err) {
    console.error('payments_admin_export_failed', String(err?.message || 'read failed').slice(0, 200));
    return new Response('Could not read payments', { status: 500, headers: TEXT });
  }
  if (!rows) return new Response('Payments database is not connected', { status: 503, headers: TEXT });

  const date = new Date().toISOString().slice(0, 10);
  return new Response(toCsv(rows), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="greendegree-payments-${date}.csv"`,
    },
  });
}

/** Pages only routes HEAD to an onRequestHead export; same headers, no body. */
export async function onRequestHead(context) {
  const response = await onRequestGet(context);
  return new Response(null, { status: response.status, headers: response.headers });
}
