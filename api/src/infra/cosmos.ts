import { CosmosClient, type Container } from '@azure/cosmos';
import type { SlotDoc } from '../domain/types.js';

const DATABASE_ID = 'badminton';

export const CONTAINER_SPECS = [
  { id: 'players', partitionKey: '/id' },
  { id: 'emailIndex', partitionKey: '/email' },
  { id: 'categories', partitionKey: '/id' },
  { id: 'venues', partitionKey: '/id' },
  { id: 'slots', partitionKey: '/id' },
  { id: 'authTokens', partitionKey: '/id', defaultTtl: -1 },
  { id: 'outbox', partitionKey: '/id' },
  { id: 'settings', partitionKey: '/id' },
  { id: 'accountLines', partitionKey: '/playerId' },
] as const;

let client: CosmosClient | undefined;

function db() {
  if (!client) {
    const endpoint = process.env.COSMOS_ENDPOINT;
    const key = process.env.COSMOS_KEY;
    if (!endpoint || !key) throw new Error('COSMOS_ENDPOINT and COSMOS_KEY must be set');
    client = new CosmosClient({ endpoint, key });
  }
  return client.database(DATABASE_ID);
}

function container(id: string): Container {
  return db().container(id);
}

export const containers = {
  get players() { return container('players'); },
  get emailIndex() { return container('emailIndex'); },
  get categories() { return container('categories'); },
  get venues() { return container('venues'); },
  get slots() { return container('slots'); },
  get authTokens() { return container('authTokens'); },
  get outbox() { return container('outbox'); },
  get settings() { return container('settings'); },
  get accountLines() { return container('accountLines'); },
};

export class ConflictExhausted extends Error {
  constructor() {
    super('someone else just changed this booking — please try again');
    this.name = 'ConflictExhausted';
  }
}

function isPreconditionFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 412;
}

/**
 * Read, apply a pure mutation, write with If-Match. On a 412 the document is
 * re-read and the mutation re-applied from scratch — which is only sound because
 * the domain transitions never mutate their input.
 */
export async function withEtagRetry<T extends { _etag?: string }>(
  read: () => Promise<{ doc: T } | null>,
  mutate: (doc: T) => T | { error: string },
  write: (doc: T, etag: string) => Promise<void>,
  attempts = 5,
): Promise<{ doc: T } | { error: string }> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await read();
    if (current === null) return { error: 'not found' };

    const etag = current.doc._etag;
    if (etag === undefined) throw new Error('document has no _etag; cannot write safely');

    const mutated = mutate(current.doc);
    if ('error' in mutated && typeof (mutated as { error: unknown }).error === 'string') {
      return mutated as { error: string };
    }

    try {
      await write(mutated as T, etag);
      return { doc: mutated as T };
    } catch (error) {
      if (!isPreconditionFailure(error)) throw error;
    }
  }
  throw new ConflictExhausted();
}

export async function readSlot(id: string): Promise<SlotDoc | null> {
  try {
    const { resource } = await containers.slots.item(id, id).read<SlotDoc>();
    return resource ?? null;
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: number }).code === 404) {
      return null;
    }
    throw error;
  }
}

export async function writeSlot(slot: SlotDoc, etag: string): Promise<void> {
  await containers.slots.item(slot.id, slot.id).replace(slot, {
    accessCondition: { type: 'IfMatch', condition: etag },
  });
}

/** A document by id, or null — whether Cosmos answers 404 or an empty resource. */
export async function readItem<T>(target: Container, id: string, partitionKey: string): Promise<T | null> {
  try {
    const { resource } = await target.item(id, partitionKey).read();
    return (resource as T | undefined) ?? null;
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: number }).code === 404) return null;
    throw error;
  }
}

/**
 * writeSlot for any container: a replace under If-Match, for withEtagRetry's
 * write step. A 412 propagates so withEtagRetry re-reads and re-applies.
 */
export async function replaceWithEtag<T extends { id: string }>(
  target: Container,
  doc: T,
  partitionKey: string,
  etag: string,
): Promise<void> {
  await target.item(doc.id, partitionKey).replace(doc, {
    accessCondition: { type: 'IfMatch', condition: etag },
  });
}
