import { requireAdmin } from '../infra/auth.js';
import { json, problem, route, type HttpRequest, type HttpResponseInit } from '../infra/http.js';
import { bookingRulesUpdated, loadBookingRules, saveBookingRules } from '../infra/settings.js';
import {
  DEFAULT_BOOKING_RULES, MAX_CLOSE_HOURS, MAX_WINDOW_DAYS, MIN_WINDOW_DAYS,
  memberHorizon, releaseOnOrBefore, validateBookingRules, type BookingRules,
} from '../domain/bookingRules.js';
import { addDays } from '../domain/week.js';

/** What the rules mean right now — so the admin sees the effect before and after saving. */
function preview(rules: BookingRules, now: Date) {
  const last = releaseOnOrBefore(now, rules);
  const next = releaseOnOrBefore(new Date(Date.parse(`${addDays(last.day, 7)}T12:00:00Z`)), rules);
  return {
    lastRelease: last.at.toISOString(),
    nextRelease: next.at.toISOString(),
    // Members can see, and in places already book, slots up to here.
    membersSeeUntil: memberHorizon(now, rules).toISOString(),
  };
}

export async function getBookingSettings(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const rules = await loadBookingRules();
  return json(200, {
    rules,
    defaults: DEFAULT_BOOKING_RULES,
    limits: { minWindowDays: MIN_WINDOW_DAYS, maxWindowDays: MAX_WINDOW_DAYS, maxCloseHours: MAX_CLOSE_HOURS },
    ...(await bookingRulesUpdated()),
    preview: preview(rules, new Date()),
  });
}

/**
 * Save the club's booking rules. They apply at once to every slot that has
 * not been settled: a later close time can put an open slot inside its
 * cutoff, and the next run of the cutoff job then settles it.
 */
export async function saveBookingSettings(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return problem(400, 'nothing to save');

  const checked = validateBookingRules(body, await loadBookingRules());
  if ('error' in checked) return problem(400, checked.error);
  await saveBookingRules(checked.rules, auth.player.id);
  return json(200, { rules: checked.rules, preview: preview(checked.rules, new Date()) });
}

route('GET', 'manage/settings/booking', getBookingSettings);
route('POST', 'manage/settings/booking', saveBookingSettings);
