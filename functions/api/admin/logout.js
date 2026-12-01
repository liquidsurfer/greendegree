import { json } from '../../../lib/yoco.js';
import { clearCookie } from '../../../lib/admin-auth.js';
import { originOrResponse } from '../../../lib/admin-gate.js';

export async function onRequestPost(context) {
  const origin = originOrResponse(context.request);
  if (!origin.ok) return origin.response;
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(context.request) });
}
