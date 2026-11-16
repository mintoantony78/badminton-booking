import { defineConfig } from 'vitest/config';

/**
 * Separate from vitest.config.ts on purpose. Several unit tests assert what
 * happens when JWT_SECRET or the mail settings are ABSENT, so loading .env for
 * the whole suite would break passing tests and look like a code defect.
 * Only the integration run wants a real database.
 */
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    setupFiles: ['./tests/integration/load-env.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
