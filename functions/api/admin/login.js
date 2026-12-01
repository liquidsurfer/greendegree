import { json } from '../../../lib/yoco.js';
import { clearCookie, hashPassword, issueSession, matchEnvPassword, sessionCookie, verifyPassword } from '../../../lib/admin-auth.js';
import { paymentsConfig } from '../../../lib/payment-ledger.js';
import { originOrResponse, readJsonBody } from '../../../lib/admin-gate.js';
import { findAdminUser } from '../../../lib/shop-store.js';
import { ROLES } from '../../../lib/permissions.js';

let dummyHash;

export async function onRequestPost(context) {
  const origin = originOrResponse(context.request);
  if (!origin.ok) return origin.response;
  const body = await readJsonBody(context.request);
  if (!body.ok) return json({ error: body.error }, body.status);

  const password = typeof body.data.password === 'string' ? body.data.password : '';
  const name = cleanName(body.data.name);
  if (body.data.name && !name) return json({ error: 'Check the name' }, 400);
  if (password.length < 8 || password.length > 200) return json({ error: 'Wrong password' }, 401);

  let account = null;
  if (name) {
    const config = paymentsConfig(context.env);
    const user = config ? await findAdminUser(config, name) : null;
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

  if (!account) return json({ error: 'Wrong password' }, 401);
  const token = await issueSession(context.env, account);
  if (!token) return json({ error: 'Shop admin is not configured' }, 503);
  return json({ role: account.role, name: account.name }, 200, {
    'Set-Cookie': sessionCookie(token, context.request),
  });
}

export async function onRequestDelete(context) {
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(context.request) });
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
