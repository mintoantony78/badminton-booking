import mysql, { type Pool, type PoolConnection, type PoolOptions } from 'mysql2/promise';

/** Anything a query can run on: the pool, or one connection inside a transaction. */
export type Queryable = Pool | PoolConnection;

let pool: Pool | undefined;

/**
 * Connection settings from the environment: DATABASE_URL
 * (mysql://user:pass@host:3306/badminton) wins if set, otherwise the
 * individual MYSQL_* variables.
 */
export function connectionOptions(overrides: PoolOptions = {}): PoolOptions {
  const common: PoolOptions = {
    // Times are always passed and read as UTC strings (see toSqlTime and
    // fromSqlTime) so no Date ever goes through the driver's own conversion,
    // and DATE columns come back as plain 'YYYY-MM-DD'.
    dateStrings: true,
    timezone: 'Z',
    connectionLimit: Number(process.env.MYSQL_POOL_SIZE ?? 10),
    ...overrides,
  };
  const url = process.env.DATABASE_URL;
  if (url) return { uri: url, ...common };

  const database = process.env.MYSQL_DATABASE;
  const user = process.env.MYSQL_USER;
  if (!database || !user) throw new Error('DATABASE_URL, or MYSQL_DATABASE and MYSQL_USER, must be set');
  return {
    host: process.env.MYSQL_HOST ?? '127.0.0.1',
    port: Number(process.env.MYSQL_PORT ?? 3306),
    user,
    password: process.env.MYSQL_PASSWORD ?? '',
    database,
    ...(process.env.MYSQL_SSL === 'true' ? { ssl: { rejectUnauthorized: true } } : {}),
    ...common,
  };
}

export function db(): Pool {
  if (!pool) pool = mysql.createPool(connectionOptions());
  return pool;
}

export async function closeDb(): Promise<void> {
  if (pool) {
    const closing = pool;
    pool = undefined;
    await closing.end();
  }
}

/** Rows of a SELECT, typed by the caller. */
export async function select<T>(sql: string, params: unknown[] = [], q: Queryable = db()): Promise<T[]> {
  const [rows] = await q.query(sql, params);
  return rows as T[];
}

/** An INSERT/UPDATE/DELETE, answering how many rows it touched. */
export async function run(sql: string, params: unknown[] = [], q: Queryable = db()): Promise<number> {
  const [result] = await q.query(sql, params);
  return (result as { affectedRows: number }).affectedRows;
}

export class ConflictExhausted extends Error {
  constructor() {
    super('someone else just changed this booking — please try again');
    this.name = 'ConflictExhausted';
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

export const isDuplicateKey = (error: unknown): boolean => errorCode(error) === 'ER_DUP_ENTRY';

/** A deadlock or lock-wait timeout: the transaction was rolled back and may simply be run again. */
function isRetryable(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT';
}

/**
 * Run `work` in one transaction. Rows read with `SELECT ... FOR UPDATE` stay
 * locked until it commits, which is what serialises two bookings on the same
 * slot — the role Cosmos's If-Match/etag retry played in the original. A
 * deadlock is retried from the top, which is sound because the domain
 * transitions never mutate their input; a persistent one becomes
 * ConflictExhausted, which routes answer with a 409.
 */
export async function transaction<T>(work: (conn: PoolConnection) => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const conn = await db().getConnection();
    try {
      await conn.beginTransaction();
      const result = await work(conn);
      await conn.commit();
      return result;
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      if (!isRetryable(error)) throw error;
      if (attempt >= attempts) throw new ConflictExhausted();
    } finally {
      conn.release();
    }
  }
}

/** ISO-8601 instant → the UTC 'YYYY-MM-DD HH:MM:SS.mmm' a DATETIME(3) column takes. */
export function toSqlTime(iso: string): string;
export function toSqlTime(iso: string | null | undefined): string | null;
export function toSqlTime(iso: string | null | undefined): string | null {
  if (iso === null || iso === undefined) return null;
  return new Date(iso).toISOString().replace('T', ' ').replace('Z', '');
}

/** The reverse of toSqlTime: a DATETIME(3) column's UTC string → ISO-8601. */
export function fromSqlTime(value: string): string;
export function fromSqlTime(value: string | null): string | null;
export function fromSqlTime(value: string | null): string | null {
  if (value === null) return null;
  const [date, time = '00:00:00.000'] = value.split(' ');
  const withMs = time.includes('.') ? time : `${time}.000`;
  return `${date}T${withMs}Z`;
}

export const nowSql = (): string => toSqlTime(new Date().toISOString());
