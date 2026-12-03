import { describe, it, expect, vi, beforeEach } from 'vitest';

const used = new Set<string>();
vi.mock('../../src/infra/db.js', () => ({
  toSqlTime: (iso: string) => iso,
  isDuplicateKey: (e: unknown) => (e as { code?: string })?.code === 'ER_DUP_ENTRY',
  run: vi.fn(async (_sql: string, params: unknown[]) => {
    const nonce = params[0] as string;
    if (used.has(nonce)) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
    used.add(nonce);
    return 1;
  }),
}));

import { issueCaptcha, redeemCaptcha } from '../../src/infra/captcha.js';

const answerOf = (question: string): number => question.split(' + ').map(Number).reduce((x, y) => x + y, 0);

describe('captcha', () => {
  beforeEach(() => {
    used.clear();
    process.env.JWT_SECRET = 'unit-test-secret-at-least-32-characters!!';
  });

  it('accepts the right answer exactly once', async () => {
    const { question, token } = issueCaptcha();
    expect(question).toMatch(/^[1-4] \+ [1-4]$/);
    // The answer is never one of the token's parts.
    expect(token.split('.')).not.toContain(String(answerOf(question)));
    expect(await redeemCaptcha(token, String(answerOf(question)))).toBe(true);
    expect(await redeemCaptcha(token, answerOf(question))).toBe(false);
  });

  it('refuses a wrong answer, an expired token and a tampered one', async () => {
    const { question, token } = issueCaptcha();
    expect(await redeemCaptcha(token, answerOf(question) + 1)).toBe(false);

    const old = issueCaptcha(Date.now() - 11 * 60_000);
    expect(await redeemCaptcha(old.token, answerOf(old.question))).toBe(false);

    const parts = token.split('.');
    parts[1] = String(Number(parts[1]) + 3_600_000);
    expect(await redeemCaptcha(parts.join('.'), answerOf(question))).toBe(false);
    expect(await redeemCaptcha('nonsense', 3)).toBe(false);
    expect(await redeemCaptcha(undefined, 3)).toBe(false);
  });
});
