import { describe, it, expect } from 'vitest';
import { ageOn, captchaQuestion, fillEmailTemplate, validateMembershipForm } from '../../src/domain/membership.js';

const TODAY = new Date('2026-12-03T12:00:00Z');

function form(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    applicant: {
      firstName: ' Asha ', lastName: 'Patel', mobile: '07700 900123', homePhone: '',
      email: 'Asha@Example.com', dateOfBirth: '1990-05-01', address: '1 High St, Manchester', postcode: 'm1 1aa',
    },
    emergency: { firstName: 'Ravi', lastName: 'Patel', mobile: '+44 7700 900456', homePhone: '', email: '' },
    health: {
      activityRestrictions: 'no', activityRestrictionsDetails: 'ignored',
      medicalConditions: 'no', medicalConditionsDetails: '',
      medication: '', allergies: 'no', allergiesDetails: '',
    },
    consents: { rules: true, privacy: true, truthful: true },
    signature: 'Asha Patel',
    ...over,
  };
}

describe('validateMembershipForm', () => {
  it('accepts a complete form and normalises it', () => {
    const result = validateMembershipForm(form(), TODAY);
    if ('error' in result) throw new Error(result.error);
    expect(result.form.applicant.firstName).toBe('Asha');
    expect(result.form.applicant.email).toBe('asha@example.com');
    expect(result.form.applicant.postcode).toBe('M1 1AA');
    // Details for a "no" answer are not kept.
    expect(result.form.health.activityRestrictionsDetails).toBe('');
  });

  it('refuses anyone under 18', () => {
    const f = form();
    (f.applicant as Record<string, unknown>).dateOfBirth = '2008-12-04';
    expect(validateMembershipForm(f, TODAY)).toEqual({ error: expect.stringContaining('18 or older') });
    (f.applicant as Record<string, unknown>).dateOfBirth = '2008-12-03';
    expect(validateMembershipForm(f, TODAY)).not.toHaveProperty('error');
  });

  it('wants details when a health question is answered yes', () => {
    const f = form({ health: { ...(form().health as object), allergies: 'yes', allergiesDetails: '' } });
    expect(validateMembershipForm(f, TODAY)).toEqual({ error: expect.stringContaining('allergies') });
  });

  it('wants every consent ticked', () => {
    const f = form({ consents: { rules: true, privacy: false, truthful: true } });
    expect(validateMembershipForm(f, TODAY)).toEqual({ error: expect.stringContaining('privacy') });
  });

  it('rejects a bad email, phone and missing emergency contact', () => {
    const bad = (path: 'applicant' | 'emergency', key: string, value: string): unknown => {
      const f = form();
      (f[path] as Record<string, unknown>)[key] = value;
      return validateMembershipForm(f, TODAY);
    };
    expect(bad('applicant', 'email', 'not-an-email')).toHaveProperty('error');
    expect(bad('applicant', 'mobile', 'call me')).toHaveProperty('error');
    expect(bad('emergency', 'firstName', '')).toHaveProperty('error');
  });

  it('rejects garbage input without throwing', () => {
    expect(validateMembershipForm(null, TODAY)).toHaveProperty('error');
    expect(validateMembershipForm('x', TODAY)).toHaveProperty('error');
  });
});

describe('ageOn', () => {
  it('counts whole years and rejects impossible dates', () => {
    expect(ageOn('2000-12-03', TODAY)).toBe(26);
    expect(ageOn('2000-12-04', TODAY)).toBe(25);
    expect(ageOn('2001-02-30', TODAY)).toBeNull();
    expect(ageOn('03/12/2000', TODAY)).toBeNull();
  });
});

describe('captchaQuestion', () => {
  it('only ever asks numbers from 1 to 4', () => {
    expect(captchaQuestion(() => 0)).toEqual({ a: 1, b: 1 });
    expect(captchaQuestion(() => 0.9999)).toEqual({ a: 4, b: 4 });
  });
});

describe('fillEmailTemplate', () => {
  it('skips notes, reads the subject, and fills placeholders', () => {
    const out = fillEmailTemplate(
      '# a note\r\nSubject: Hi {firstName}\r\n\r\nDear {firstName} {lastName},\n\nThanks. {unknown}\n',
      { firstName: 'Asha', lastName: 'Patel' },
    );
    expect(out).toEqual({ subject: 'Hi Asha', text: 'Dear Asha Patel,\n\nThanks. {unknown}' });
  });

  it('refuses a template with no subject line or no body', () => {
    expect(fillEmailTemplate('Dear {firstName}', {})).toBeNull();
    expect(fillEmailTemplate('Subject: Hi\n\n', {})).toBeNull();
    expect(fillEmailTemplate('', {})).toBeNull();
  });
});

