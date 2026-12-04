/**
 * Read-only admin summary of payment_attempts, served at /admin/payments.
 *
 * Access: Cloudflare Access sits in front of /admin/payments*. Every request
 * must carry a valid Access JWT (see cf-access.js) whose email is in the
 * allowed domain (ADMIN_EMAIL_DOMAIN, default greendegree.org). Missing
 * ACCESS_TEAM_DOMAIN or ACCESS_AUD refuses everyone (fail closed).
 *
 * Nothing here writes to D1. (The page and export handlers first run the
 * donor-details retention cleanup in donor-retention.js, and the page and its
 * "recheck with Yoco" button run payment-recheck.js.) donor_name / donor_contact (migration 0003) are
 * optional and donor-typed: always escaped on the page, formula-guarded in CSV.
 * Rows marked processing_mode = 'test' are left out of totals, months and health
 * (they still appear in the ledger, tagged "test").
 * Money totals are net of refunds (amount_cents - refunded_cents).
 * Dates are shown in South African time (UTC+2, no daylight saving).
 * Each ledger row has a "copy for Yoco" button (evidencePack): plain text for
 * Yoco support, without donor name or contact unless the admin ticks the box.
 * rechecked_at (migration 0004) and client_device / client_apple_pay (0005)
 * are read when present.
 */

import { paymentsConfig } from './payment-ledger.js';
import { CARD_STEP_STATUSES } from './payment-recheck.js';
import { ACCESS_JWT_HEADER, teamIssuer, verifyAccessJwt } from './cf-access.js';

export const DEFAULT_EMAIL_DOMAIN = 'greendegree.org';
export const RECENT_LIMIT = 200;
export const STATUS_ORDER = ['succeeded', 'created', 'failed', 'cancelled', 'abandoned'];

/**
 * What each of our statuses means (lib/payment-ledger.js), shown as the page legend.
 * Yoco checkout statuses are created | started | processing | completed | expired; only completed is paid.
 */
export const STATUS_LEGEND = [
  ['created', 'Checkout opened at Yoco. The donor has not paid yet, or closed the tab (Yoco sends nothing for that).'],
  ['succeeded', 'Paid. Yoco said completed, on the donor’s return or by webhook. Final: later signals and refunds never undo it.'],
  ['failed', 'No payment. We could not open a checkout (key, network or Yoco error), the donor came back from Yoco’s failure page, or Yoco reported the payment failed.'],
  ['cancelled', 'The donor came back through the cancel link without paying.'],
  ['abandoned', 'The checkout expired before payment (Yoco status expired).'],
];

/** Extra marks under a row's Yoco status. */
export const YOCO_LEGEND = [
  ['reached card entry', 'Yoco status started or processing: the donor got to the card step. Not paid until Yoco says completed.'],
];

/** last_source: the most recent way we heard about the attempt. */
export const SOURCE_LEGEND = [
  ['checkout', 'set when we opened the checkout, nothing heard since'],
  ['return', 'the donor came back to the site and we asked Yoco'],
  ['webhook', 'Yoco told us directly'],
];

/** The "for yoco" column. */
export const PACK_LEGEND = [
  ['copy', 'Copies this attempt’s ids, amount, statuses, times, errors and the donor’s device (e.g. “iPhone, iOS 18, Safari”) as plain text to paste to Yoco support. Name and contact are left out unless the box above the ledger is ticked.'],
];

/**
 * Donate-button health. Test-mode rows are ignored; only live (or unknown-mode) attempts count.
 * Rules run top to bottom; the first match wins.
 *
 *   verdict  | rule
 *   ---------+-------------------------------------------------------------------------
 *   check    | the last HEALTH_FAIL_STREAK (3) attempts all failed, however old
 *   working  | at least 1 attempt succeeded in the last HEALTH_WINDOW_HOURS (24h)
 *   check    | at least 1 attempt failed in the last 24h and none succeeded
 *   check    | at least HEALTH_CARD_STEP_MIN (2) attempts in the last 24h reached Yoco's card
 *            | step (provider_status started or processing) and none succeeded
 *   quiet    | anything else: no attempts in 24h, or only open / cancelled / abandoned ones
 *
 * Activity (attempts, succeeded, failed in the last 24h) is shown separately:
 * activity says how many people tried; health says whether it is working.
 */
export const HEALTH_WINDOW_HOURS = 24;
export const HEALTH_FAIL_STREAK = 3;
export const HEALTH_CARD_STEP_MIN = 2;
export const HEALTH_RULES = [
  ['check', `The last ${HEALTH_FAIL_STREAK} attempts all failed, however long ago.`],
  ['working', `At least 1 donation succeeded in the last ${HEALTH_WINDOW_HOURS} hours.`],
  ['check', `At least 1 attempt failed in the last ${HEALTH_WINDOW_HOURS} hours and none succeeded.`],
  ['check', `At least ${HEALTH_CARD_STEP_MIN} donors reached the card step in the last ${HEALTH_WINDOW_HOURS} hours (Yoco status started or processing) and none succeeded.`],
  ['quiet', 'Anything else: no attempts, or only open, cancelled or abandoned ones.'],
];

const SAST_OFFSET = '+2 hours';
const TIME_ZONE = 'Africa/Johannesburg';

/* ---------- Access ---------- */

/** ADMIN_EMAIL_DOMAIN, or greendegree.org when unset. A malformed value returns null (deny all). */
export function allowedEmailDomain(env) {
  const raw = env?.ADMIN_EMAIL_DOMAIN;
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return DEFAULT_EMAIL_DOMAIN;
  if (typeof raw !== 'string') return null;
  const domain = raw.trim().toLowerCase().replace(/^@/, '');
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain) ? domain : null;
}

/** Exact, case-insensitive match on everything after the last @. Subdomains and lookalikes fail. */
export function emailInDomain(email, domain) {
  if (typeof email !== 'string' || !domain) return false;
  const value = email.trim().toLowerCase();
  const at = value.lastIndexOf('@');
  if (at < 1 || /\s/.test(value)) return false;
  return value.slice(at + 1) === domain;
}

/** Returns { ok: true, email } or { ok: false, reason }. */
export async function adminAccess(request, env, now = Date.now()) {
  const issuer = teamIssuer(env?.ACCESS_TEAM_DOMAIN);
  const audience = typeof env?.ACCESS_AUD === 'string' ? env.ACCESS_AUD.trim() : '';
  const domain = allowedEmailDomain(env);
  if (!issuer || !audience || !domain) return { ok: false, reason: 'not_configured' };

  const token = (request?.headers?.get(ACCESS_JWT_HEADER) || '').trim();
  const verified = await verifyAccessJwt(token, { issuer, audience, now });
  if (!verified.ok) return verified;

  // Service tokens carry no email, so they are refused too.
  const email = typeof verified.claims.email === 'string' ? verified.claims.email.trim().toLowerCase() : '';
  if (!emailInDomain(email, domain)) return { ok: false, reason: 'domain' };
  return { ok: true, email };
}

/** Headers on every /admin/payments response, including refusals. */
export const ADMIN_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Cache-Control': 'private, no-store',
  // same-origin, not no-referrer: under no-referrer browsers send "Origin: null" on
  // the recheck form's POST, and the same-origin check would refuse it.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // script-src: only the "copy for Yoco" script (PACK_SCRIPT below), by hash.
  // form-action 'self': the recheck button POSTs to /admin/payments/recheck.
  'Content-Security-Policy': "default-src 'none'; script-src 'sha256-Ryyp4CaLfYwm7gzca8sqt8SK0EoWZzz4vZ0N3sr7TYY='; style-src 'unsafe-inline'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/**
 * CSRF guard for the admin POST (the recheck button). Browsers send Origin on
 * every POST; it must be exactly this site. Sec-Fetch-Site, when sent, must say
 * same-origin. A missing Origin is refused.
 */
export function sameOriginPost(request) {
  let origin;
  try {
    origin = new URL(request.url).origin;
  } catch {
    return { ok: false, reason: 'bad_url' };
  }
  const sent = request.headers.get('Origin');
  if (!sent) return { ok: false, reason: 'no_origin' };
  if (sent !== origin) return { ok: false, reason: 'origin' };
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin') return { ok: false, reason: 'fetch_site' };
  return { ok: true };
}

/* ---------- Data ---------- */

const NOT_TEST = "(processing_mode IS NULL OR processing_mode != 'test')";
const IS_TEST = "COALESCE(processing_mode = 'test', 0)";
const HOUR_MS = 60 * 60 * 1000;
/** Only the newest part of each row's history is read for the evidence pack. */
const HISTORY_TAIL_CHARS = 1500;

/** Ledger columns from later migrations (0004, 0005), and their stand-ins before those run. */
const OPTIONAL_COLUMNS = 'rechecked_at, client_device, client_apple_pay';
const OPTIONAL_NULLS = 'NULL AS rechecked_at, NULL AS client_device, NULL AS client_apple_pay';

/** Money figures are net of refunds: amount_cents - refunded_cents (migration 0002). */
export async function loadSummary(env, now = Date.now()) {
  const config = paymentsConfig(env);
  if (!config) return null;
  const { db, tenantId } = config;
  const windowStart = new Date(now - HEALTH_WINDOW_HOURS * HOUR_MS).toISOString();

  const statements = (withOptional) => [
    db.prepare(
      `SELECT status, COUNT(*) AS n,
              COALESCE(SUM(amount_cents - refunded_cents), 0) AS cents,
              COALESCE(SUM(refunded_cents), 0) AS refunded
         FROM payment_attempts
        WHERE tenant_id = ? AND ${NOT_TEST}
        GROUP BY status`,
    ).bind(tenantId),
    db.prepare(
      `SELECT strftime('%Y-%m', attempted_at, '${SAST_OFFSET}') AS month,
              COUNT(*) AS n, COALESCE(SUM(amount_cents - refunded_cents), 0) AS cents
         FROM payment_attempts
        WHERE tenant_id = ? AND status = 'succeeded' AND ${NOT_TEST}
        GROUP BY month
        ORDER BY month DESC`,
    ).bind(tenantId),
    db.prepare(
      `SELECT attempted_at, updated_at, amount_cents, currency, refunded_cents, status, provider_status, last_source,
              error_code, error_message, processing_mode, donor_name, donor_contact,
              attempt_id, checkout_id, payment_id, substr(history, -${HISTORY_TAIL_CHARS}) AS history,
              ${withOptional ? OPTIONAL_COLUMNS : OPTIONAL_NULLS}
         FROM payment_attempts
        WHERE tenant_id = ?
        ORDER BY attempted_at DESC
        LIMIT ${RECENT_LIMIT}`,
    ).bind(tenantId),
    db.prepare(
      `WITH scope AS (
         SELECT status, attempted_at, provider_status, ${IS_TEST} AS is_test FROM payment_attempts WHERE tenant_id = ?
       ), since AS (SELECT ? AS at)
       SELECT MAX(CASE WHEN NOT is_test AND status = 'succeeded' THEN attempted_at END) AS last_success,
              COALESCE(SUM(NOT is_test AND attempted_at >= since.at), 0) AS window_attempts,
              COALESCE(SUM(NOT is_test AND attempted_at >= since.at AND status = 'succeeded'), 0) AS window_succeeded,
              COALESCE(SUM(NOT is_test AND attempted_at >= since.at AND status = 'failed'), 0) AS window_failed,
              COALESCE(SUM(NOT is_test AND attempted_at >= since.at AND status != 'succeeded'
                           AND provider_status IN (${CARD_STEP_STATUSES.map((status) => `'${status}'`).join(', ')})), 0) AS window_card_step,
              COALESCE(SUM(is_test), 0) AS test_rows,
              COUNT(*) AS all_rows
         FROM scope, since`,
    ).bind(tenantId, windowStart),
    db.prepare(
      `SELECT status, attempted_at
         FROM payment_attempts
        WHERE tenant_id = ? AND ${NOT_TEST}
        ORDER BY attempted_at DESC
        LIMIT ${HEALTH_FAIL_STREAK}`,
    ).bind(tenantId),
  ];

  // rechecked_at (0004) and client_device (0005) are optional: until both are applied, read the rest without them.
  let results;
  try {
    results = await db.batch(statements(true));
  } catch (err) {
    if (!/no such column/i.test(String(err?.message || ''))) throw err;
    results = await db.batch(statements(false));
  }
  const [totals, months, recent, health, streak] = results;

  const byStatus = Object.fromEntries(STATUS_ORDER.map((status) => [status, { count: 0, cents: 0, refunded: 0 }]));
  for (const row of totals?.results || []) {
    if (byStatus[row.status]) {
      byStatus[row.status] = { count: Number(row.n) || 0, cents: Number(row.cents) || 0, refunded: Number(row.refunded) || 0 };
    }
  }

  const day = health?.results?.[0] || {};
  return {
    byStatus,
    months: (months?.results || [])
      .filter((row) => typeof row.month === 'string')
      .map((row) => ({ month: row.month, count: Number(row.n) || 0, cents: Number(row.cents) || 0 })),
    recent: recent?.results || [],
    allRows: Number(day.all_rows) || 0,
    testRows: Number(day.test_rows) || 0,
    health: {
      lastSuccess: typeof day.last_success === 'string' ? day.last_success : '',
      windowAttempts: Number(day.window_attempts) || 0,
      windowSucceeded: Number(day.window_succeeded) || 0,
      windowFailed: Number(day.window_failed) || 0,
      windowCardStep: Number(day.window_card_step) || 0,
      latest: (streak?.results || []).map((row) => ({ status: row.status, attemptedAt: row.attempted_at })),
    },
  };
}

/** started = every non-test attempt. */
export function headlineTotals(byStatus) {
  const started = STATUS_ORDER.reduce((sum, status) => sum + (byStatus[status]?.count || 0), 0);
  const succeeded = byStatus.succeeded || { count: 0, cents: 0, refunded: 0 };
  return {
    started,
    succeeded,
    failed: byStatus.failed?.count || 0,
    stopped: (byStatus.cancelled?.count || 0) + (byStatus.abandoned?.count || 0),
  };
}

/**
 * One plain answer to "is the donate button working?" tone: ok | warn | quiet.
 * Rules and parameters: see the table above HEALTH_WINDOW_HOURS. Input excludes test rows.
 */
export function buttonHealth(health) {
  const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
  const hours = `${HEALTH_WINDOW_HOURS} hours`;
  const latest = Array.isArray(health.latest) ? health.latest : [];
  if (latest.length >= HEALTH_FAIL_STREAK && latest.slice(0, HEALTH_FAIL_STREAK).every((row) => row.status === 'failed')) {
    const when = formatDateTime(latest[0].attemptedAt);
    return { tone: 'warn', word: 'check', line: `The last ${HEALTH_FAIL_STREAK} attempts all failed${when ? `, the newest at ${when} SAST` : ''}.` };
  }
  if (health.windowSucceeded > 0) {
    return { tone: 'ok', word: 'working', line: `${plural(health.windowSucceeded, 'donation')} succeeded in the last ${hours}.` };
  }
  if (health.windowFailed > 0) {
    return { tone: 'warn', word: 'check', line: `${plural(health.windowFailed, 'attempt')} failed in the last ${hours} and none succeeded.` };
  }
  if ((health.windowCardStep || 0) >= HEALTH_CARD_STEP_MIN) {
    return { tone: 'warn', word: 'check', line: `${plural(health.windowCardStep, 'donor')} reached the card step in the last ${hours} and none finished.` };
  }
  if (health.windowAttempts === 0) {
    return { tone: 'quiet', word: 'quiet', line: `No one has tried to donate in the last ${hours}.` };
  }
  return { tone: 'quiet', word: 'quiet', line: `${plural(health.windowAttempts, 'attempt')} in the last ${hours}, none paid or failed yet.` };
}

/**
 * CSV mirrors the ledger table: same columns in the same order, amount last.
 * Reference columns (ids, UTC times, errors) sit between "via" and the money so the CSV stays a full record.
 */
export const CSV_COLUMNS = [
  'date_sast',
  'donor_name',
  'donor_contact',
  'status',
  'yoco_status',
  'via',
  'mode',
  'error_code',
  'error_message',
  'attempt_id',
  'checkout_id',
  'payment_id',
  'attempted_at_utc',
  'updated_at_utc',
  'currency',
  'refunded_rand',
  'amount_rand',
];

export async function loadExportRows(env) {
  const config = paymentsConfig(env);
  if (!config) return null;
  const result = await config.db.prepare(
    `SELECT attempted_at, updated_at, amount_cents, currency, status, processing_mode,
            error_code, error_message, provider_status, last_source,
            attempt_id, checkout_id, payment_id, refunded_cents, donor_name, donor_contact
       FROM payment_attempts
      WHERE tenant_id = ?
      ORDER BY attempted_at DESC`,
  ).bind(config.tenantId).all();
  return result?.results || [];
}

/* ---------- Formatting ---------- */

/** 75000 -> "R750", 123450 -> "R1,234.50" */
export function formatRand(cents) {
  const value = Number(cents) || 0;
  const whole = value % 100 === 0;
  return `R${(value / 100).toLocaleString('en-US', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

/** ISO UTC -> "2026-12-02 14:05" in South African time. */
export function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** "2026-12" -> "Dec 2026" */
export function formatMonth(month) {
  const match = /^(\d{4})-(\d{2})$/.exec(month || '');
  if (!match) return '';
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${names[Number(match[2]) - 1] || ''} ${match[1]}`;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/* ---------- Evidence pack ("copy for Yoco") ---------- */

/** How many of the newest history lines go into the pack. */
export const PACK_TIMELINE_LINES = 8;
const PACK_LINE_MAX = 200;

/** One line of plain text: no control characters, single-spaced, capped. */
function packText(value, max = PACK_LINE_MAX) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('');
}

/** History lines look like "<ISO time> <source> <status> <detail>" (lib/payment-ledger.js mergeFields). */
function historyLines(history) {
  if (typeof history !== 'string' || !history) return [];
  const lines = history.split('\n').map((line) => packText(line)).filter(Boolean);
  // The tail read from D1 may start mid-line; drop a first line that isn't a timestamped entry.
  if (lines.length && !/^\d{4}-\d{2}-\d{2}T/.test(lines[0])) lines.shift();
  return lines;
}

/** Sources in the order we first heard from each: checkout, return, webhook, recheck. */
export function heardVia(row) {
  const seen = [];
  for (const line of historyLines(row.history)) {
    const source = line.split(' ')[1];
    if (/^[a-z]+$/.test(source || '') && !seen.includes(source)) seen.push(source);
  }
  return seen;
}

/** "iPhone, iOS 18, Safari; Apple Pay available", or '' when not recorded. */
export function deviceLine(row) {
  const device = packText(row.client_device, 80);
  if (!device) return '';
  const pay = row.client_apple_pay === 1 ? 'Apple Pay available'
    : row.client_apple_pay === 0 ? 'Apple Pay not available'
      : '';
  return pay ? `${device}; ${pay}` : device;
}

/**
 * Plain-text summary of one attempt to paste into a message to Yoco support.
 * Never includes the donor's name or contact; donorPackLines adds those only
 * when the admin ticks "include donor details".
 */
export function evidencePack(row) {
  const none = 'none';
  const cents = Number(row.amount_cents) || 0;
  const currency = packText(row.currency, 3) || 'ZAR';
  const refunded = Number(row.refunded_cents) || 0;
  const created = formatDateTime(row.attempted_at);
  const updated = formatDateTime(row.updated_at);
  const via = heardVia(row);
  const last = packText(row.last_source, 20);
  const errorCode = packText(row.error_code, 80);
  const errorMessage = packText(row.error_message);
  const timeline = historyLines(row.history).slice(-PACK_TIMELINE_LINES);

  const lines = [
    'Green Degree (greendegree.org): payment attempt details',
    `Our attempt id: ${packText(row.attempt_id, 64) || none}`,
    `Yoco checkout id: ${packText(row.checkout_id, 64) || none}`,
    `Yoco payment id: ${packText(row.payment_id, 64) || none}`,
    `Amount: ${formatRand(cents)} (${cents} cents ${currency})${refunded > 0 ? `, ${formatRand(refunded)} refunded` : ''}`,
    `Our status: ${packText(row.status, 20) || none}`,
    `Yoco status: ${packText(row.provider_status, 40) || 'not reported'}`,
    `Created: ${created ? `${created} SAST` : 'unknown'} (${packText(row.attempted_at, 40) || 'unknown'} UTC)`,
  ];
  if (row.updated_at && row.updated_at !== row.attempted_at) {
    lines.push(`Last updated: ${updated ? `${updated} SAST` : 'unknown'} (${packText(row.updated_at, 40)} UTC)`);
  }
  const rechecked = typeof row.rechecked_at === 'string' ? formatDateTime(row.rechecked_at) : '';
  if (rechecked) {
    lines.push(`Last rechecked with Yoco: ${rechecked} SAST (${packText(row.rechecked_at, 40)} UTC)`);
  }
  lines.push(
    `How we know: ${last ? `last heard by ${last}` : 'unknown'}${via.length ? `; heard via ${via.join(', ')}` : ''}`,
    `Error: ${errorCode || errorMessage ? [errorCode, errorMessage].filter(Boolean).join(': ') : none}`,
    `Processing mode: ${packText(row.processing_mode, 20) || 'unknown'}`,
    `Donor device: ${deviceLine(row) || 'not recorded'}`,
  );
  if (timeline.length) {
    lines.push('Timeline (UTC, newest last):', ...timeline.map((line) => `  ${line}`));
  }
  return lines.join('\n');
}

/** The donor lines, added to the pack only when "include donor details" is ticked. '' when there are none. */
export function donorPackLines(row) {
  const name = packText(row.donor_name, 80);
  const contact = packText(row.donor_contact, 254);
  if (!name && !contact) return '';
  return [`Donor name: ${name || 'not given'}`, `Donor contact: ${contact || 'not given'}`].join('\n');
}

/**
 * The page's only script: copies a row's pack (plus donor lines when ticked).
 * Allowed by its sha256 in ADMIN_HEADERS' script-src. Change one character
 * here and the browser blocks it until the hash is updated; the payment-admin
 * tests fail and print the new hash.
 */
export const PACK_SCRIPT = `(function () {
  var include = document.getElementById('ad-pack-donor');
  function fallback(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(area);
    return ok ? Promise.resolve() : Promise.reject();
  }
  function copy(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { return fallback(text); });
    }
    return fallback(text);
  }
  document.addEventListener('click', function (event) {
    var button = event.target.closest('.ad-copy');
    if (!button) return;
    var text = button.getAttribute('data-pack') || '';
    var donor = button.getAttribute('data-donor') || '';
    if (include && include.checked && donor) text += '\\n' + donor;
    copy(text).then(function () { flash(button, 'copied'); }, function () { flash(button, 'copy failed'); });
  });
  function flash(button, word) {
    clearTimeout(button._t);
    button.textContent = word;
    button._t = setTimeout(function () { button.textContent = 'copy'; }, 2000);
  }
})();`;

/* ---------- CSV ---------- */

/** RFC 4180 cell. Leading = + - @ tab or CR is prefixed with ' so spreadsheets don't run it. */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  const rand = (value) => {
    const cents = Number(value);
    return value !== null && value !== undefined && value !== '' && Number.isFinite(cents) ? (cents / 100).toFixed(2) : '';
  };
  for (const row of rows) {
    const record = {
      date_sast: formatDateTime(row.attempted_at),
      donor_name: row.donor_name,
      donor_contact: row.donor_contact,
      status: row.status,
      yoco_status: row.provider_status,
      via: row.last_source,
      mode: row.processing_mode,
      error_code: row.error_code,
      error_message: row.error_message,
      attempt_id: row.attempt_id,
      checkout_id: row.checkout_id,
      payment_id: row.payment_id,
      attempted_at_utc: row.attempted_at,
      updated_at_utc: row.updated_at,
      currency: row.currency,
      refunded_rand: rand(row.refunded_cents ?? 0),
      amount_rand: rand(row.amount_cents),
    };
    lines.push(CSV_COLUMNS.map((column) => csvCell(record[column])).join(','));
  }
  // BOM so Excel reads UTF-8; CRLF per RFC 4180.
  return `﻿${lines.join('\r\n')}\r\n`;
}

/* ---------- Page ---------- */

const PAGE_CSS = `
@font-face { font-family: 'Fraunces'; src: url('/fonts/Fraunces-Variable.woff2') format('woff2-variations'); font-weight: 100 900; font-style: normal; font-display: swap; }
@font-face { font-family: 'Inter'; src: url('/fonts/Inter-Variable.woff2') format('woff2-variations'); font-weight: 100 900; font-style: normal; font-display: swap; }
:root {
  --color-bg: #E8E1CB; --color-ink: #1a1a17; --color-ink-soft: #4a4a44; --color-ink-faint: #8a877e;
  --color-sage-deep: #5f6b4c; --color-denim: #3d4c66; --color-rule: #C2BA9F; --color-lime: #A5C961;
  --font-display: 'Fraunces', 'Times New Roman', Georgia, serif;
  --font-ui: 'Inter', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif;
  --page-pad: 32px; --page-pad-mobile: 20px; --content-max: 1076px;
  --optical-lsb-display: 0.034em; --optical-track-ui: 0.2em;
}
*, *::before, *::after { box-sizing: border-box; }
html, body { background: var(--color-bg); color: var(--color-ink); font-family: var(--font-ui); font-size: 17px; line-height: 1.6; -webkit-font-smoothing: antialiased; margin: 0; }
h1, h2 { font-family: var(--font-display); margin: 0; }
a { color: var(--color-denim); text-decoration: none; }
/* Same rail as the site: content edges on --page-pad (desktop) / --page-pad-mobile, column capped at --content-max. */
.ad-rail { padding-inline: max(var(--page-pad), calc((100% - var(--content-max)) / 2)); }
.gn-deg { color: var(--color-lime); }

.ad-head { padding-block: 40px 48px; display: flex; justify-content: space-between; align-items: baseline; gap: 24px; flex-wrap: wrap; }
.ad-brand { font-family: var(--font-display); font-weight: 300; font-size: 32px; line-height: 1; margin-left: calc(-1 * var(--optical-lsb-display)); }
.ad-meta, .ad-label, .ad-stamp { font-family: var(--font-ui); font-size: 11px; letter-spacing: var(--optical-track-ui); text-transform: uppercase; color: var(--color-ink-faint); margin: 0; }
.ad-meta { margin-right: calc(-1 * var(--optical-track-ui)); }

.ad-section { border-top: 1px solid var(--color-rule); padding-block: 48px; }
.ad-section__head { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px 24px; margin-bottom: 24px; }
.ad-section__head .ad-label { margin-right: calc(-1 * var(--optical-track-ui)); }
.ad-h { font-family: var(--font-ui); font-size: 12px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; color: var(--color-sage-deep); display: inline-flex; align-items: center; gap: 12px; }
.ad-h::after { content: ""; width: 32px; height: 1px; background: var(--color-sage-deep); }
.ad-link { font-size: 12px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; margin-right: -0.15em; }
.ad-link:hover { text-decoration: underline; text-underline-offset: 4px; }
.ad-actions { display: flex; align-items: baseline; gap: 24px; }
.ad-form { margin: 0; display: contents; }
.ad-button { font-family: inherit; line-height: inherit; color: var(--color-denim); background: none; border: 0; padding: 0; margin-right: 0; cursor: pointer; }
.ad-button:focus-visible, .ad-link:focus-visible { outline: 1px solid var(--color-denim); outline-offset: 4px; }
.ad-note.ad-recheck { margin: -8px 0 24px; max-width: 72ch; }

.ad-total { display: grid; gap: 16px; padding-bottom: 40px; }
.ad-total__num { font-family: var(--font-display); font-weight: 300; font-size: clamp(3.5rem, 11vw, 8rem); line-height: 0.9; letter-spacing: -0.05em; font-variant-numeric: tabular-nums; margin-left: calc(-1 * var(--optical-lsb-display)); overflow-wrap: anywhere; }
.ad-keep-case { text-transform: none; }
.ad-total__label { font-size: 14px; letter-spacing: 0.06em; text-transform: lowercase; color: var(--color-ink-soft); line-height: 1.4; margin: 0; }

.ad-counts { display: grid; grid-template-columns: repeat(4, 1fr); border-top: 1px solid var(--color-rule); border-bottom: 1px solid var(--color-rule); margin: 0; }
.ad-count { padding: 24px 24px; border-left: 1px solid var(--color-rule); display: grid; gap: 8px; }
.ad-count:first-child { border-left: 0; padding-left: 0; }
.ad-count dt { font-size: 14px; letter-spacing: 0.06em; text-transform: lowercase; color: var(--color-ink-soft); line-height: 1.4; }
.ad-count dd { margin: 0; margin-left: calc(-1 * var(--optical-lsb-display)); font-family: var(--font-display); font-weight: 300; font-size: 44px; line-height: 1; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }

.ad-health { display: grid; gap: 12px; padding-bottom: 40px; }
.ad-health__word { font-family: var(--font-display); font-weight: 300; font-size: 44px; line-height: 1; letter-spacing: -0.03em; margin: 0; display: flex; align-items: center; gap: 14px; }
.ad-health__line { font-size: 14px; letter-spacing: 0.06em; color: var(--color-ink-soft); line-height: 1.4; margin: 0; max-width: 52ch; }
.ad-dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; background: var(--color-rule); }
.ad-health--ok .ad-dot { background: var(--color-lime); box-shadow: 0 0 0 1px var(--color-sage-deep); }
.ad-health--warn .ad-dot { background: var(--color-ink); }
.ad-health--warn .ad-health__line { color: var(--color-ink); font-weight: 500; }
.ad-note { font-size: 13px; line-height: 1.5; color: var(--color-ink-faint); margin: 0; }
.ad-rules { margin-top: 4px; }
.ad-rules summary { display: inline-block; cursor: pointer; list-style: none; font-size: 12px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; color: var(--color-denim); }
.ad-rules summary::-webkit-details-marker { display: none; }
.ad-rules summary:hover { text-decoration: underline; text-underline-offset: 4px; }
.ad-rules[open] summary { margin-bottom: 12px; }
.ad-rules__lede { font-size: 13px; line-height: 1.5; color: var(--color-ink-soft); margin: 0 0 8px; }
.ad-count dd.ad-count__when { font-size: 24px; line-height: 1.2; letter-spacing: -0.01em; padding-top: 10px; }

.ad-table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
.ad-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 14px; line-height: 1.4; font-variant-numeric: tabular-nums; }
.ad-table th { text-align: left; font-size: 11px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; color: var(--color-ink-faint); padding: 0 16px 12px 0; border-bottom: 1px solid var(--color-rule); white-space: nowrap; }
.ad-table td { padding: 12px 16px 12px 0; border-bottom: 1px solid var(--color-rule); vertical-align: top; white-space: nowrap; }
.ad-table th:last-child, .ad-table td:last-child { padding-right: 0; }
.ad-table .ad-num { text-align: right; }
.ad-table .ad-soft { color: var(--color-ink-soft); }
.ad-table .ad-faint { color: var(--color-ink-faint); }
.ad-empty { font-size: 14px; color: var(--color-ink-soft); margin: 0; }
.ad-status--succeeded { color: var(--color-sage-deep); font-weight: 500; }
.ad-tag { font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--color-ink-faint); margin-left: 6px; }
.ad-sub { display: block; font-size: 12px; margin-top: 2px; }
.ad-copy { font-family: inherit; font-size: 11px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; line-height: inherit; color: var(--color-denim); background: none; border: 0; padding: 0; cursor: pointer; }
.ad-copy:hover { text-decoration: underline; text-underline-offset: 4px; }
.ad-copy:focus-visible, .ad-pack input:focus-visible { outline: 1px solid var(--color-denim); outline-offset: 4px; }
.ad-pack { display: flex; align-items: center; gap: 8px; width: fit-content; font-size: 13px; line-height: 1.5; color: var(--color-ink-soft); margin: 0 0 16px; cursor: pointer; }
.ad-pack input { margin: 0; accent-color: var(--color-denim); }

/* Ledger: amount is the last column and stays pinned while the rest scrolls sideways. */
.ad-table .ad-col-wrap { white-space: normal; min-width: 12ch; max-width: 28ch; overflow-wrap: anywhere; }
.ad-ledger .ad-col-amount { position: sticky; right: 0; background: var(--color-bg); padding-left: 16px; }
.ad-table .ad-row--test td, .ad-table .ad-row--test .ad-soft, .ad-table .ad-row--test .ad-status--succeeded { color: var(--color-ink-faint); font-weight: 400; }
.ad-ledger tfoot th, .ad-ledger tfoot td { padding-top: 16px; padding-bottom: 0; border-bottom: 0; vertical-align: top; }
.ad-ledger tfoot th { font-size: 14px; font-weight: 500; letter-spacing: 0.06em; text-transform: lowercase; color: var(--color-ink); }
.ad-ledger tfoot .ad-sub { font-weight: 400; letter-spacing: 0; text-transform: none; color: var(--color-ink-faint); }
.ad-ledger tfoot td { font-weight: 500; }
.ad-table-wrap + .ad-note { margin-top: 16px; }

.ad-key { margin-top: 40px; display: grid; gap: 12px; }
.ad-legend { display: grid; grid-template-columns: max-content 1fr; gap: 6px 24px; margin: 0; font-size: 13px; line-height: 1.5; }
.ad-legend dt { font-weight: 500; }
.ad-legend dd { margin: 0; color: var(--color-ink-soft); max-width: 72ch; }
.ad-legend + .ad-label { margin-top: 12px; }

.ad-foot { border-top: 1px solid var(--color-rule); padding-block: 24px 48px; }

@media (max-width: 1024px) {
  .ad-ledger .ad-col-amount { box-shadow: inset 1px 0 0 var(--color-rule); }
}
@media (max-width: 720px) {
  .ad-rail { padding-inline: var(--page-pad-mobile); }
  .ad-head { padding-block: 28px 32px; }
  .ad-brand { font-size: 28px; }
  .ad-section { padding-block: 40px; }
  .ad-counts { grid-template-columns: repeat(2, 1fr); }
  .ad-count { padding: 20px 0 20px 20px; }
  .ad-count:nth-child(odd) { border-left: 0; padding-left: 0; }
  .ad-count:nth-child(n + 3) { border-top: 1px solid var(--color-rule); }
  .ad-count dd { font-size: 36px; }
  .ad-count dd.ad-count__when { font-size: 20px; padding-top: 6px; }
  .ad-health__word { font-size: 36px; }
  /* Activity: last success full width, then three counts in a row. */
  .ad-counts--activity { grid-template-columns: repeat(3, 1fr); }
  .ad-counts--activity .ad-count:first-child { grid-column: 1 / -1; }
  .ad-counts--activity .ad-count:nth-child(n + 2) { border-top: 1px solid var(--color-rule); border-left: 1px solid var(--color-rule); padding-left: 16px; }
  .ad-counts--activity .ad-count:nth-child(2) { border-left: 0; padding-left: 0; }
  .ad-table { font-size: 13px; }
  .ad-table th, .ad-table td { padding-right: 12px; }
  .ad-ledger .ad-col-amount { padding-left: 12px; }
  .ad-legend { gap: 4px 16px; }
}
@media (max-width: 380px) {
  .ad-time { display: block; }
}
`;

function shell(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="same-origin">
<title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${PAGE_CSS}</style>
</head>
<body>
${body}
</body>
</html>`;
}

function header(email) {
  return `<header class="ad-rail ad-head">
  <div class="ad-brand">green<span class="gn-deg">°</span></div>
  ${email ? `<p class="ad-meta">${escapeHtml(email)}</p>` : ''}
</header>`;
}

function dateCell(iso) {
  const [day = '', time = ''] = formatDateTime(iso).split(' ');
  return `${escapeHtml(day)}<span class="ad-time"> ${escapeHtml(time)}</span>`;
}

function count(label, value, extraClass = '') {
  return `<div class="ad-count"><dt>${escapeHtml(label)}</dt><dd${extraClass ? ` class="${extraClass}"` : ''}>${escapeHtml(value)}</dd></div>`;
}

function textOr(value, fallback = '—') {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? escapeHtml(text) : `<span class="ad-faint">${fallback}</span>`;
}

function ledgerRow(row) {
  const isTest = row.processing_mode === 'test';
  const refunded = Number(row.refunded_cents) || 0;
  const status = typeof row.status === 'string' ? row.status : '';
  return `<tr${isTest ? ' class="ad-row--test"' : ''}>
    <td class="ad-soft">${dateCell(row.attempted_at)}</td>
    <td class="ad-col-wrap">${textOr(row.donor_name, 'anonymous')}</td>
    <td class="ad-col-wrap ad-soft">${textOr(row.donor_contact)}</td>
    <td><span class="ad-status--${escapeHtml(status)}">${escapeHtml(status)}</span>${isTest ? '<span class="ad-tag">test</span>' : ''}${row.error_code ? `<span class="ad-sub ad-faint">${escapeHtml(row.error_code)}</span>` : ''}</td>
    <td class="ad-soft">${textOr(row.provider_status)}${CARD_STEP_STATUSES.includes(row.provider_status) && status !== 'succeeded' ? '<span class="ad-sub ad-faint">reached card entry</span>' : ''}</td>
    <td class="ad-soft">${textOr(row.last_source)}</td>
    <td>${copyButton(row)}</td>
    <td class="ad-num">${refunded > 0 ? escapeHtml(formatRand(refunded)) : '<span class="ad-faint">—</span>'}</td>
    <td class="ad-num ad-col-amount">${escapeHtml(formatRand(row.amount_cents))}</td>
  </tr>`;
}

/** "copy for Yoco": the pack and the donor lines ride in attributes; PACK_SCRIPT copies them. */
function copyButton(row) {
  const donor = donorPackLines(row);
  return `<button type="button" class="ad-copy" data-pack="${escapeHtml(evidencePack(row))}"${donor ? ` data-donor="${escapeHtml(donor)}"` : ''} aria-label="copy this attempt’s details for Yoco support">copy</button>`;
}

function legendList(items, statusClass) {
  return items.map(([term, meaning]) => `<dt${statusClass ? ` class="ad-status--${escapeHtml(term)}"` : ''}>${escapeHtml(term)}</dt><dd>${escapeHtml(meaning)}</dd>`).join('');
}

/** One line under the ledger head: when we last asked Yoco, and what came of it. */
export function recheckNote(state) {
  if (!state?.ready) return 'Recheck with Yoco is off until database migration 0004 is applied.';
  const last = state.last;
  if (!last) return 'Not rechecked with Yoco yet.';
  const n = (value) => value.toLocaleString('en-US');
  const how = last.trigger === 'button' ? 'by hand' : 'automatically';
  const parts = [`${n(last.checked)} open ${last.checked === 1 ? 'checkout' : 'checkouts'} asked`, `${n(last.updated)} updated`];
  if (last.unanswered > 0) parts.push(`${n(last.unanswered)} got no answer`);
  return `Last rechecked with Yoco ${formatDateTime(last.finishedAt)} SAST, ${how}: ${parts.join(', ')}.`;
}

/**
 * Donation references (migration 0006), newest first. A reference is not a
 * payment: SnapScan and EFT money is matched by hand against the bank
 * statement, so the only status shown is a linked card attempt's.
 * references: rows from loadReferences, or null before the migration.
 */
export function referencesSection(references) {
  const head = `<div class="ad-section__head"><h2 class="ad-h">references</h2><p class="ad-label">match snapscan and bank transfers by hand</p></div>`;
  if (references === null || references === undefined) {
    return `${head}<p class="ad-empty">References appear once database migration 0006 is applied.</p>`;
  }
  if (!references.length) return `${head}<p class="ad-empty">No references yet.</p>`;
  const rows = references.map((row) => `<tr>
    <td class="ad-soft">${dateCell(row.created_at)}</td>
    <td><span class="ad-keep-case">${escapeHtml(row.reference)}</span></td>
    <td class="ad-col-wrap">${textOr(row.donor_name, 'anonymous')}</td>
    <td class="ad-col-wrap ad-soft">${textOr(row.donor_contact)}</td>
    <td class="ad-soft">${row.card_status ? `card: <span class="ad-status--${escapeHtml(row.card_status)}">${escapeHtml(row.card_status)}</span>` : '<span class="ad-faint">no card attempt</span>'}</td>
    <td class="ad-num">${escapeHtml(formatRand(row.amount_cents))}</td>
  </tr>`).join('');
  return `${head}
<p class="ad-note">Every donor who reaches the pay step gets one. No card attempt means they chose SnapScan or a bank transfer, or didn’t pay: check the statement. The amount is what they chose on screen, not what arrived.</p>
<div class="ad-table-wrap"><table class="ad-table">
  <thead><tr>
    <th scope="col">date <span class="ad-keep-case">SAST</span></th>
    <th scope="col">reference</th>
    <th scope="col">donor</th>
    <th scope="col">contact</th>
    <th scope="col">card</th>
    <th scope="col" class="ad-num">chose</th>
  </tr></thead>
  <tbody>${rows}</tbody>
</table></div>`;
}

export function renderSummaryPage({ summary, email, recheck = null, references, now = new Date() }) {
  const { byStatus, months, recent } = summary;
  const totals = headlineTotals(byStatus);
  const { succeeded } = totals;
  const health = summary.health || { lastSuccess: '', windowAttempts: 0, windowSucceeded: 0, windowFailed: 0, latest: [] };
  const testRows = Number(summary.testRows) || 0;
  const allRows = Math.max(Number(summary.allRows) || 0, recent.length);
  const verdict = buttonHealth(health);
  const n = (value) => value.toLocaleString('en-US');
  const plural = (value, word) => `${n(value)} ${word}${value === 1 ? '' : 's'}`;

  const activityCounts = [
    count('last successful donation', health.lastSuccess ? formatDateTime(health.lastSuccess) : 'none yet', 'ad-count__when'),
    count('attempts', n(health.windowAttempts)),
    count('succeeded', n(health.windowSucceeded)),
    count('failed', n(health.windowFailed)),
  ].join('');

  const totalCounts = [
    count('attempts started', n(totals.started)),
    count('failed', n(totals.failed)),
    count('cancelled or abandoned', n(totals.stopped)),
  ].join('');

  const refundedNote = succeeded.refunded > 0 ? ` · <span class="ad-keep-case">${escapeHtml(formatRand(succeeded.refunded))}</span> refunded` : '';
  const testNote = testRows > 0 ? `<p class="ad-note">${escapeHtml(plural(testRows, 'test payment'))} ignored.</p>` : '';

  const rules = `<details class="ad-rules">
        <summary>how this is decided</summary>
        <p class="ad-rules__lede">Checked top to bottom, first match wins. Test payments are left out.</p>
        <dl class="ad-legend">${legendList(HEALTH_RULES)}</dl>
      </details>`;

  const monthRows = months.length
    ? `<div class="ad-table-wrap"><table class="ad-table">
  <thead><tr><th scope="col">month</th><th scope="col" class="ad-num">payments</th><th scope="col" class="ad-num">amount</th></tr></thead>
  <tbody>${months.map((row) => `<tr><td>${escapeHtml(formatMonth(row.month))}</td><td class="ad-num">${n(row.count)}</td><td class="ad-num">${escapeHtml(formatRand(row.cents))}</td></tr>`).join('')}</tbody>
</table></div>`
    : '<p class="ad-empty">No succeeded payments yet.</p>';

  const tallyDetail = [
    plural(succeeded.count, 'payment'),
    succeeded.refunded > 0 ? `${formatRand(succeeded.refunded)} refunded` : '',
    testRows > 0 ? `${plural(testRows, 'test row')} excluded` : 'test rows excluded',
  ].filter(Boolean).join(' · ');
  const truncated = allRows > recent.length
    ? `<p class="ad-note">Showing the latest ${n(recent.length)} of ${n(allRows)} attempts. The CSV has every one.</p>`
    : '';

  const ledger = recent.length
    ? `<label class="ad-pack"><input type="checkbox" id="ad-pack-donor"> include donor name and contact when copying for Yoco</label>
<div class="ad-table-wrap"><table class="ad-table ad-ledger">
  <thead><tr>
    <th scope="col">date <span class="ad-keep-case">SAST</span></th>
    <th scope="col">donor</th>
    <th scope="col">contact</th>
    <th scope="col">status</th>
    <th scope="col">yoco status</th>
    <th scope="col">via</th>
    <th scope="col">for yoco</th>
    <th scope="col" class="ad-num">refunded</th>
    <th scope="col" class="ad-num ad-col-amount">amount</th>
  </tr></thead>
  <tbody>${recent.map(ledgerRow).join('')}</tbody>
  <tfoot><tr>
    <th scope="row" colspan="8">succeeded total, net of refunds<span class="ad-sub">${escapeHtml(tallyDetail)}</span></th>
    <td class="ad-num ad-col-amount">${escapeHtml(formatRand(succeeded.cents))}</td>
  </tr></tfoot>
</table></div>
      ${truncated}
<script>${PACK_SCRIPT}</script>`
    : '<p class="ad-empty">No attempts yet.</p>';

  const body = `${header(email)}
<main>
  <section class="ad-section">
    <div class="ad-rail">
      <div class="ad-section__head"><h1 class="ad-h">donate button</h1><p class="ad-label">health: is it working</p></div>
      <div class="ad-health ad-health--${verdict.tone}">
        <p class="ad-health__word"><span class="ad-dot" aria-hidden="true"></span>${escapeHtml(verdict.word)}</p>
        <p class="ad-health__line">${escapeHtml(verdict.line)}</p>
        ${testNote}
        ${rules}
      </div>
    </div>
  </section>
  <section class="ad-section">
    <div class="ad-rail">
      <div class="ad-section__head"><h2 class="ad-h">activity</h2><p class="ad-label">how many tried, last ${HEALTH_WINDOW_HOURS}h</p></div>
      <dl class="ad-counts ad-counts--activity">${activityCounts}</dl>
    </div>
  </section>
  <section class="ad-section">
    <div class="ad-rail">
      <div class="ad-section__head"><h2 class="ad-h">succeeded</h2></div>
      <div class="ad-total">
        <div class="ad-total__num">${escapeHtml(formatRand(succeeded.cents))}</div>
        <p class="ad-total__label">${n(succeeded.count)} ${succeeded.count === 1 ? 'payment' : 'payments'}, after refunds${refundedNote}</p>
      </div>
      <dl class="ad-counts">${totalCounts}</dl>
    </div>
  </section>
  <section class="ad-section">
    <div class="ad-rail">
      <div class="ad-section__head"><h2 class="ad-h">by month</h2></div>
      ${monthRows}
    </div>
  </section>
  <section class="ad-section">
    <div class="ad-rail">
      <div class="ad-section__head">
        <h2 class="ad-h">ledger</h2>
        <div class="ad-actions">
          <form class="ad-form" method="post" action="/admin/payments/recheck"><button class="ad-link ad-button" type="submit">recheck with yoco</button></form>
          <a class="ad-link" href="/admin/payments/export" download>export csv</a>
        </div>
      </div>
      <p class="ad-note ad-recheck">${escapeHtml(recheckNote(recheck))}</p>
      ${ledger}
      <div class="ad-key">
        <p class="ad-label">status</p>
        <dl class="ad-legend">${legendList(STATUS_LEGEND, true)}</dl>
        <p class="ad-label">yoco status</p>
        <dl class="ad-legend">${legendList(YOCO_LEGEND)}</dl>
        <p class="ad-label">via</p>
        <dl class="ad-legend">${legendList(SOURCE_LEGEND)}</dl>
        <p class="ad-label">for yoco</p>
        <dl class="ad-legend">${legendList(PACK_LEGEND)}</dl>
      </div>
    </div>
  </section>
  <section class="ad-section">
    <div class="ad-rail">
      ${referencesSection(references)}
    </div>
  </section>
</main>
<footer class="ad-foot">
  <div class="ad-rail"><p class="ad-stamp">updated ${escapeHtml(formatDateTime(now.toISOString()))} SAST · test payments excluded from totals</p></div>
</footer>`;

  return shell('Payments · green°', body);
}

export function renderMessagePage(message, email) {
  return shell('Payments · green°', `${header(email)}
<main class="ad-section"><div class="ad-rail"><p class="ad-empty">${escapeHtml(message)}</p></div></main>`);
}
