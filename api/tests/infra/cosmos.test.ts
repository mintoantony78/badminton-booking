import { describe, it, expect, vi } from 'vitest';
import { withEtagRetry, ConflictExhausted, readItem, replaceWithEtag } from '../../src/infra/cosmos.js';
import type { Container } from '@azure/cosmos';

interface Doc { id: string; n: number; _etag?: string }

describe('withEtagRetry', () => {
  it('writes once when there is no contention', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn().mockResolvedValue(undefined);

    const result = await withEtagRetry<Doc>(read, (d) => ({ ...d, n: d.n + 1 }), write);

    expect(result).toEqual({ doc: { id: 'a', n: 2, _etag: 'e1' } });
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ n: 2 }), 'e1');
  });

  it('re-reads and re-applies the mutation after a 412', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ doc: { id: 'a', n: 1, _etag: 'e1' } })
      .mockResolvedValueOnce({ doc: { id: 'a', n: 5, _etag: 'e2' } });
    const write = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('precondition'), { code: 412 }))
      .mockResolvedValueOnce(undefined);

    const result = await withEtagRetry<Doc>(read, (d) => ({ ...d, n: d.n + 1 }), write);

    // The second attempt built on the RE-READ value (5), not the stale one.
    expect(result).toEqual({ doc: { id: 'a', n: 6, _etag: 'e2' } });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('gives up after five attempts', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn().mockRejectedValue(Object.assign(new Error('precondition'), { code: 412 }));

    await expect(withEtagRetry<Doc>(read, (d) => d, write)).rejects.toBeInstanceOf(ConflictExhausted);
    expect(write).toHaveBeenCalledTimes(5);
  });

  it('returns the mutation error without writing', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn();

    const result = await withEtagRetry<Doc>(read, () => ({ error: 'not allowed' }), write);

    expect(result).toEqual({ error: 'not allowed' });
    expect(write).not.toHaveBeenCalled();
  });

  it('returns null-document as an error rather than throwing', async () => {
    const read = vi.fn().mockResolvedValue(null);
    const result = await withEtagRetry<Doc>(read, (d) => d, vi.fn());
    expect(result).toEqual({ error: 'not found' });
  });

  it('rethrows errors that are not 412', async () => {
    const read = vi.fn().mockResolvedValue({ doc: { id: 'a', n: 1, _etag: 'e1' } });
    const write = vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { code: 500 }));
    await expect(withEtagRetry<Doc>(read, (d) => d, write)).rejects.toThrow('boom');
  });
});

describe('readItem', () => {
  const containerReading = (read: () => Promise<unknown>) =>
    ({ item: vi.fn().mockReturnValue({ read }) }) as unknown as Container;

  it('returns the document, or null when there is none', async () => {
    expect(await readItem(containerReading(async () => ({ resource: { id: 'a' } })), 'a', 'a')).toEqual({ id: 'a' });
    expect(await readItem(containerReading(async () => ({ resource: undefined })), 'a', 'a')).toBeNull();
    expect(await readItem(containerReading(async () => { throw { code: 404 }; }), 'a', 'a')).toBeNull();
  });

  it('rethrows anything other than a 404', async () => {
    await expect(readItem(containerReading(async () => { throw { code: 503 }; }), 'a', 'a'))
      .rejects.toEqual({ code: 503 });
  });
});

describe('replaceWithEtag', () => {
  it('replaces the item in its partition under If-Match on the etag it was given', async () => {
    const replace = vi.fn().mockResolvedValue({});
    const item = vi.fn().mockReturnValue({ replace });
    const doc = { id: 'l1', playerId: 'bo' };

    await replaceWithEtag({ item } as unknown as Container, doc, 'bo', 'etag-7');

    expect(item).toHaveBeenCalledWith('l1', 'bo');
    expect(replace).toHaveBeenCalledWith(doc, { accessCondition: { type: 'IfMatch', condition: 'etag-7' } });
  });
});
