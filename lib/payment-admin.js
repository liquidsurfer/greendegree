/**
 * Read-only admin summary of payment_attempts, served at /admin/payments.
 *
 * Access: Cloudflare Access sits in front of /admin/payments*. Every request
 * must carry a valid Access JWT (see cf-access.js) whose email is in the
 * allowed domain (ADMIN_EMAIL_DOMAIN, default greendegree.org). Missing
 * ACCESS_TEAM_DOMAIN or ACCESS_AUD refuses everyone (fail closed).
 *
 * Nothing here writes to D1. (The page and export handlers first run the
 * donor-details retention cleanup in donor-retention.js.) donor_name / donor_contact (migration 0003) are
 * optional and donor-typed: always escaped on the page, formula-guarded in CSV.
 * Rows marked processing_mode = 'test' are left out of totals and months.
 * Money totals are net of refunds (amount_cents - refunded_cents).
 * Dates are shown in South African time (UTC+2, no daylight saving).
 */

import { paymentsConfig } from './payment-ledger.js';
import { ACCESS_JWT_HEADER, teamIssuer, verifyAccessJwt } from './cf-access.js';

export const DEFAULT_EMAIL_DOMAIN = 'greendegree.org';
export const RECENT_LIMIT = 50;
export const STATUS_ORDER = ['succeeded', 'created', 'failed', 'cancelled', 'abandoned'];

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
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/* ---------- Data ---------- */

const NOT_TEST = "(processing_mode IS NULL OR processing_mode != 'test')";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Money figures are net of refunds: amount_cents - refunded_cents (migration 0002). */
export async function loadSummary(env, now = Date.now()) {
  const config = paymentsConfig(env);
  if (!config) return null;
  const { db, tenantId } = config;
  const dayAgo = new Date(now - DAY_MS).toISOString();

  const [totals, months, recent, health] = await db.batch([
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
      `SELECT attempted_at, amount_cents, refunded_cents, status, error_code, processing_mode,
              donor_name, donor_contact
         FROM payment_attempts
        WHERE tenant_id = ?
        ORDER BY attempted_at DESC
        LIMIT ${RECENT_LIMIT}`,
    ).bind(tenantId),
    db.prepare(
      `WITH scope AS (
         SELECT status, attempted_at FROM payment_attempts WHERE tenant_id = ? AND ${NOT_TEST}
       ), since AS (SELECT ? AS at)
       SELECT MAX(CASE WHEN status = 'succeeded' THEN attempted_at END) AS last_success,
              COALESCE(SUM(attempted_at >= since.at), 0) AS day_attempts,
              COALESCE(SUM(attempted_at >= since.at AND status = 'succeeded'), 0) AS day_succeeded,
              COALESCE(SUM(attempted_at >= since.at AND status = 'failed'), 0) AS day_failed
         FROM scope, since`,
    ).bind(tenantId, dayAgo),
  ]);

  const byStatus = Object.fromEntries(STATUS_ORDER.map((status) => [status, { count: 0, cents: 0, refunded: 0 }]));
  for (const row of totals?.results || []) {
    if (byStatus[row.status]) {
      byStatus[row.status] = { count: Number(row.n) || 0, cents: Number(row.cents) || 0, refunded: Number(row.refunded) || 0 };
    }
  }

  const recentRows = recent?.results || [];
  const day = health?.results?.[0] || {};
  return {
    byStatus,
    months: (months?.results || [])
      .filter((row) => typeof row.month === 'string')
      .map((row) => ({ month: row.month, count: Number(row.n) || 0, cents: Number(row.cents) || 0 })),
    recent: recentRows,
    health: {
      lastSuccess: typeof day.last_success === 'string' ? day.last_success : '',
      dayAttempts: Number(day.day_attempts) || 0,
      daySucceeded: Number(day.day_succeeded) || 0,
      dayFailed: Number(day.day_failed) || 0,
      // Test rows are left out of every count, so say so if the newest attempt is one.
      latestIsTest: recentRows[0]?.processing_mode === 'test',
    },
  };
}

/** started = every non-test attempt; rate = succeeded / started, whole percent, '' when none. */
export function headlineTotals(byStatus) {
  const started = STATUS_ORDER.reduce((sum, status) => sum + (byStatus[status]?.count || 0), 0);
  const succeeded = byStatus.succeeded || { count: 0, cents: 0, refunded: 0 };
  return {
    started,
    succeeded,
    failed: byStatus.failed?.count || 0,
    stopped: (byStatus.cancelled?.count || 0) + (byStatus.abandoned?.count || 0),
    rate: started ? `${Math.round((succeeded.count / started) * 100)}%` : '',
  };
}

/** One plain answer to "is the donate button working?" tone: ok | warn | quiet. */
export function buttonHealth(health) {
  const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
  if (health.latestIsTest) {
    return { tone: 'warn', word: 'check', line: 'The latest attempt ran in Yoco test mode. Real cards fail until the live key is set.' };
  }
  if (health.dayFailed > 0 && health.daySucceeded === 0) {
    return { tone: 'warn', word: 'check', line: `${plural(health.dayFailed, 'attempt')} failed in the last 24 hours and none succeeded.` };
  }
  if (health.daySucceeded > 0) {
    return { tone: 'ok', word: 'working', line: `${plural(health.daySucceeded, 'donation')} succeeded in the last 24 hours.` };
  }
  if (health.dayAttempts === 0) {
    return { tone: 'quiet', word: 'quiet', line: 'No one has tried to donate in the last 24 hours.' };
  }
  return { tone: 'quiet', word: 'quiet', line: `${plural(health.dayAttempts, 'attempt')} in the last 24 hours, none finished yet.` };
}

export const CSV_COLUMNS = [
  'attempted_at',
  'updated_at',
  'amount_rand',
  'amount_cents',
  'currency',
  'status',
  'processing_mode',
  'error_code',
  'error_message',
  'provider_status',
  'last_source',
  'attempt_id',
  'checkout_id',
  'payment_id',
  'refunded_cents',
  'donor_name',
  'donor_contact',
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
  for (const row of rows) {
    const cents = Number(row.amount_cents);
    const record = {
      ...row,
      amount_rand: Number.isFinite(cents) ? (cents / 100).toFixed(2) : '',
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
.ad-section__head { display: flex; justify-content: space-between; align-items: baseline; gap: 24px; margin-bottom: 24px; }
.ad-h { font-family: var(--font-ui); font-size: 12px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; color: var(--color-sage-deep); display: inline-flex; align-items: center; gap: 12px; }
.ad-h::after { content: ""; width: 32px; height: 1px; background: var(--color-sage-deep); }
.ad-link { font-size: 12px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; margin-right: -0.15em; }
.ad-link:hover { text-decoration: underline; text-underline-offset: 4px; }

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
.ad-counts--3 { grid-template-columns: repeat(3, 1fr); }
.ad-count dd.ad-count__when { font-size: 24px; line-height: 1.2; letter-spacing: -0.01em; padding-top: 10px; }

.ad-table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
.ad-table { width: 100%; border-collapse: collapse; font-size: 14px; line-height: 1.4; font-variant-numeric: tabular-nums; }
.ad-table th { text-align: left; font-size: 11px; font-weight: 500; letter-spacing: 0.15em; text-transform: uppercase; color: var(--color-ink-faint); padding: 0 16px 12px 0; border-bottom: 1px solid var(--color-rule); white-space: nowrap; }
.ad-table td { padding: 12px 16px 12px 0; border-bottom: 1px solid var(--color-rule); vertical-align: top; white-space: nowrap; }
.ad-table th:last-child, .ad-table td:last-child { padding-right: 0; }
.ad-table .ad-num { text-align: right; }
.ad-table .ad-soft { color: var(--color-ink-soft); }
.ad-table .ad-faint { color: var(--color-ink-faint); }
.ad-empty { font-size: 14px; color: var(--color-ink-soft); margin: 0; }
.ad-status--succeeded { color: var(--color-sage-deep); font-weight: 500; }
.ad-err-inline { display: none; }
.ad-table .ad-col-donor { white-space: normal; min-width: 12ch; max-width: 28ch; overflow-wrap: anywhere; }
.ad-contact { display: block; font-size: 12px; margin-top: 2px; }
.ad-tag { font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--color-ink-faint); margin-left: 6px; }

.ad-foot { border-top: 1px solid var(--color-rule); padding-block: 24px 48px; }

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
  .ad-counts--3 .ad-count:first-child { grid-column: 1 / -1; }
  .ad-counts--3 .ad-count:nth-child(2) { border-left: 0; padding-left: 0; border-top: 1px solid var(--color-rule); }
  .ad-counts--3 .ad-count:nth-child(3) { border-left: 1px solid var(--color-rule); padding-left: 20px; }
  .ad-table { font-size: 13px; }
  .ad-table th, .ad-table td { padding-right: 12px; }
  .ad-table .ad-col-err { display: none; }
  .ad-table .ad-col-status { white-space: normal; }
  .ad-err-inline { display: block; font-size: 12px; margin-top: 2px; }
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
<meta name="referrer" content="no-referrer">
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

function donorCell(row) {
  const name = typeof row.donor_name === 'string' ? row.donor_name : '';
  const contact = typeof row.donor_contact === 'string' ? row.donor_contact : '';
  return `${name ? escapeHtml(name) : '<span class="ad-faint">anonymous</span>'}${contact ? `<span class="ad-contact ad-faint">${escapeHtml(contact)}</span>` : ''}`;
}

export function renderSummaryPage({ summary, email, now = new Date() }) {
  const { byStatus, months, recent } = summary;
  const totals = headlineTotals(byStatus);
  const { succeeded } = totals;
  const health = summary.health || { lastSuccess: '', dayAttempts: 0, daySucceeded: 0, dayFailed: 0, latestIsTest: false };
  const verdict = buttonHealth(health);
  const n = (value) => value.toLocaleString('en-US');

  const healthCounts = [
    count('last successful donation', health.lastSuccess ? formatDateTime(health.lastSuccess) : 'none yet', 'ad-count__when'),
    count('attempts, last 24h', n(health.dayAttempts)),
    count('failed, last 24h', n(health.dayFailed)),
  ].join('');

  const totalCounts = [
    count('attempts started', n(totals.started)),
    count('success rate', totals.rate || '–'),
    count('failed', n(totals.failed)),
    count('cancelled or abandoned', n(totals.stopped)),
  ].join('');

  const refundedNote = succeeded.refunded > 0 ? ` · <span class="ad-keep-case">${escapeHtml(formatRand(succeeded.refunded))}</span> refunded` : '';

  const monthRows = months.length
    ? `<div class="ad-table-wrap"><table class="ad-table">
  <thead><tr><th scope="col">month</th><th scope="col" class="ad-num">payments</th><th scope="col" class="ad-num">amount</th></tr></thead>
  <tbody>${months.map((row) => `<tr><td>${escapeHtml(formatMonth(row.month))}</td><td class="ad-num">${n(row.count)}</td><td class="ad-num">${escapeHtml(formatRand(row.cents))}</td></tr>`).join('')}</tbody>
</table></div>`
    : '<p class="ad-empty">No succeeded payments yet.</p>';

  const recentRows = recent.length
    ? `<div class="ad-table-wrap"><table class="ad-table">
  <thead><tr><th scope="col">date</th><th scope="col" class="ad-num">amount</th><th scope="col">donor</th><th scope="col">status</th><th scope="col" class="ad-col-err">error</th></tr></thead>
  <tbody>${recent.map((row) => `<tr>
    <td class="ad-soft">${dateCell(row.attempted_at)}</td>
    <td class="ad-num">${escapeHtml(formatRand(row.amount_cents))}</td>
    <td class="ad-col-donor">${donorCell(row)}</td>
    <td class="ad-col-status"><span class="ad-status--${escapeHtml(row.status)}">${escapeHtml(row.status)}</span>${row.processing_mode === 'test' ? '<span class="ad-tag">test</span>' : ''}${Number(row.refunded_cents) > 0 ? `<span class="ad-tag">${escapeHtml(formatRand(row.refunded_cents))} refunded</span>` : ''}${row.error_code ? `<span class="ad-err-inline ad-faint">${escapeHtml(row.error_code)}</span>` : ''}</td>
    <td class="ad-faint ad-col-err">${escapeHtml(row.error_code || '')}</td>
  </tr>`).join('')}</tbody>
</table></div>`
    : '<p class="ad-empty">No attempts yet.</p>';

  const body = `${header(email)}
<main>
  <section class="ad-section">
    <div class="ad-rail">
      <div class="ad-section__head"><h1 class="ad-h">donate button</h1></div>
      <div class="ad-health ad-health--${verdict.tone}">
        <p class="ad-health__word"><span class="ad-dot" aria-hidden="true"></span>${escapeHtml(verdict.word)}</p>
        <p class="ad-health__line">${escapeHtml(verdict.line)}</p>
      </div>
      <dl class="ad-counts ad-counts--3">${healthCounts}</dl>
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
        <h2 class="ad-h">recent</h2>
        <a class="ad-link" href="/admin/payments/export" download>export csv</a>
      </div>
      ${recentRows}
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
