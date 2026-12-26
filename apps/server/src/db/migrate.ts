import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { loadConfig } from '../config.js';
import { createPool, withTransaction } from './pool.js';

export async function runMigrations(pool: Pool, migrationsDir?: string): Promise<string[]> {
  const dir = migrationsDir ?? path.resolve(import.meta.dirname, '../../../../db/migrations');
  const entries = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const appliedRes = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
  const applied = new Set(appliedRes.rows.map((r) => r.version));
  const newlyApplied: string[] = [];

  for (const file of entries) {
    if (applied.has(file)) continue;
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    await withTransaction(pool, async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [
        file,
      ]);
    });
    newlyApplied.push(file);
  }

  return newlyApplied;
}

const isCli = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;
if (isCli) {
  const config = loadConfig();
  const useTest = process.argv.includes('--test');
  const url = useTest ? config.testDatabaseUrl : config.databaseUrl;
  const pool = createPool(url);
  runMigrations(pool)
    .then((applied) => {
      console.log(
        `Migrations complete (${useTest ? 'test' : 'dev'}):`,
        applied.length ? applied.join(', ') : 'already up to date',
      );
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
