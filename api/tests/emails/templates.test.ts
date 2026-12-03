import { describe, it, expect } from 'vitest';
import { render } from '../../src/emails/templates.js';

describe('render', () => {
  it('renders a magic link with the sign-in URL', () => {
    const { subject, text } = render('MAGIC_LINK', {
      url: 'https://club.example/api/auth/callback?token=abc',
    });
    expect(subject).toBe('Your sign-in link');
    expect(text).toContain('https://club.example/api/auth/callback?token=abc');
    expect(text).toContain('15 minutes');
  });

  it('names the court and the players on it when a slot is allocated', () => {
    const { subject, text } = render('SLOT_ALLOCATED', {
      venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z',
      court: 2,
      courtMates: ['Ben Rao (rank 12)', 'Cy Lin (rank 15)'],
    });
    expect(subject).toContain('Venue A');
    expect(text).toContain('Court 2');
    expect(text).toContain('Ben Rao (rank 12)');
  });

  it('words a waitlist position as informational, never as a promise', () => {
    const { text } = render('BOOKING_ACK', {
      venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z',
      status: 'WAITLISTED',
      position: 3,
    });
    expect(text).toContain('currently 3rd in line');
    expect(text).toContain('closest match in rank');
    // Spec D5: must never imply the queue decides.
    expect(text).not.toMatch(/you are next/i);
    expect(text).not.toMatch(/next in line/i);
  });

  it('tells a player an admin made the booking, whichever way it landed', () => {
    const base = { venueName: 'Venue A', startsAt: '2026-09-08T18:00:00.000Z', position: 1 };
    expect(render('BOOKING_ACK', { ...base, status: 'CONFIRMED', byAdmin: true }).text).toMatch(/club admin/i);
    expect(render('BOOKING_ACK', { ...base, status: 'WAITLISTED', byAdmin: true }).text).toMatch(/club admin/i);
    expect(render('BOOKING_ACK', { ...base, status: 'CONFIRMED' }).text).not.toMatch(/admin/i);
  });

  it('does not promise a court email at the cutoff once bookings have already closed', () => {
    const base = {
      venueName: 'Venue A', startsAt: '2026-09-08T18:00:00.000Z', status: 'CONFIRMED', position: 0, byAdmin: true,
    };
    expect(render('BOOKING_ACK', base).text).toContain('when bookings close');
    expect(render('BOOKING_ACK', { ...base, bookingsClosed: true }).text).not.toContain('when bookings close');
  });

  it('tells a waitlisted player their position when the slot allocates, in the same voice as BOOKING_ACK (I3)', () => {
    const { subject, text } = render('SLOT_ALLOCATED_WAITLISTED', {
      venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z',
      position: 3,
    });
    expect(subject).toContain('Venue A');
    expect(text).toContain('currently 3rd in line');
    expect(text).toContain('closest match in rank');
    // Spec D5: must never imply the queue decides.
    expect(text).not.toMatch(/you are next/i);
    expect(text).not.toMatch(/next in line/i);
  });

  it('tells the admin to release the venue booking when courts are dropped', () => {
    const { subject, text } = render('COURTS_RELEASED', {
      venueName: 'Venue A',
      startsAt: '2026-09-08T18:00:00.000Z',
      released: 2,
      remaining: 1,
    });
    expect(subject).toContain('court');
    expect(text).toContain('2 court');
    expect(text).toContain('release');
  });

  it('renders every template id without throwing', () => {
    const ids = [
      'MAGIC_LINK', 'REGISTRATION_RECEIVED', 'REGISTRATION_PENDING',
      'REGISTRATION_APPROVED', 'REGISTRATION_REJECTED', 'BOOKING_ACK',
      'SLOT_ALLOCATED', 'SLOT_ALLOCATED_WAITLISTED', 'WAITLIST_PROMOTED', 'COURT_CHANGED',
      'WITHDRAWAL_CONFIRMED', 'REMOVED_BY_ADMIN', 'COURTS_RELEASED',
      'SLOT_UNDER_STRENGTH', 'SLOT_CANCELLED', 'SLOT_UPDATED',
      'MEMBERSHIP_VERIFY', 'MEMBERSHIP_ALREADY_REGISTERED', 'MEMBERSHIP_THANKS', 'MEMBERSHIP_ADMIN_NOTICE',
    ] as const;
    for (const id of ids) {
      const out = render(id, {
        url: 'https://x', venueName: 'V', startsAt: '2026-09-08T18:00:00.000Z',
        court: 1, courtMates: [], status: 'CONFIRMED', position: 1,
        released: 1, remaining: 1, name: 'A', confirmed: 3, minPerCourt: 4, reason: 'test',
        subject: 'S', text: 'T', email: 'a@example.com',
      });
      expect(out.subject.length).toBeGreaterThan(0);
      expect(out.text.length).toBeGreaterThan(0);
    }
  });
});
