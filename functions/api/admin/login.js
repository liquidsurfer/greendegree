import { json } from '../../../lib/yoco.js';
import {
  MIN_SECRET_LENGTH,
  clearCookie,
  hashPassword,
  issueSession,
  matchEnvPassword,
  sessionCookie,
  sessionSecret,
  verifyPassword,
} from '../../../lib/admin-auth.js';
import { paymentsConfig } from '../../../lib/payment-ledger.js';
import { originOrResponse, readJsonBody } from '../../../lib/admin-gate.js';
import { findAdminUser } from '../../../lib/shop-store.js';
import { ROLES } from '../../../lib/permissions.js';
import {
  LOGIN_LIMIT,
  RATE_WINDOW_MS,
  clearRate,
  clientAddress,
  consumeRate,
  isRateLimited,
  rateSubject,
  readRate,
} from '../../../lib/rate-limit.js';

let dummyHash;

const LOGIN_POLICY = { limit: LOGIN_LIMIT, windowMs: RATE_WINDOW_MS };

export async function onRequestPost(context) {
  const origin = originOrResponse(context.request);
  if (!origin.ok) return origin.response;
  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);
  if (!sessionSecret(context.env)) return json({ error: 'Shop admin is not configured' }, 503);

  const password = typeof body.data.password === 'string' ? body.data.password : '';
  const name = cleanName(body.data.name);
  if (body.data.name && !name) return json({ error: 'Check the name' }, 400);

  const config = paymentsConfig(context.env);
  if (!config) return json({ error: 'Shop storage is not configured' }, 503);
  const subject = await rateSubject('login', clientAddress(context.request), name || '');
  const existing = await readRate(config.db, config.tenantId, 'login', subject);
  if (isRateLimited(existing, Date.now(), LOGIN_POLICY)) {
    return json({ error: 'Too many attempts. Try again in a few minutes.' }, 429);
  }

  if (password.length < MIN_SECRET_LENGTH || password.length > 200) {
    await noteFailure(config, subject);
    return json({ error: 'Wrong password' }, 401);
  }

  let account = null;
  if (name) {
    const user = await findAdminUser(config, name);
    const stored = user
      ? { hash: user.password_hash, salt: user.password_salt, iterations: user.password_iters }
      : await dummy();
    const match = await verifyPassword(password, stored);
    if (user && match && ROLES.includes(user.role)) {
      account = { role: user.role, name: user.name, uid: user.id };
    }
  } else {
    const matched = await matchEnvPassword(context.env, password);
    if (matched.reason === 'ambiguous') {
      console.error('Shop admin: ADMIN_PASSWORD and MAKER_PASSWORD are the same');
      return json({ error: 'Shop admin is not configured' }, 503);
    }
    if (matched.ok) account = matched;
  }

  if (!account) {
    await noteFailure(config, subject);
    return json({ error: 'Wrong password' }, 401);
  }
  await clearRate(config.db, config.tenantId, 'login', subject);
  const token = await issueSession(context.env, account);
  if (!token) return json({ error: 'Shop admin is not configured' }, 503);
  return json({ role: account.role, name: account.name }, 200, {
    'Set-Cookie': sessionCookie(token, context.request),
  });
}

export async function onRequestDelete(context) {
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(context.request) });
}

async function noteFailure(config, subject) {
  await consumeRate(config.db, config.tenantId, 'login', subject, LOGIN_POLICY);
}

function cleanName(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return '';
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 40) return '';
  if (!/^[\p{L}\p{M}][\p{L}\p{M} .'-]{1,39}$/u.test(name)) return '';
  return name;
}

async function dummy() {
  if (!dummyHash) dummyHash = await hashPassword('shop-admin-dummy-secret');
  return dummyHash;
}
