import { json } from '../../../lib/yoco.js';
import { readSession } from '../../../lib/admin-auth.js';

export async function onRequestGet(context) {
  const session = await readSession(context.request, context.env);
  if (!session) return json({ error: 'Sign in required' }, 401);
  return json({ role: session.role, name: session.name });
}
