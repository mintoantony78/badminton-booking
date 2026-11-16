import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { items, item } = vi.hoisted(() => ({
  items: { create: vi.fn(), query: vi.fn() },
  item: vi.fn(),
}));
vi.mock('../../src/infra/cosmos.js', () => ({
  containers: { outbox: { items, item } },
}));

import { queueEmail, dispatchOutbox, sendNow, MAX_ATTEMPTS } from '../../src/infra/email.js';

describe('email outbox', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.BREVO_API_KEY = 'test-key';
    process.env.BREVO_SENDER = 'club@example.com';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 201, text: async () => '' }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('queueEmail writes a PENDING document and sends nothing', async () => {
    items.create.mockResolvedValue({});
    await queueEmail('a@example.com', 'WITHDRAWAL_CONFIRMED', { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' });

    expect(items.create).toHaveBeenCalledWith(expect.objectContaining({
      to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED', status: 'PENDING', attempts: 0,
    }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('dispatchOutbox sends pending mail and marks it SENT', async () => {
    const replace = vi.fn().mockResolvedValue({});
    item.mockReturnValue({ replace });
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [
      { id: 'e1', to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED',
        payload: { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' },
        status: 'PENDING', attempts: 0, lastError: null, createdAt: '2026-09-01T00:00:00.000Z' },
    ] }) });

    const result = await dispatchOutbox();

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledWith(expect.objectContaining({ status: 'SENT', attempts: 1 }));
  });

  it('records a failure without losing the message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'brevo down' }));
    const replace = vi.fn().mockResolvedValue({});
    item.mockReturnValue({ replace });
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [
      { id: 'e1', to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED',
        payload: { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' },
        status: 'PENDING', attempts: 2, lastError: null, createdAt: '2026-09-01T00:00:00.000Z' },
    ] }) });

    const result = await dispatchOutbox();

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(replace).toHaveBeenCalledWith(expect.objectContaining({
      status: 'FAILED', attempts: 3, lastError: expect.stringContaining('500'),
    }));
  });

  it('stops retrying after the attempt limit', async () => {
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
    await dispatchOutbox();
    const [query] = items.query.mock.calls[0]!;
    expect(JSON.stringify(query)).toContain(String(MAX_ATTEMPTS));
  });

  it('never marks a successfully delivered email FAILED just because recording SENT failed', async () => {
    // transmit() succeeds (fetch resolves ok), but the bookkeeping write throws
    // every time. A send that actually reached Brevo must never be reported as
    // failed or handed to the outer catch that (before the fix) would mark the
    // row FAILED with attempts+1 — that is precisely what made the next tick
    // re-send an already-delivered email.
    const replace = vi.fn().mockRejectedValue(new Error('cosmos write blip'));
    item.mockReturnValue({ replace });
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [
      { id: 'e1', to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED',
        payload: { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' },
        status: 'PENDING', attempts: 0, lastError: null, createdAt: '2026-09-01T00:00:00.000Z' },
    ] }) });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await dispatchOutbox();

    expect(fetch).toHaveBeenCalledOnce(); // the send happened exactly once — never retried
    expect(result).toEqual({ sent: 1, failed: 0 });
    for (const call of replace.mock.calls) {
      expect((call[0] as { status: string }).status).not.toBe('FAILED');
    }
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('still advances attempts when the SENT write will not stick, so MAX_ATTEMPTS keeps bounding the duplicates', async () => {
    // The row was delivered but could not be marked SENT. If nothing at all is
    // written, the row keeps status PENDING *and* its original attempts, so the
    // dispatch query re-selects it on every later tick and the member receives
    // the same email forever — strictly worse than the bounded duplicates M2
    // set out to fix. Advancing attempts restores the MAX_ATTEMPTS bound.
    const replace = vi.fn().mockRejectedValue(new Error('cosmos write blip'));
    const patch = vi.fn().mockResolvedValue({});
    item.mockReturnValue({ replace, patch });
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [
      { id: 'e1', to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED',
        payload: { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' },
        status: 'PENDING', attempts: 0, lastError: null, createdAt: '2026-09-01T00:00:00.000Z' },
    ] }) });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await dispatchOutbox();

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(patch).toHaveBeenCalledWith([{ op: 'incr', path: '/attempts', value: 1 }]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('reports the residual honestly when even the attempts bump fails', async () => {
    const replace = vi.fn().mockRejectedValue(new Error('cosmos write blip'));
    const patch = vi.fn().mockRejectedValue(new Error('cosmos write blip'));
    item.mockReturnValue({ replace, patch });
    items.query.mockReturnValue({ fetchAll: async () => ({ resources: [
      { id: 'e1', to: 'a@example.com', template: 'WITHDRAWAL_CONFIRMED',
        payload: { venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z' },
        status: 'PENDING', attempts: 0, lastError: null, createdAt: '2026-09-01T00:00:00.000Z' },
    ] }) });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await dispatchOutbox();

    const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toMatch(/every later tick/i);
    errorSpy.mockRestore();
  });

  it('sendNow throws so a magic-link failure surfaces to the caller', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429, text: async () => 'rate limited' }));
    await expect(sendNow('a@example.com', 'MAGIC_LINK', { url: 'https://x' })).rejects.toThrow(/429/);
  });
});

const mocks = vi.hoisted(() => ({
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('node:fs', () => ({
  writeFileSync: mocks.writeFileSync,
  mkdirSync: mocks.mkdirSync,
}));

describe('console email transport', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mocks.writeFileSync.mockClear();
    mocks.mkdirSync.mockClear();
    mocks.fetch.mockClear();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('writes the email to disk and never calls Brevo', async () => {
    vi.stubEnv('EMAIL_TRANSPORT', 'console');
    vi.stubEnv('BREVO_API_KEY', 'should-not-be-used');
    vi.stubEnv('BREVO_SENDER', 'noreply@example.com');

    await sendNow('player@example.com', 'MAGIC_LINK', { url: 'http://localhost:4280/api/auth/callback?token=abc' });

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.writeFileSync).toHaveBeenCalledOnce();
    const [path, body] = mocks.writeFileSync.mock.calls[0]!;
    expect(String(path)).toContain('.local/mail');
    expect(String(path)).toContain('MAGIC_LINK');
    expect(String(body)).toContain('player@example.com');
    expect(String(body)).toContain('token=abc');
  });

  it('still uses Brevo when the transport is not set', async () => {
    vi.stubEnv('BREVO_API_KEY', 'key');
    vi.stubEnv('BREVO_SENDER', 'noreply@example.com');
    mocks.fetch.mockResolvedValue({ ok: true, status: 201, text: async () => '' });

    await sendNow('player@example.com', 'MAGIC_LINK', { url: 'http://x/y' });

    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.writeFileSync).not.toHaveBeenCalled();
  });

  it('creates the .local/mail directory before writing, so a clean checkout does not fail on the first magic link', async () => {
    vi.stubEnv('EMAIL_TRANSPORT', 'console');

    await sendNow('player@example.com', 'MAGIC_LINK', { url: 'http://localhost:4280/api/auth/callback?token=abc' });

    expect(mocks.mkdirSync).toHaveBeenCalledWith('.local/mail', { recursive: true });
    expect(mocks.writeFileSync).toHaveBeenCalledOnce();
    // invocationCallOrder is a global monotonic counter across all mocks in the
    // run, so comparing across the two distinct mocks is valid: this fails if
    // the write happens before (or without) the directory being created.
    expect(mocks.mkdirSync.mock.invocationCallOrder[0]!)
      .toBeLessThan(mocks.writeFileSync.mock.invocationCallOrder[0]!);
  });
});

const smtpMocks = vi.hoisted(() => ({ sendMail: vi.fn(), createTransport: vi.fn() }));
vi.mock('nodemailer', () => ({
  default: { createTransport: smtpMocks.createTransport },
}));

describe('SMTP transport', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    smtpMocks.sendMail.mockReset().mockResolvedValue({});
    smtpMocks.createTransport.mockReset().mockReturnValue({ sendMail: smtpMocks.sendMail });
    mocks.fetch.mockClear();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('sends via SMTP when SMTP_HOST is set, and never calls Brevo', async () => {
    vi.stubEnv('SMTP_HOST', 'smtp.example.com');
    vi.stubEnv('SMTP_PORT', '465');
    vi.stubEnv('SMTP_SECURE', 'true');
    vi.stubEnv('SMTP_USER', 'me@example.com');
    vi.stubEnv('SMTP_PASS', 'app-password');
    vi.stubEnv('SMTP_FROM', 'Court Booking <me@example.com>');
    vi.stubEnv('BREVO_API_KEY', 'should-not-be-used');
    vi.stubEnv('BREVO_SENDER', 'should-not-be-used@example.com');

    await sendNow('player@example.com', 'MAGIC_LINK', { url: 'http://localhost:4280/api/auth/callback?token=abc' });

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(smtpMocks.createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.example.com', port: 465, secure: true,
      auth: { user: 'me@example.com', pass: 'app-password' },
    }));
    expect(smtpMocks.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: 'Court Booking <me@example.com>', to: 'player@example.com',
    }));
  });

  it('SMTP_HOST without SMTP_FROM fails loudly rather than sending from an unset address', async () => {
    vi.stubEnv('SMTP_HOST', 'smtp.example.com');

    await expect(sendNow('player@example.com', 'MAGIC_LINK', { url: 'http://x/y' }))
      .rejects.toThrow(/SMTP_FROM/);
    expect(smtpMocks.sendMail).not.toHaveBeenCalled();
  });
});
