export type TemplateId =
  | 'MAGIC_LINK' | 'REGISTRATION_RECEIVED' | 'REGISTRATION_PENDING'
  | 'REGISTRATION_APPROVED' | 'REGISTRATION_REJECTED' | 'BOOKING_ACK'
  | 'SLOT_ALLOCATED' | 'SLOT_ALLOCATED_WAITLISTED' | 'WAITLIST_PROMOTED' | 'COURT_CHANGED'
  | 'WITHDRAWAL_CONFIRMED' | 'REMOVED_BY_ADMIN' | 'COURTS_RELEASED'
  | 'SLOT_UNDER_STRENGTH' | 'SLOT_CANCELLED' | 'SLOT_UPDATED'
  | 'MEMBERSHIP_VERIFY' | 'MEMBERSHIP_ALREADY_REGISTERED' | 'MEMBERSHIP_THANKS' | 'MEMBERSHIP_ADMIN_NOTICE';

type Payload = Record<string, unknown>;

const str = (p: Payload, k: string): string => String(p[k] ?? '');
const num = (p: Payload, k: string): number => Number(p[k] ?? 0);
const list = (p: Payload, k: string): string[] => (Array.isArray(p[k]) ? (p[k] as string[]) : []);

/** "Tuesday 8 September, 7:00 pm" in the club's timezone. */
function when(iso: string): string {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'long', day: 'numeric', month: 'long',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
}

/** "9:00 pm" in the club's timezone. */
function clock(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
}

/** "24 hours before", from the club's setting at the time of booking (24 if absent). */
function closesWhen(p: Payload): string {
  const hours = p.closeHours === undefined ? 24 : num(p, 'closeHours');
  if (hours === 0) return 'at';
  return `${hours} hour${hours === 1 ? '' : 's'} before`;
}

function ordinal(n: number): string {
  const rest = n % 100;
  if (rest >= 11 && rest <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

function session(p: Payload): string {
  return `${str(p, 'venueName')}, ${when(str(p, 'startsAt'))}`;
}

export function render(template: TemplateId, payload: Payload): { subject: string; text: string } {
  switch (template) {
    case 'MAGIC_LINK':
      return {
        subject: 'Your sign-in link',
        text: `Sign in to court booking:\n\n${str(payload, 'url')}\n\n`
          + 'This link works once and expires in 15 minutes. '
          + 'If you did not ask to sign in, ignore this email.',
      };

    case 'MEMBERSHIP_VERIFY':
      return {
        subject: 'Confirm your email to complete your membership form',
        text: `Hello ${str(payload, 'name')},\n\n`
          + 'Thank you for applying to join the club. To confirm this is your email '
          + 'address and send your form to the club admin team, open this link:\n\n'
          + `${str(payload, 'url')}\n\n`
          + 'The link works once and expires in 24 hours. If you did not fill in a '
          + 'membership form, ignore this email and nothing will be kept.',
      };

    case 'MEMBERSHIP_ALREADY_REGISTERED':
      return {
        subject: 'You are already registered with the club',
        text: `Hello ${str(payload, 'name')},\n\n`
          + 'Someone (probably you) just filled in a membership form with this email '
          + 'address, but it is already registered with the club, so nothing new was created.\n\n'
          + 'If you have any questions, reply to the club at titansmanchester@gmail.com. '
          + 'If this was not you, you can ignore this email.',
      };

    // Wording comes from api/templates/membership-thanks.txt, filled in when
    // the email is queued, so the club can change it without a code change.
    case 'MEMBERSHIP_THANKS':
      return { subject: str(payload, 'subject'), text: str(payload, 'text') };

    case 'MEMBERSHIP_ADMIN_NOTICE':
      return {
        subject: `New membership form: ${str(payload, 'name')}`,
        text: `${str(payload, 'name')} (${str(payload, 'email')}) has sent a membership form `
          + 'and confirmed their email address.\n\n'
          + 'They are listed as Deactivated in Admin → Players, where the Membership form tab shows '
          + 'everything they filled in. To accept them, open them and choose Reactivate with a rank and category.',
      };

    case 'REGISTRATION_RECEIVED':
      return {
        subject: 'Registration received',
        text: `Thanks ${str(payload, 'name')} — your registration is with the club admin. `
          + 'You will get an email once it is approved, and you can book from then on.',
      };

    case 'REGISTRATION_PENDING':
      return {
        subject: `New registration: ${str(payload, 'name')}`,
        text: `${str(payload, 'name')} has registered. `
          + 'Approve them in the admin console and set their rank and category.',
      };

    case 'REGISTRATION_APPROVED':
      return {
        subject: 'You can now book courts',
        text: `You are approved. Your rank is ${num(payload, 'rank')} `
          + `(${str(payload, 'category')}). Sign in and book a slot.`,
      };

    case 'REGISTRATION_REJECTED':
      return {
        subject: 'Registration not approved',
        text: 'The club admin did not approve your registration. '
          + 'Contact them directly if you think this is a mistake.',
      };

    case 'BOOKING_ACK': {
      const confirmed = str(payload, 'status') === 'CONFIRMED';
      const byAdmin = payload.byAdmin === true ? 'A club admin made this booking for you. ' : '';
      // An admin can add someone after bookings have closed, when there is no
      // "when bookings close" left to promise — so the sentence is dropped
      // rather than reworded into a claim about which email comes next.
      const courtLater = payload.bookingsClosed === true
        ? ''
        : ` Your court will be emailed when bookings close, ${closesWhen(payload)} `
          + 'the start. You can see the provisional courts in the app before then.';
      return {
        subject: `Booking ${confirmed ? 'confirmed' : 'received'}: ${session(payload)}`,
        text: byAdmin + (confirmed
          ? `You are booked for ${session(payload)}.${courtLater}`
          : `${session(payload)} is full, so you are on the waiting list — `
            + `currently ${ordinal(num(payload, 'position'))} in line. `
            + 'If a place opens, it goes to whoever is the closest match in rank '
            + 'for the court with the free seat, so your position can change.'),
      };
    }

    case 'SLOT_ALLOCATED': {
      const mates = list(payload, 'courtMates');
      return {
        subject: `Your court for ${session(payload)}`,
        text: `${session(payload)}\n\nCourt ${num(payload, 'court')}\n\n`
          + (mates.length > 0
            ? `Playing with:\n${mates.map((m) => `  - ${m}`).join('\n')}`
            : 'You are the only player on this court so far.'),
      };
    }

    case 'SLOT_ALLOCATED_WAITLISTED':
      // Spec section 9 / D5: waitlisted players get their position when the
      // slot allocates, worded exactly as BOOKING_ACK's waitlist branch —
      // informational, never a promise of a place.
      return {
        subject: `Waiting list update for ${session(payload)}`,
        text: `${session(payload)} has been allocated and is full. `
          + `You are currently ${ordinal(num(payload, 'position'))} in line. `
          + 'If a place opens, it goes to whoever is the closest match in rank '
          + 'for the court with the free seat, so your position can change.',
      };

    case 'WAITLIST_PROMOTED':
      return {
        subject: `A place opened up: ${session(payload)}`,
        text: `You are off the waiting list and confirmed for ${session(payload)} `
          + `on court ${num(payload, 'court')}.`,
      };

    case 'COURT_CHANGED':
      return {
        subject: `Court change for ${session(payload)}`,
        text: `Your court for ${session(payload)} has changed to court ${num(payload, 'court')}.`,
      };

    case 'WITHDRAWAL_CONFIRMED':
      return {
        subject: `Withdrawn from ${session(payload)}`,
        text: `You are no longer booked for ${session(payload)}.`,
      };

    case 'REMOVED_BY_ADMIN':
      return {
        subject: `Removed from ${session(payload)}`,
        text: `The club admin has removed you from ${session(payload)}. `
          + 'Contact them if you were not expecting this.',
      };

    case 'COURTS_RELEASED':
      return {
        subject: `Release ${num(payload, 'released')} court(s): ${session(payload)}`,
        text: `${session(payload)} did not fill. `
          + `${num(payload, 'released')} court(s) are not needed and `
          + `${num(payload, 'remaining')} will be used. `
          + 'Please release the unused courts with the venue.',
      };

    case 'SLOT_UNDER_STRENGTH':
      return {
        subject: `Too few players: ${session(payload)}`,
        text: `${session(payload)} has only ${num(payload, 'confirmed')} confirmed, `
          + `below the minimum of ${num(payload, 'minPerCourt')} for a court. `
          + 'Cancel it or choose to play anyway in the admin console.',
      };

    case 'SLOT_UPDATED': {
      const moved = str(payload, 'previousVenueName') !== str(payload, 'venueName')
        || str(payload, 'previousStartsAt') !== str(payload, 'startsAt');
      return {
        subject: `Session changed: ${session(payload)}`,
        text: `A session you are booked on has changed. It is now at ${session(payload)}`
          + (str(payload, 'endsAt') ? `, finishing at ${clock(str(payload, 'endsAt'))}` : '')
          + '.'
          + (moved ? `\n\nIt was at ${str(payload, 'previousVenueName')}, ${when(str(payload, 'previousStartsAt'))}.` : '')
          + '\n\nYour booking stands. If you can no longer make it, withdraw in the app.',
      };
    }

    case 'SLOT_CANCELLED':
      return {
        subject: `Cancelled: ${session(payload)}`,
        text: `${session(payload)} is cancelled. ${str(payload, 'reason')}`.trim(),
      };
  }
}
