import { describe, it, expect, vi, beforeEach } from 'vitest';

const { emailIndexCreate, emailIndexItem, playersCreate, playersQuery, playersItem } = vi.hoisted(() => ({
  emailIndexCreate: vi.fn(),
  emailIndexItem: vi.fn(),
  playersCreate: vi.fn(),
  playersQuery: vi.fn(),
  playersItem: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    emailIndex: { items: { create: emailIndexCreate }, item: emailIndexItem },
    players: { items: { create: playersCreate, query: playersQuery }, item: playersItem },
  },
}));
const { queueEmail } = vi.hoisted(() => ({ queueEmail: vi.fn() }));
vi.mock('../../src/infra/email.js', () => ({ queueEmail, sendNow: vi.fn() }));

import { registerPlayer } from '../../src/services/playerService.js';

describe('registerPlayer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.ADMIN_EMAILS = 'boss@club.example';
    playersQuery.mockReturnValue({ fetchAll: async () => ({ resources: [] }) });
  });

  it('claims the email index before creating the player', async () => {
    const order: string[] = [];
    emailIndexCreate.mockImplementation(async () => { order.push('index'); });
    playersCreate.mockImplementation(async () => { order.push('player'); });

    await registerPlayer({ name: 'Asha', email: 'Asha@Example.com' });

    expect(order).toEqual(['index', 'player']);
  });

  it('lowercases the email in both documents', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});

    await registerPlayer({ name: 'Asha', email: 'Asha@Example.COM' });

    expect(emailIndexCreate).toHaveBeenCalledWith(expect.objectContaining({ id: 'asha@example.com' }));
    expect(playersCreate).toHaveBeenCalledWith(expect.objectContaining({ email: 'asha@example.com' }));
  });

  it('rejects a duplicate registration without creating a player, when the existing player is still there', async () => {
    emailIndexCreate.mockRejectedValue(Object.assign(new Error('conflict'), { code: 409 }));
    emailIndexItem.mockReturnValue({
      read: vi.fn().mockResolvedValue({ resource: { id: 'a@x', email: 'a@x', playerId: 'p_existing', _etag: 'e1' } }),
    });
    playersItem.mockReturnValue({ read: vi.fn().mockResolvedValue({ resource: { id: 'p_existing' } }) });

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(result).toEqual({ error: 'that email address is already registered' });
    expect(playersCreate).not.toHaveBeenCalled();
  });

  it('self-heals a stranded email index whose player was never created, rather than locking the address out forever', async () => {
    // The 409 shows the address is "claimed", but the player document behind
    // it does not exist — the previous registration died mid-way (or its
    // compensating delete also failed). This request should take the row
    // over via an If-Match replace and proceed exactly as a fresh registration.
    emailIndexCreate.mockRejectedValue(Object.assign(new Error('conflict'), { code: 409 }));
    const replace = vi.fn().mockResolvedValue({});
    emailIndexItem.mockReturnValue({
      read: vi.fn().mockResolvedValue({
        resource: { id: 'asha@example.com', email: 'asha@example.com', playerId: 'p_dead', _etag: 'stale-etag' },
      }),
      replace,
    });
    playersItem.mockReturnValue({ read: vi.fn().mockResolvedValue({ resource: undefined }) });
    playersCreate.mockResolvedValue({});

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect('error' in result).toBe(false);
    expect(replace).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'asha@example.com' }),
      expect.objectContaining({ accessCondition: { type: 'IfMatch', condition: 'stale-etag' } }),
    );
    // The replaced row's playerId must match the newly created player's id.
    const [replacedDoc] = replace.mock.calls[0]!;
    expect(playersCreate).toHaveBeenCalledWith(expect.objectContaining({ id: (replacedDoc as { playerId: string }).playerId }));
  });

  it('does NOT take over a row another registration claimed moments ago, even though its player is not created yet', async () => {
    // The interleaving the takeover has to survive (M1 defect 2). R1 claims the
    // row for p_r1 and then stalls between claimEmailIndex and players.create —
    // a Cosmos 429 with SDK backoff is enough. R2 gets the 409, reads the row,
    // finds NO player behind it, and its If-Match replace would SUCCEED, because
    // the etag is still current: nothing 412s. Both would then create players,
    // leaving two PENDING documents on one address and one of them permanently
    // unreachable through the index — the exact lockout M1 exists to remove.
    // The claim's age, not just the absence of a player, has to gate the takeover.
    emailIndexCreate.mockRejectedValue(Object.assign(new Error('conflict'), { code: 409 }));
    const replace = vi.fn().mockResolvedValue({});
    emailIndexItem.mockReturnValue({
      read: vi.fn().mockResolvedValue({
        resource: {
          id: 'asha@example.com', email: 'asha@example.com', playerId: 'p_r1', _etag: 'e1',
          claimedAt: new Date().toISOString(), // claimed just now, still in flight
        },
      }),
      replace,
    });
    playersItem.mockReturnValue({ read: vi.fn().mockResolvedValue({ resource: undefined }) });

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(result).toEqual({ error: 'that email address is already registered' });
    expect(replace).not.toHaveBeenCalled();
    expect(playersCreate).not.toHaveBeenCalled();
  });

  it('does take over a row whose claim is older than the grace period and still has no player', async () => {
    emailIndexCreate.mockRejectedValue(Object.assign(new Error('conflict'), { code: 409 }));
    const replace = vi.fn().mockResolvedValue({});
    emailIndexItem.mockReturnValue({
      read: vi.fn().mockResolvedValue({
        resource: {
          id: 'asha@example.com', email: 'asha@example.com', playerId: 'p_dead', _etag: 'e1',
          claimedAt: new Date(Date.now() - 10 * 60_000).toISOString(), // ten minutes ago
        },
      }),
      replace,
    });
    playersItem.mockReturnValue({ read: vi.fn().mockResolvedValue({ resource: undefined }) });
    playersCreate.mockResolvedValue({});

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect('error' in result).toBe(false);
    expect(replace).toHaveBeenCalledOnce();
    expect(playersCreate).toHaveBeenCalledOnce();
  });

  it('stamps claimedAt on a fresh claim, so a later registration can tell how old it is', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});

    await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    const [doc] = emailIndexCreate.mock.calls[0]! as [{ claimedAt?: string }];
    expect(typeof doc.claimedAt).toBe('string');
    expect(Number.isNaN(Date.parse(doc.claimedAt!))).toBe(false);
  });

  it('retries the takeover when it loses an If-Match race for a stranded row, and rejects once the winner has a real player', async () => {
    // Two registrations both see the stranded row with no player behind it.
    // This one loses the If-Match replace (412); on retry it re-reads the row
    // and finds the winner's player now exists, so it must reject cleanly
    // rather than clobbering the winner's registration.
    emailIndexCreate.mockRejectedValue(Object.assign(new Error('conflict'), { code: 409 }));
    const read = vi.fn()
      .mockResolvedValueOnce({ resource: { id: 'a@x', email: 'a@x', playerId: 'p_dead', _etag: 'etag-1' } })
      .mockResolvedValueOnce({ resource: { id: 'a@x', email: 'a@x', playerId: 'p_winner', _etag: 'etag-2' } });
    const replace = vi.fn().mockRejectedValue(Object.assign(new Error('precondition failed'), { code: 412 }));
    emailIndexItem.mockReturnValue({ read, replace });
    playersItem
      .mockReturnValueOnce({ read: vi.fn().mockResolvedValue({ resource: undefined }) }) // p_dead: gone
      .mockReturnValueOnce({ read: vi.fn().mockResolvedValue({ resource: { id: 'p_winner' } }) }); // p_winner: real

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(result).toEqual({ error: 'that email address is already registered' });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(playersCreate).not.toHaveBeenCalled();
  });

  it('releases the claimed index when creating the player fails', async () => {
    const del = vi.fn().mockResolvedValue({});
    emailIndexCreate.mockResolvedValue({});
    // The read is forced by the compensating delete now being conditional: it
    // only removes a row that still points at the player it was compensating
    // for. Here it does, so the release goes ahead exactly as before.
    emailIndexItem.mockReturnValue({
      read: vi.fn().mockImplementation(async () => ({
        resource: {
          id: 'asha@example.com', email: 'asha@example.com',
          playerId: (playersCreate.mock.calls[0]![0] as { id: string }).id,
          _etag: 'e1',
        },
      })),
      delete: del,
    });
    playersCreate.mockRejectedValue(new Error('cosmos down'));

    await expect(registerPlayer({ name: 'Asha', email: 'asha@example.com' })).rejects.toThrow('cosmos down');
    expect(del).toHaveBeenCalled();
  });

  it('does not delete an index row that a third registration has since claimed', async () => {
    // With takeover in play the row under `email` may no longer be ours by the
    // time our own players.create fails. An unconditional delete would destroy
    // that third registration's live claim.
    const del = vi.fn().mockResolvedValue({});
    emailIndexCreate.mockResolvedValue({});
    emailIndexItem.mockReturnValue({
      read: vi.fn().mockResolvedValue({
        resource: {
          id: 'asha@example.com', email: 'asha@example.com', playerId: 'p_somebody_else', _etag: 'e9',
          claimedAt: new Date().toISOString(),
        },
      }),
      delete: del,
    });
    playersCreate.mockRejectedValue(new Error('cosmos down'));

    await expect(registerPlayer({ name: 'Asha', email: 'asha@example.com' })).rejects.toThrow('cosmos down');
    expect(del).not.toHaveBeenCalled();
  });

  it('creates a PENDING player with no rank', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});

    const result = await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(result).toMatchObject({ player: { status: 'PENDING', rank: null, isAdmin: false } });
  });

  it('auto-approves a bootstrap admin address', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});

    const result = await registerPlayer({ name: 'Boss', email: 'boss@club.example' });

    expect(result).toMatchObject({ player: { status: 'APPROVED', isAdmin: true } });
  });

  it('queues an admin notification and a player acknowledgement', async () => {
    emailIndexCreate.mockResolvedValue({});
    playersCreate.mockResolvedValue({});
    playersQuery.mockReturnValue({ fetchAll: async () => ({ resources: [{ email: 'admin@club.example' }] }) });

    await registerPlayer({ name: 'Asha', email: 'asha@example.com' });

    expect(queueEmail).toHaveBeenCalledWith('asha@example.com', 'REGISTRATION_RECEIVED', expect.anything());
    expect(queueEmail).toHaveBeenCalledWith('admin@club.example', 'REGISTRATION_PENDING', expect.anything());
  });
});
