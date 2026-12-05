import { loadSummary, renderMessagePage, renderSummaryPage } from '../../../lib/payment-admin.js';
import { maybeEraseExpiredDonorDetails } from '../../../lib/donor-retention.js';
import { loadRecheckState, runRecheck } from '../../../lib/payment-recheck.js';
import { loadReferences } from '../../../lib/donation-reference.js';

const HTML = { 'Content-Type': 'text/html; charset=utf-8' };

/**
 * /admin/payments: totals, months and the latest attempts. Auth is in _middleware.js.
 * First erases donor details past retention (lib/donor-retention.js), so they are never shown.
 * Also starts the throttled automatic Yoco recheck (lib/payment-recheck.js) in the
 * background: the page never waits for Yoco, and its result shows on the next load.
 */
export async function onRequestGet(context) {
  const email = context.data?.adminEmail || '';
  if (context.request?.method !== 'HEAD') startAutoRecheck(context);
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
  const recheck = await loadRecheckState(context.env);
  // References are extra: if they can't be read, the page still shows the ledger.
  let references = null;
  try {
    references = await loadReferences(context.env);
  } catch (err) {
    console.error('payments_admin_references_failed', String(err?.message || 'read failed').slice(0, 200));
  }
  return new Response(renderSummaryPage({ summary, email, recheck, references }), { status: 200, headers: HTML });
}

/** Pages only routes HEAD to an onRequestHead export; same headers, no body. */
export async function onRequestHead(context) {
  const response = await onRequestGet(context);
  return new Response(null, { status: response.status, headers: response.headers });
}

function startAutoRecheck(context) {
  const run = runRecheck(context.env, { trigger: 'auto' }).catch((err) => {
    console.error('payments_recheck_failed', String(err?.message || 'failed').slice(0, 200));
  });
  if (typeof context.waitUntil === 'function') context.waitUntil(run);
}
