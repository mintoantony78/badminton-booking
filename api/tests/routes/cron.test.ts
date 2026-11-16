import { describe, it, expect, vi, beforeEach } from 'vitest';

const { requireCronSecretMock } = vi.hoisted(() => ({ requireCronSecretMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({
  requireCronSecret: requireCronSecretMock,
}));

const { runTickMock } = vi.hoisted(() => ({ runTickMock: vi.fn() }));
vi.mock('../../src/services/tickService.js', () => ({
  runTick: runTickMock,
}));

import { tick } from '../../src/routes/cron.js';
import type { HttpRequest } from '../../src/infra/http.js';

function req(header: string | null): HttpRequest {
  return {
    headers: { get: (name: string) => (name === 'x-cron-secret' ? header : null) },
  } as unknown as HttpRequest;
}

describe('tick (cron route handler, mocked auth + tickService)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // Both inputs are exercised here only to pin that the handler returns the
  // guard's response verbatim and short-circuits before runTick either way.
  // The real missing-vs-wrong-secret distinction is exercised against the
  // actual guard (not a mock) in api/tests/infra/auth.test.ts:90-93.
  it.each([
    ['missing', null],
    ['wrong', 'wrong-secret'],
  ])('rejects a %s x-cron-secret header with 401 and never runs the tick', async (_label, header) => {
    requireCronSecretMock.mockReturnValue({ status: 401, jsonBody: { error: 'unauthorised' } });

    const res = await tick(req(header));

    expect(res.status).toBe(401);
    expect(runTickMock).not.toHaveBeenCalled();
  });

  it('runs the tick and returns its summary when the secret is correct', async () => {
    requireCronSecretMock.mockReturnValue(null);
    runTickMock.mockResolvedValue({ finalised: 1, completed: 2, cancelled: 0, sent: 3, failed: 0 });

    const res = await tick(req('correct-secret'));

    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ finalised: 1, completed: 2, cancelled: 0, sent: 3, failed: 0 });
    expect(runTickMock).toHaveBeenCalledTimes(1);
  });
});
