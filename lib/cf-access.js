/**
 * Cloudflare Access JWT check (Cf-Access-Jwt-Assertion), WebCrypto only.
 *
 * Access signs a JWT for every request it lets through. Verifying it here
 * means a request that skipped Access (e.g. a hostname Access does not
 * cover, with a hand-written email header) is refused.
 *
 * Checks: RS256 signature against the team's published keys, iss, aud, exp, nbf.
 * Keys come from https://<team>.cloudflareaccess.com/cdn-cgi/access/certs.
 */

export const ACCESS_JWT_HEADER = 'Cf-Access-Jwt-Assertion';

const CERTS_TTL_MS = 10 * 60 * 1000; // reuse keys for 10 minutes
const UNKNOWN_KID_REFETCH_MS = 60 * 1000; // an unknown kid refetches at most once a minute
const CLOCK_LEEWAY_S = 30;
const MAX_TOKEN_LENGTH = 8192;
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

// Per isolate: issuer -> { keys: Map<kid, CryptoKey>, fetchedAt }.
// CryptoKeys are safe to share across requests; in-flight promises are not, so none are cached.
const keyCache = new Map();

/** Test hook. */
export function resetAccessKeyCache() {
  keyCache.clear();
}

/** "greendegree", "greendegree.cloudflareaccess.com" or the https URL -> "https://greendegree.cloudflareaccess.com". */
export function teamIssuer(value) {
  if (typeof value !== 'string') return null;
  let host = value.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '');
  if (!host) return null;
  if (!host.includes('.')) host = `${host}.cloudflareaccess.com`;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(host)) return null;
  return `https://${host}`;
}

function base64UrlBytes(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('bad base64url');
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((segment.length + 3) % 4);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64UrlJson(segment) {
  const value = JSON.parse(new TextDecoder().decode(base64UrlBytes(segment)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('bad json');
  return value;
}

async function fetchKeys(issuer, now) {
  try {
    const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { headers: { Accept: 'application/json' } });
    if (!response.ok) {
      console.error('access_certs_fetch_failed', { httpStatus: response.status });
      return null;
    }
    const body = await response.json();
    const keys = new Map();
    for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
      if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue;
      if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue;
      if (jwk.use !== undefined && jwk.use !== 'sig') continue;
      try {
        const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, RSA, false, ['verify']);
        keys.set(jwk.kid, key);
      } catch {
        // Skip a key we can't import; others may still verify.
      }
    }
    if (!keys.size) return null;
    const entry = { keys, fetchedAt: now };
    keyCache.set(issuer, entry);
    return entry;
  } catch (err) {
    console.error('access_certs_fetch_failed', String(err?.message || 'network').slice(0, 200));
    return null;
  }
}

async function keyFor(issuer, kid, now) {
  const cached = keyCache.get(issuer);
  const age = cached ? now - cached.fetchedAt : Infinity;
  if (cached && age < CERTS_TTL_MS && cached.keys.has(kid)) return cached.keys.get(kid);
  // Expired cache, or a kid we haven't seen (key rotation). Rate-limit the
  // unknown-kid case so made-up kids can't make every request refetch.
  if (cached && age < CERTS_TTL_MS && age < UNKNOWN_KID_REFETCH_MS) return null;
  const fresh = await fetchKeys(issuer, now);
  return fresh?.keys.get(kid) || null;
}

/** Returns { ok: true, claims } or { ok: false, reason }. */
export async function verifyAccessJwt(token, { issuer, audience, now = Date.now() }) {
  if (!issuer || !audience) return { ok: false, reason: 'not_configured' };
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'no_token' };

  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };

  let header;
  let claims;
  let signature;
  try {
    header = base64UrlJson(parts[0]);
    claims = base64UrlJson(parts[1]);
    signature = base64UrlBytes(parts[2]);
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) return { ok: false, reason: 'alg' };

  const key = await keyFor(issuer, header.kid, now);
  if (!key) return { ok: false, reason: 'unknown_key' };

  let valid = false;
  try {
    valid = await crypto.subtle.verify(RSA, key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'signature' };

  if (claims.iss !== issuer) return { ok: false, reason: 'iss' };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) return { ok: false, reason: 'aud' };

  const nowS = Math.floor(now / 1000);
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || nowS >= claims.exp + CLOCK_LEEWAY_S) {
    return { ok: false, reason: 'expired' };
  }
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || nowS < claims.nbf - CLOCK_LEEWAY_S)) {
    return { ok: false, reason: 'nbf' };
  }

  return { ok: true, claims };
}
