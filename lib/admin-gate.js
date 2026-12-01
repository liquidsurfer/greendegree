import { json, requestOriginAllowed } from './yoco.js';
import { paymentsConfig } from './payment-ledger.js';
import { readSession, canAct } from './admin-auth.js';

export async function readJsonBody(request, max = 20_000) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > max) return { ok: false, error: 'Invalid request body', status: 413 };
  const text = await request.text();
  if (text.length > max) return { ok: false, error: 'Invalid request body', status: 413 };
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: 'Invalid request body', status: 400 };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, error: 'Invalid request body', status: 400 };
  }
}

export function originOrResponse(request) {
  const origin = requestOriginAllowed(request);
  if (!origin.ok) return { ok: false, response: json({ error: 'Forbidden' }, origin.reason === 'mismatch' ? 403 : 400) };
  return origin;
}

/** Every admin route calls this. The UI hiding a button is not the check. */
export async function requireCap(context, capability) {
  if (context.request.method !== 'GET' && context.request.method !== 'HEAD') {
    const origin = originOrResponse(context.request);
    if (!origin.ok) return { response: origin.response };
  }
  if (!sessionSecretPresent(context.env)) {
    return { response: json({ error: 'Shop admin is not configured' }, 503) };
  }
  const session = await readSession(context.request, context.env);
  if (!session) return { response: json({ error: 'Sign in required' }, 401) };
  if (!canAct(session, capability)) return { response: json({ error: 'Not allowed' }, 403) };
  const config = paymentsConfig(context.env);
  if (!config) return { response: json({ error: 'Shop storage is not configured' }, 503) };
  return { session, config };
}

function sessionSecretPresent(env) {
  const secret = typeof env?.SESSION_SECRET === 'string' ? env.SESSION_SECRET.trim() : '';
  const admin = typeof env?.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD.trim() : '';
  return secret.length >= 8 || admin.length >= 8;
}
