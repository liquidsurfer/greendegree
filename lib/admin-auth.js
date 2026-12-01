/**
 * Admin sessions.
 *
 * Day-to-day login is two Pages secrets:
 *   ADMIN_PASSWORD → owner
 *   MAKER_PASSWORD → maker
 * Named rows in admin_users are optional extra logins. Passwords there are
 * PBKDF2-SHA-256 hashes, never the raw password.
 *
 * The cookie is HMAC-signed with SESSION_SECRET. That secret is required.
 * SESSION_VERSION is part of the signature payload. Bump it to sign every
 * existing session out.
 */

import { can, ROLES } from './permissions.js';

export const COOKIE = 'gd_admin';
export const SESSION_MS = 12 * 60 * 60 * 1000;
export const PBKDF2_ITERS = 100_000;
export const MIN_SECRET_LENGTH = 16;

const encoder = new TextEncoder();

export function sessionSecret(env) {
  const secret = typeof env?.SESSION_SECRET === 'string' ? env.SESSION_SECRET.trim() : '';
  if (secret.length < MIN_SECRET_LENGTH) return '';
  return secret;
}

/** Bump SESSION_VERSION to revoke every admin cookie. */
export function sessionVersion(env) {
  const value = typeof env?.SESSION_VERSION === 'string' ? env.SESSION_VERSION.trim() : '';
  if (!value) return '1';
  if (!/^[\w.-]{1,32}$/.test(value)) return '1';
  return value;
}

export async function hashPassword(password, options = {}) {
  const iterations = options.iterations || PBKDF2_ITERS;
  const salt = options.salt || crypto.getRandomValues(new Uint8Array(16));
  const bits = await derive(password, salt, iterations);
  return {
    hash: bytesToB64(new Uint8Array(bits)),
    salt: bytesToB64(salt),
    iterations,
  };
}

export async function verifyPassword(password, stored) {
  if (!stored?.hash || !stored?.salt || !stored?.iterations) return false;
  let salt;
  let expected;
  try {
    salt = b64ToBytes(stored.salt);
    expected = b64ToBytes(stored.hash);
  } catch {
    return false;
  }
  const actual = new Uint8Array(await derive(String(password ?? ''), salt, stored.iterations));
  return timingSafeEqual(actual, expected);
}

export async function issueSession(env, session, now = Date.now()) {
  const secret = sessionSecret(env);
  if (!secret) return null;
  if (!ROLES.includes(session.role)) return null;
  const payload = {
    v: 1,
    sv: sessionVersion(env),
    role: session.role,
    name: String(session.name || 'Shop').slice(0, 40),
    uid: String(session.uid || '').slice(0, 80),
    exp: now + SESSION_MS,
  };
  const body = bytesToB64url(encoder.encode(JSON.stringify(payload)));
  const sig = await sign(secret, body);
  return `${body}.${sig}`;
}

export async function readSession(request, env, now = Date.now()) {
  const secret = sessionSecret(env);
  if (!secret) return null;
  const token = readCookie(request.headers.get('cookie') || '', COOKIE);
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await sign(secret, body);
  if (!timingSafeEqual(encoder.encode(sig), encoder.encode(expected))) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(body)));
  } catch {
    return null;
  }
  if (!payload || payload.v !== 1 || payload.sv !== sessionVersion(env) || !ROLES.includes(payload.role)) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= now) return null;
  return { role: payload.role, name: payload.name, uid: payload.uid, exp: payload.exp };
}

export function sessionCookie(token, request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_MS / 1000)}${secure}`;
}

export function clearCookie(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

/**
 * Password-only login against the two secrets. Both comparisons always run.
 * Identical owner and maker passwords are refused so a role cannot be ambiguous.
 */
export async function matchEnvPassword(env, password) {
  const ownerSet = typeof env?.ADMIN_PASSWORD === 'string' && env.ADMIN_PASSWORD.length >= MIN_SECRET_LENGTH;
  const makerSet = typeof env?.MAKER_PASSWORD === 'string' && env.MAKER_PASSWORD.length >= MIN_SECRET_LENGTH;
  const ownerMatch = ownerSet && await sameSecret(password, env.ADMIN_PASSWORD);
  const makerMatch = makerSet && await sameSecret(password, env.MAKER_PASSWORD);
  if (ownerMatch && makerMatch) return { ok: false, reason: 'ambiguous' };
  if (ownerMatch) return { ok: true, role: 'owner', name: env.ADMIN_NAME || 'Anne', uid: 'env:owner' };
  if (makerMatch) return { ok: true, role: 'maker', name: env.MAKER_NAME || 'Maker', uid: 'env:maker' };
  return { ok: false, reason: 'no' };
}

export function canAct(session, capability) {
  return Boolean(session && can(session.role, capability));
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
}

async function sign(secret, body) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  return bytesToB64url(new Uint8Array(sig));
}

async function sameSecret(a, b) {
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(a ?? ''))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(b ?? ''))),
  ]);
  return timingSafeEqual(new Uint8Array(left), new Uint8Array(right));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function readCookie(header, name) {
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) return trimmed.slice(name.length + 1);
  }
  return '';
}

function bytesToB64(bytes) {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToB64url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlToBytes(value) {
  const pad = value.length % 4 === 0 ? '' : '='.repeat(4 - (value.length % 4));
  return b64ToBytes(value.replace(/-/g, '+').replace(/_/g, '/') + pad);
}
