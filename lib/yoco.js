/** Server-side Yoco Checkout helpers. No secrets are logged or returned. */

export const CHECKOUT_URL = 'https://payments.yoco.com/api/checkouts';
export const MAX_WEBHOOK_BYTES = 1_000_000;

const REDIRECT_HOSTS = new Set(['c.yoco.com', 'pay.yoco.com']);
const WEBHOOK_TOLERANCE_MS = 180_000;
const SECRET_RE = /(?:sk|pk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9+/=_-]+|sb_(?:secret|publishable)_[A-Za-z0-9_-]+|Bearer\s+\S+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gi;
const ATTEMPT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECKOUT_ID_RE = /^ch_[A-Za-z0-9]+$/;

export function redact(value) {
  return String(value ?? '').replace(SECRET_RE, '[redacted]');
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function isAttemptId(value) {
  return typeof value === 'string' && ATTEMPT_RE.test(value);
}

export function isCheckoutId(value) {
  return typeof value === 'string' && CHECKOUT_ID_RE.test(value);
}

export function isPaymentId(value) {
  return typeof value === 'string' && /^p_[A-Za-z0-9]+$/.test(value);
}

/** Trim a dashboard paste. Reject blanks, internal spaces, and public keys. */
export function readSecret(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'missing' };
  const key = value.trim();
  if (!key) return { ok: false, reason: 'missing' };
  if (/\s/.test(key)) return { ok: false, reason: 'whitespace' };
  if (key.startsWith('pk_')) return { ok: false, reason: 'public_key' };
  let mode = 'unknown';
  if (key.startsWith('sk_test_')) mode = 'test';
  else if (key.startsWith('sk_live_')) mode = 'live';
  return { ok: true, key, mode };
}

export function readWebhookSecret(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'missing' };
  const secret = value.trim();
  if (!secret.startsWith('whsec_') || /\s/.test(secret)) return { ok: false, reason: 'missing' };
  try {
    const bytes = base64ToBytes(secret.slice('whsec_'.length));
    if (!bytes.byteLength) return { ok: false, reason: 'missing' };
    return { ok: true, bytes };
  } catch {
    return { ok: false, reason: 'missing' };
  }
}

export function requestOriginAllowed(request) {
  let origin;
  try {
    origin = new URL(request.url).origin;
  } catch {
    return { ok: false, reason: 'bad_url' };
  }
  const requestOrigin = request.headers.get('Origin');
  if (requestOrigin && requestOrigin !== origin) {
    return { ok: false, reason: 'mismatch', origin, requestOrigin };
  }
  return { ok: true, origin };
}

export function yocoRedirectUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    if (!REDIRECT_HOSTS.has(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export async function readResponseJson(response) {
  const text = await response.text();
  if (!text) return { data: {}, raw: '' };
  try {
    return { data: JSON.parse(text), raw: text };
  } catch {
    return { data: null, raw: text };
  }
}

export function yocoErrorFields(data, httpStatus) {
  const source = data && typeof data === 'object' ? data : {};
  const parts = ['message', 'description', 'reason', 'detail', 'title']
    .map((key) => (typeof source[key] === 'string' ? redact(source[key]).trim() : ''))
    .filter(Boolean);
  const codeSource = [source.errorCode, source.code, source.type].find((value) => typeof value === 'string' && value.trim());
  return {
    errorCode: codeSource ? redact(codeSource).trim().slice(0, 80) : `http_${httpStatus}`,
    errorMessage: (parts.join(' — ') || `Yoco returned HTTP ${httpStatus}`).slice(0, 500),
    yocoStatus: `http_${httpStatus}`,
  };
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

async function hmacSha256Base64(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToBase64(new Uint8Array(signature));
}

function timingSafeEqual(a, b) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/** Standard Webhooks signature used by the Yoco Checkout API. */
export async function verifyYocoWebhook(rawBody, headers, secretBytes, nowMs) {
  if (typeof rawBody !== 'string' || rawBody.length === 0 || rawBody.length > MAX_WEBHOOK_BYTES) {
    return { ok: false, reason: 'body' };
  }
  const id = headers.get('webhook-id');
  const timestamp = headers.get('webhook-timestamp');
  const signature = headers.get('webhook-signature');
  if (!id || !timestamp || !signature) return { ok: false, reason: 'headers' };
  if (!/^\d{1,13}$/.test(timestamp)) return { ok: false, reason: 'timestamp' };

  const stampMs = timestamp.length <= 10 ? Number(timestamp) * 1000 : Number(timestamp);
  if (!Number.isFinite(stampMs) || Math.abs(nowMs - stampMs) > WEBHOOK_TOLERANCE_MS) {
    return { ok: false, reason: 'stale' };
  }

  const expected = await hmacSha256Base64(secretBytes, `${id}.${timestamp}.${rawBody}`);
  const candidates = signature.split(' ')
    .map((part) => {
      const comma = part.indexOf(',');
      if (comma === -1) return '';
      return part.slice(0, comma) === 'v1' ? part.slice(comma + 1) : '';
    })
    .filter(Boolean);

  if (!candidates.some((value) => timingSafeEqual(value, expected))) {
    return { ok: false, reason: 'signature' };
  }
  return { ok: true };
}
