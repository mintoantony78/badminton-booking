import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { connectionOptions } from './db.js';

/**
 * Create every table in db/schema.sql that does not exist yet, and report how
 * many tables there are. Every statement there is CREATE TABLE IF NOT EXISTS,
 * so this is safe to run on every start: an existing table is left as it is,
 * and a table a newer version adds simply appears.
 */
export async function ensureSchema(): Promise<number> {
  const schema = readFileSync(fileURLToPath(new URL('../../db/schema.sql', import.meta.url)), 'utf8');
  const conn = await mysql.createConnection({ ...connectionOptions({ multipleStatements: true }), connectionLimit: undefined });
  try {
    await conn.query(schema);
    const [tables] = await conn.query('SHOW TABLES');
    return (tables as unknown[]).length;
  } finally {
    await conn.end();
  }
}
