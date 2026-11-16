import { describe, it, expect, vi, beforeEach } from 'vitest';

const { tokenCreate, tokenItem, tokenUpsert, playersItem, indexItem } = vi.hoisted(() => ({
  tokenCreate: vi.fn(),
  tokenItem: vi.fn(),
  tokenUpsert: vi.fn(),
  playersItem: vi.fn(),
  indexItem: vi.fn(),
}));

vi.mock('../../src/infra/cosmos.js', () => ({
  containers: {
    authTokens: { items: { create: tokenCreate, upsert: tokenUpsert }, item: tokenItem },
    players: { item: playersItem },
    emailIndex: { item: indexItem },
  },
}));
const { sendNow, queueEmail } = vi.hoisted(() => ({ sendNow: vi.fn(), queueEmail: vi.fn() }));
vi.mock('../../src/infra/email.js', () => ({ sendNow, queueEmail }));

import { issueMagicLink, consumeMagicLink } from '../../src/services/playerService.js';

const APPROVED = { id: 'p_1', email: 'a@example.com', status: 'APPROVED' };

function indexHit(playerId: string | null) {
  indexItem.mockReturnValue({
    read: async () => ({ resource: playerId ? { playerId } : undefined }),
  });
}

describe('issueMagicLink', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    tokenItem.mockReturnValue({ read: async () => ({ resource: undefined }), delete: vi.fn() });
    tokenUpsert.mockResolvedValue({});
    tokenCreate.mockResolvedValue({});
  });

  it('sends a link to an approved player', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });

    await issueMagicLink('a@example.com', 'https://club.example');

    expect(sendNow).toHaveBeenCalledWith('a@example.com', 'MAGIC_LINK',
      expect.objectContaining({ url: expect.stringContaining('https://club.example/api/auth/callback?token=') }));
  });

  it('sends a link to a PENDING player, who may sign in but not book', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: { ...APPROVED, status: 'PENDING' } }) });
    await issueMagicLink('a@example.com', 'https://club.example');
    expect(sendNow).toHaveBeenCalled();
  });

  it('sends nothing for an unknown address', async () => {
    indexHit(null);
    await issueMagicLink('nobody@example.com', 'https://club.example');
    expect(sendNow).not.toHaveBeenCalled();
  });

  it('sends nothing for a REJECTED or DEACTIVATED player', async () => {
    for (const status of ['REJECTED', 'DEACTIVATED']) {
      vi.resetAllMocks();
      tokenItem.mockReturnValue({ read: async () => ({ resource: undefined }), delete: vi.fn() });
      tokenUpsert.mockResolvedValue({});
      indexHit('p_1');
      playersItem.mockReturnValue({ read: async () => ({ resource: { ...APPROVED, status } }) });
      await issueMagicLink('a@example.com', 'https://club.example');
      expect(sendNow).not.toHaveBeenCalled();
    }
  });

  it('stores only the hash of the token, never the token itself', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });

    await issueMagicLink('a@example.com', 'https://club.example');

    const stored = tokenCreate.mock.calls[0]![0] as { id: string; ttl: number };
    const sentUrl = sendNow.mock.calls[0]![2].url as string;
    const rawToken = new URL(sentUrl).searchParams.get('token')!;
    expect(stored.id).not.toBe(rawToken);
    expect(stored.id).toHaveLength(64); // sha256 hex
    expect(stored.ttl).toBe(900);
  });

  it('refuses a sixth link request in the same hour', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });
    tokenItem.mockReturnValue({ read: async () => ({ resource: { count: 5 } }), delete: vi.fn() });

    await issueMagicLink('a@example.com', 'https://club.example');

    expect(sendNow).not.toHaveBeenCalled();
  });

  it('falls back to the outbox instead of throwing when sendNow fails', async () => {
    indexHit('p_1');
    playersItem.mockReturnValue({ read: async () => ({ resource: APPROVED }) });
    sendNow.mockRejectedValue(new Error('brevo down'));

    await expect(issueMagicLink('a@example.com', 'https://club.example')).resolves.toBeUndefined();

    expect(queueEmail).toHaveBeenCalledWith('a@example.com', 'MAGIC_LINK', expect.anything());
  });
});

describe('consumeMagicLink', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns the player id and deletes the token', async () => {
    const del = vi.fn().mockResolvedValue({});
    tokenItem.mockReturnValue({ read: async () => ({ resource: { playerId: 'p_1' } }), delete: del });

    expect(await consumeMagicLink('raw-token')).toBe('p_1');
    expect(del).toHaveBeenCalled();
  });

  it('returns null for an unknown, expired or already-used token', async () => {
    tokenItem.mockReturnValue({ read: async () => ({ resource: undefined }), delete: vi.fn() });
    expect(await consumeMagicLink('raw-token')).toBeNull();
  });
});
