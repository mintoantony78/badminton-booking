// Node 20.6+ built-in; no dotenv dependency needed.
try {
  process.loadEnvFile('.env');
} catch {
  // No .env — the connection settings must already be in the environment.
}

// Never the development database: the suite empties every table it touches.
process.env.MYSQL_DATABASE = process.env.MYSQL_TEST_DATABASE ?? 'badminton_test';
delete process.env.DATABASE_URL;
