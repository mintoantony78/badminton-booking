// Node 20.6+ built-in; no dotenv dependency needed.
try {
  process.loadEnvFile('.env');
} catch {
  // No .env — the COSMOS_EMULATOR gate below will skip these tests anyway.
}
