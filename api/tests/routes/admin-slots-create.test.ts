import { describe, it, expect, vi, beforeEach } from 'vitest';

const { venuesItemMock, slotsItemsCreateMock } = vi.hoisted(() => ({
  venuesItemMock: vi.fn(),
  slotsItemsCreateMock: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    venues: { item: venuesItemMock },
    slots: { items: { create: slotsItemsCreateMock } },
  },
}));

const { requireAdminMock } = vi.hoisted(() => ({ requireAdminMock: vi.fn() }));
vi.mock('../../src/infra/auth.js', () => ({ requireAdmin: requireAdminMock }));

import { createSlot } from '../../src/routes/admin-slots.js';
import type { HttpRequest } from '@azure/functions';
import type { PlayerDoc, VenueDoc } from '../../src/domain/types.js';

const adminPlayer: PlayerDoc = {
  id: 'admin-1', email: 'admin@example.com', name: 'Admin', rank: null, categoryId: null,
  status: 'APPROVED', isAdmin: true, createdAt: '2026-01-01T00:00:00.000Z',
};

const venue: VenueDoc = { id: 'v1', name: 'The Venue', defaultCourtCount: 3 };

function req(body: Record<string, unknown>): HttpRequest {
  return { json: async () => body } as unknown as HttpRequest;
}

function createdId(): string {
  const call = slotsItemsCreateMock.mock.calls[0];
  return (call![0] as { id: string }).id;
}

describe('createSlot (route handler, mocked Cosmos + auth)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireAdminMock.mockResolvedValue({ player: adminPlayer });
    venuesItemMock.mockReturnValue({ read: vi.fn().mockResolvedValue({ resource: venue }) });
    slotsItemsCreateMock.mockResolvedValue({});
  });

  it('derives the same slot id from two ISO strings naming the same instant with different offsets', async () => {
    const res1 = await createSlot(req({
      venueId: 'v1', startsAt: '2026-09-08T18:00:00Z', endsAt: '2026-09-08T20:00:00Z',
    }));
    expect(res1.status).toBe(201);
    const idFromZ = createdId();

    slotsItemsCreateMock.mockClear();
    const res2 = await createSlot(req({
      venueId: 'v1', startsAt: '2026-09-08T19:00:00+01:00', endsAt: '2026-09-08T21:00:00+01:00',
    }));
    expect(res2.status).toBe(201);
    const idFromOffset = createdId();

    // Same instant, different offset notation: the 409 duplicate guard three
    // lines below the id computation only works if these collide.
    expect(idFromOffset).toBe(idFromZ);
  });

  it('never puts a raw path-unsafe character from the request into the slot id', async () => {
    // Date() happily parses US-style slash dates as a valid instant; the id
    // must come from the parsed Date, not this raw string, or "/" ends up in
    // a Cosmos document id (which is illegal).
    const res = await createSlot(req({
      venueId: 'v1', startsAt: '09/08/2026', endsAt: '09/09/2026',
    }));
    expect(res.status).toBe(201);

    const id = createdId();
    expect(id).not.toContain('/');
    expect(id).not.toContain('\\');
    expect(id).not.toContain('#');
    expect(id).not.toContain('?');
  });

  it('stores free when asked, and false otherwise', async () => {
    const base = { venueId: 'v1', startsAt: '2026-10-01T18:00:00.000Z', endsAt: '2026-10-01T20:00:00.000Z' };
    await createSlot(req({ ...base, free: true }));
    await createSlot(req(base));
    expect(slotsItemsCreateMock.mock.calls.map((c) => (c[0] as { free: boolean }).free)).toEqual([true, false]);
  });

  it('refuses a free that is not true or false', async () => {
    const res = await createSlot(req({
      venueId: 'v1', startsAt: '2026-10-01T18:00:00.000Z', endsAt: '2026-10-01T20:00:00.000Z', free: 'yes',
    }));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: 'free must be true or false' });
  });
});
