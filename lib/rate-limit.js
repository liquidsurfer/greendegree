/**
 * D1 counters for admin login and shop checkout.
 * The subject is a hash, so the table does not store the raw IP address.
 */

const encoder = new TextEncoder();

export const LOGIN_LIMIT = 8;
export const CHECKOUT_LIMIT = 10;
export const RATE_WINDOW_MS = 15 * 60 * 1000;

export function clientAddress(request) {
  const header = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '';
  const ip = header.split(',')[0].trim();
  return ip || 'unknown';
}

export async function rateSubject(...parts) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(parts.join('\n')));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** True when this subject is already locked or has used its attempts. */
export function isRateLimited(row, now, { limit, windowMs }) {
  const lockedUntil = Date.parse(row?.locked_until || '');
  if (Number.isFinite(lockedUntil) && lockedUntil > now) return true;
  const start = Date.parse(row?.window_start || '');
  const inWindow = Number.isFinite(start) && now - start < windowMs;
  const count = inWindow ? Number(row?.count) || 0 : 0;
  return count >= limit;
}

/**
 * Record one more attempt. The attempt that crosses `limit` is limited
 * and locks the subject for one window.
 */
export function nextRateAttempt(row, now, { limit, windowMs }) {
  const lockedUntil = Date.parse(row?.locked_until || '');
  if (Number.isFinite(lockedUntil) && lockedUntil > now) {
    return {
      limited: true,
      count: Number(row.count) || limit,
      windowStart: row.window_start,
      lockedUntil: row.locked_until,
    };
  }
  const start = Date.parse(row?.window_start || '');
  const inWindow = Number.isFinite(start) && now - start < windowMs;
  const count = (inWindow ? Number(row?.count) || 0 : 0) + 1;
  const windowStart = inWindow ? row.window_start : new Date(now).toISOString();
  if (count > limit) {
    return {
      limited: true,
      count,
      windowStart,
      lockedUntil: new Date(now + windowMs).toISOString(),
    };
  }
  return { limited: false, count, windowStart, lockedUntil: null };
}

export async function readRate(db, tenantId, bucket, subject) {
  return db.prepare(
    `SELECT count, window_start, locked_until FROM rate_limits
     WHERE tenant_id = ? AND bucket = ? AND subject = ? LIMIT 1`,
  ).bind(tenantId, bucket, subject).first();
}

export async function writeRate(db, tenantId, bucket, subject, state) {
  await db.prepare(
    `INSERT INTO rate_limits (tenant_id, bucket, subject, count, window_start, locked_until)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, bucket, subject) DO UPDATE SET
       count = excluded.count,
       window_start = excluded.window_start,
       locked_until = excluded.locked_until`,
  ).bind(tenantId, bucket, subject, state.count, state.windowStart, state.lockedUntil).run();
}

export async function clearRate(db, tenantId, bucket, subject) {
  await db.prepare(
    `DELETE FROM rate_limits WHERE tenant_id = ? AND bucket = ? AND subject = ?`,
  ).bind(tenantId, bucket, subject).run();
}

export async function consumeRate(db, tenantId, bucket, subject, policy, now = Date.now()) {
  const row = await readRate(db, tenantId, bucket, subject);
  const next = nextRateAttempt(row, now, policy);
  await writeRate(db, tenantId, bucket, subject, next);
  return next;
}
