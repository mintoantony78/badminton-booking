import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { thanksEmail } from '../../src/services/membershipService.js';
import type { MembershipForm } from '../../src/domain/membership.js';

const form = { applicant: { firstName: 'Asha', lastName: 'Patel', email: 'asha@example.com' } } as MembershipForm;

describe('thanksEmail', () => {
  afterEach(() => { delete process.env.MEMBERSHIP_THANKS_TEMPLATE; });

  it('uses the shipped template file, with no sign-in link', () => {
    const { subject, text } = thanksEmail(form);
    expect(subject).toContain('Thank you for registering');
    expect(text).toMatch(/^Dear Asha,/);
    expect(text).toContain('get back to you');
    expect(text).not.toMatch(/sign[ -]?in|https?:\/\//i);
  });

  it('reads MEMBERSHIP_THANKS_TEMPLATE when set, and edits apply at once', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'thanks-')), 't.txt');
    process.env.MEMBERSHIP_THANKS_TEMPLATE = file;
    writeFileSync(file, 'Subject: Welcome {fullName}\n\nHello {email}');
    expect(thanksEmail(form)).toEqual({ subject: 'Welcome Asha Patel', text: 'Hello asha@example.com' });
    writeFileSync(file, 'Subject: Changed\n\nNew words');
    expect(thanksEmail(form).subject).toBe('Changed');
  });

  it('falls back to built-in wording when the file is missing or broken', () => {
    process.env.MEMBERSHIP_THANKS_TEMPLATE = join(tmpdir(), 'does-not-exist-thanks.txt');
    expect(thanksEmail(form).text).toMatch(/^Dear Asha,/);
  });
});
