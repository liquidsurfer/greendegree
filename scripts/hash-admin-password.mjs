import { hashPassword, MIN_SECRET_LENGTH } from '../lib/admin-auth.js';

const [name, role] = process.argv.slice(2);
if (!name || !['owner', 'maker'].includes(role) || process.argv.length > 4) {
  console.error('Usage: node scripts/hash-admin-password.mjs <name> <owner|maker>');
  console.error('The password is read from stdin so it is not stored in shell history.');
  process.exit(1);
}

const password = (await readStdin()).replace(/\r?\n$/, '');
if (password.length < MIN_SECRET_LENGTH || password.length > 200) {
  console.error(`Password must be ${MIN_SECRET_LENGTH}–200 characters.`);
  process.exit(1);
}

const hashed = await hashPassword(password);
const id = crypto.randomUUID();
const created = new Date().toISOString();
console.log(`INSERT INTO admin_users (id, tenant_id, name, role, password_hash, password_salt, password_iters, created_at)
VALUES ('${id}', 'greendegree', '${name.replace(/'/g, "''")}', '${role}', '${hashed.hash}', '${hashed.salt}', ${hashed.iterations}, '${created}');`);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
