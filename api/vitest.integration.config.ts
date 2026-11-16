import { defineConfig } from 'vitest/config';

/**
 * Separate from vitest.config.ts on purpose. Several unit tests assert what
 * happens when JWT_SECRET or the Brevo keys are ABSENT, so loading .env for
 * the whole suite would break passing tests and look like a code defect.
 * Only the integration run wants real credentials.
 */
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    env: { COSMOS_EMULATOR: '1' },
    setupFiles: ['./tests/integration/load-env.ts'],
  },
});
