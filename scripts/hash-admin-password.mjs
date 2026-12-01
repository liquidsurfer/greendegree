import { hashPassword } from '../lib/admin-auth.js';

const [password, name, role] = process.argv.slice(2);
if (!password || !name || !['owner', 'maker'].includes(role)) {
  console.error('Usage: node scripts/hash-admin-password.mjs <password> <name> <owner|maker>');
  process.exit(1);
}

const hashed = await hashPassword(password);
const id = crypto.randomUUID();
const created = new Date().toISOString();
console.log(`INSERT INTO admin_users (id, tenant_id, name, role, password_hash, password_salt, password_iters, created_at)
VALUES ('${id}', 'greendegree', '${name.replace(/'/g, "''")}', '${role}', '${hashed.hash}', '${hashed.salt}', ${hashed.iterations}, '${created}');`);
