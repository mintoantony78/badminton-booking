/**
 * Create every table in db/schema.sql. Idempotent — safe to re-run, and the
 * way to pick up tables a newer version adds. The database itself must exist
 * (docker-compose.yml creates it; on a hosted MySQL create it once by hand).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { connectionOptions } from '../src/infra/db.js';

export async function migrate(): Promise<void> {
  const schema = readFileSync(fileURLToPath(new URL('../db/schema.sql', import.meta.url)), 'utf8');
  const conn = await mysql.createConnection({ ...connectionOptions({ multipleStatements: true }), connectionLimit: undefined });
  try {
    await conn.query(schema);
    const [tables] = await conn.query('SHOW TABLES');
    console.log(`schema ready: ${(tables as unknown[]).length} tables`);
  } finally {
    await conn.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await migrate();
}
