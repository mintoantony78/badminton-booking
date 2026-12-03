import { validateMembershipForm } from '../domain/membership.js';
import { issueCaptcha, redeemCaptcha } from '../infra/captcha.js';
import { requireAdmin } from '../infra/auth.js';
import { json, problem, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { applicationForPlayer, submitApplication, verifyApplication } from '../services/membershipService.js';

/*
 * The public membership form. These routes take no cookie and return nothing
 * about anyone, which is what makes it safe to let the club's public website
 * call them cross-origin (see MEMBERSHIP_ALLOWED_ORIGINS in server.ts).
 */

function baseUrl(): string {
  const value = process.env.PUBLIC_BASE_URL;
  if (!value) throw new Error('PUBLIC_BASE_URL must be set');
  return value.replace(/\/$/, '');
}

/** What the form needs before it is filled in: a fresh captcha, and the privacy policy link if there is one. */
export async function getForm(): Promise<HttpResponseInit> {
  return json(200, {
    captcha: issueCaptcha(),
    privacyPolicyUrl: process.env.MEMBERSHIP_PRIVACY_URL || null,
  }, { 'Cache-Control': 'no-store' });
}

export async function apply(req: HttpRequest): Promise<HttpResponseInit> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return problem(400, 'the form could not be read');

  // A field people never see. Anything that fills it in is a bot; it is told
  // the form went through, so it learns nothing to adapt to.
  if (typeof body.website === 'string' && body.website.trim() !== '') return json(202, { sent: true });

  if (!await redeemCaptcha(body.captchaToken, body.captchaAnswer)) {
    return problem(400, 'the answer to the sum was wrong or has expired — try the new one');
  }

  const checked = validateMembershipForm(body);
  if ('error' in checked) return problem(400, checked.error);

  const outcome = await submitApplication(checked.form, req.ip, baseUrl());
  if (outcome === 'rate-limited') return problem(429, 'too many forms from here — please try again in an hour');
  return json(202, { sent: true });
}

export async function verify(req: HttpRequest): Promise<HttpResponseInit> {
  const body = (await req.json().catch(() => null)) as { token?: unknown } | null;
  const token = typeof body?.token === 'string' ? body.token : '';
  const outcome = await verifyApplication(token);
  if (outcome === 'invalid') return problem(400, 'that link has expired or was already used');
  return json(200, { status: outcome });
}

export async function getPlayerApplication(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const application = await applicationForPlayer(req.params.id ?? '');
  if (!application) return problem(404, 'no membership form on file for this member');
  return json(200, application, { 'Cache-Control': 'no-store' });
}

route('GET', 'membership/form', getForm);
route('POST', 'membership/apply', apply);
route('POST', 'membership/verify', verify);
route('GET', 'manage/players/:id/membership', getPlayerApplication);
