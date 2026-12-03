/**
 * The membership form: what a submission must contain to be accepted. Pure —
 * the same rules apply whether the form came from this app's /membership page
 * or from a copy of it on the club's public website, because the server is the
 * only place they are enforced.
 */

export type YesNo = 'yes' | 'no';

export interface Contact {
  firstName: string;
  lastName: string;
  mobile: string;
  homePhone: string;
  email: string;
}

export interface MembershipForm {
  applicant: Contact & { dateOfBirth: string; address: string; postcode: string };
  emergency: Contact;
  health: {
    activityRestrictions: YesNo;
    activityRestrictionsDetails: string;
    medicalConditions: YesNo;
    medicalConditionsDetails: string;
    medication: string;
    allergies: YesNo;
    allergiesDetails: string;
  };
  consents: { rules: true; privacy: true; truthful: true };
  /** The applicant's full name, typed in place of a signature. */
  signature: string;
}

export const MINIMUM_AGE = 18;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ()-]{7,20}$/;
const POSTCODE = /^[A-Za-z0-9 ]{2,10}$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const obj = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** Whole years between a YYYY-MM-DD birth date and `today`, or null if it is not a real date. */
export function ageOn(dateOfBirth: string, today: Date): number | null {
  const m = ISO_DATE.exec(dateOfBirth);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  let age = today.getUTCFullYear() - y;
  const beforeBirthday = today.getUTCMonth() < mo - 1
    || (today.getUTCMonth() === mo - 1 && today.getUTCDate() < d);
  if (beforeBirthday) age--;
  return age;
}

/**
 * Check and normalise a submitted form. Returns the cleaned form, or the first
 * problem found, worded for the applicant.
 */
export function validateMembershipForm(
  input: unknown,
  today: Date = new Date(),
): { form: MembershipForm } | { error: string } {
  const body = obj(input);
  const a = obj(body.applicant);
  const e = obj(body.emergency);
  const h = obj(body.health);
  const c = obj(body.consents);

  const problems: string[] = [];
  const need = (value: string, label: string, max: number): string => {
    if (!value) problems.push(`${label} is required`);
    else if (value.length > max) problems.push(`${label} is too long`);
    return value;
  };
  const optional = (value: string, label: string, max: number): string => {
    if (value.length > max) problems.push(`${label} is too long`);
    return value;
  };
  const phone = (value: string, label: string, required: boolean): string => {
    if (!value) { if (required) problems.push(`${label} is required`); return value; }
    if (!PHONE.test(value)) problems.push(`${label} is not a valid phone number`);
    return value;
  };
  const email = (value: string, label: string, required: boolean): string => {
    const v = value.toLowerCase();
    if (!v) { if (required) problems.push(`${label} is required`); return v; }
    if (v.length > 254 || !EMAIL.test(v)) problems.push(`${label} is not a valid email address`);
    return v;
  };
  const yesNo = (value: unknown, label: string): YesNo => {
    if (value === 'yes' || value === 'no') return value;
    problems.push(`please answer yes or no: ${label}`);
    return 'no';
  };
  const detailsIf = (answer: YesNo, value: string, label: string): string => {
    if (answer === 'yes' && !value) problems.push(`please give details: ${label}`);
    return optional(answer === 'yes' ? value : '', label, 1000);
  };

  const applicant = {
    firstName: need(text(a.firstName), 'First name', 100),
    lastName: need(text(a.lastName), 'Last name', 100),
    mobile: phone(text(a.mobile), 'Mobile', true),
    homePhone: phone(text(a.homePhone), 'Home phone', false),
    email: email(text(a.email), 'Email', true),
    dateOfBirth: text(a.dateOfBirth),
    address: need(text(a.address), 'Contact address', 500),
    postcode: text(a.postcode).toUpperCase(),
  };
  if (!POSTCODE.test(applicant.postcode)) problems.push('Postcode is not valid');

  const age = ageOn(applicant.dateOfBirth, today);
  if (age === null || age > 120) problems.push('Date of birth is not a valid date');
  else if (age < MINIMUM_AGE) problems.push(`membership is only available to anyone ${MINIMUM_AGE} or older`);

  const emergency = {
    firstName: need(text(e.firstName), 'Emergency contact first name', 100),
    lastName: need(text(e.lastName), 'Emergency contact last name', 100),
    mobile: phone(text(e.mobile), 'Emergency contact mobile', true),
    homePhone: phone(text(e.homePhone), 'Emergency contact home phone', false),
    email: email(text(e.email), 'Emergency contact email', false),
  };

  const activityRestrictions = yesNo(h.activityRestrictions, 'activities you cannot take part in');
  const medicalConditions = yesNo(h.medicalConditions, 'disabilities or medical conditions');
  const allergies = yesNo(h.allergies, 'allergies');
  const health = {
    activityRestrictions,
    activityRestrictionsDetails: detailsIf(activityRestrictions, text(h.activityRestrictionsDetails), 'activities you cannot take part in'),
    medicalConditions,
    medicalConditionsDetails: detailsIf(medicalConditions, text(h.medicalConditionsDetails), 'disabilities or medical conditions'),
    medication: optional(text(h.medication), 'Medication', 1000),
    allergies,
    allergiesDetails: detailsIf(allergies, text(h.allergiesDetails), 'allergies'),
  };

  if (c.rules !== true) problems.push('you must accept the membership rules');
  if (c.privacy !== true) problems.push('you must accept the privacy policy');
  if (c.truthful !== true) problems.push('you must confirm the information is true');

  const signature = need(text(body.signature), 'Full name (signature)', 200);

  if (problems.length > 0) return { error: problems[0]! };
  return {
    form: {
      applicant,
      emergency,
      health,
      consents: { rules: true, privacy: true, truthful: true },
      signature,
    },
  };
}

/**
 * Turn an editable email template into a subject and body. Lines starting
 * with # are notes; the first other line must be "Subject: …", and the body
 * is everything after it, with leading blank lines dropped. `{name}`
 * placeholders are replaced from `values`; unknown ones are left as typed.
 * Returns null when there is no subject line or no body.
 */
export function fillEmailTemplate(
  source: string,
  values: Record<string, string>,
): { subject: string; text: string } | null {
  const lines = source.replace(/^﻿/, '').split(/\r?\n/).filter((line) => !line.startsWith('#'));
  const first = lines.findIndex((line) => line.trim() !== '');
  if (first === -1) return null;
  const match = /^Subject:\s*(.+)$/i.exec(lines[first]!.trim());
  if (!match) return null;
  const fill = (text: string): string =>
    text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? values[key]! : whole));
  const text = lines.slice(first + 1).join('\n').replace(/^\s*\n/, '').trimEnd();
  if (!text) return null;
  return { subject: fill(match[1]!.trim()), text: fill(text) };
}

/** A sum of two numbers from 1 to 4, as the captcha asks it. */
export function captchaQuestion(random: () => number = Math.random): { a: number; b: number } {
  const pick = (): number => 1 + Math.floor(random() * 4);
  return { a: pick(), b: pick() };
}
