import crypto from 'node:crypto';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from './pool.js';
import { hashPassword } from '../auth/password.js';

async function main() {
  const config = loadConfig();
  const email = config.adminBootstrapEmail?.trim().toLowerCase();
  const password = config.adminBootstrapPassword;
  const name = config.adminBootstrapName;

  if (!email || !password || password.includes('replace-with')) {
    console.error(
      'Set ADMIN_BOOTSTRAP_EMAIL and a non-placeholder ADMIN_BOOTSTRAP_PASSWORD in environment before bootstrapping admin.',
    );
    process.exitCode = 1;
    return;
  }

  const pool = createPool(config.databaseUrl);
  try {
    const hash = await hashPassword(password);
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role)
       VALUES ($1, $2, $3, $4, 'admin')
       ON CONFLICT (email) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             name = EXCLUDED.name,
             role = 'admin'`,
      [crypto.randomUUID(), email, name, hash],
    );
    console.log(`Admin user bootstrapped for ${email}`);
  } finally {
    await pool.end();
  }
}

const isCli = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;
if (isCli) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
