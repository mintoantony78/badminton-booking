import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { items, item } = vi.hoisted(() => ({
  items: { create: vi.fn(), query: vi.fn() },
  item: vi.fn(),
}));
import { queueEmail, dispatchOutbox, sendNow, MAX_ATTEMPTS } from '../../src/infra/email.js';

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
