import { containers, readItem, replaceWithEtag, withEtagRetry } from '../infra/cosmos.js';
import { londonMidnight } from '../domain/week.js';
import type { PeriodsResult } from '../domain/billing.js';
import type { AccountLine, RatePeriod, RatesDoc, SlotDoc } from '../domain/types.js';

const RATES_ID = 'rates';

const readRates = (): Promise<RatesDoc | null> => readItem<RatesDoc>(containers.settings, RATES_ID, RATES_ID);

export async function loadPeriods(): Promise<RatePeriod[]> {
  return (await readRates())?.periods ?? [];
}

/**
 * The rates document does not exist until the first period is saved. A 409 on
 * creating it means another request created it first, which is just as good.
 */
async function ensureRatesDoc(): Promise<void> {
  if ((await readRates()) !== null) return;
  try {
    await containers.settings.items.create<RatesDoc>({ id: RATES_ID, periods: [], updatedBy: null, updatedAt: null });
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && (error as { code?: number }).code === 409)) throw error;
  }
}

/**
 * Apply a rule from domain/billing.ts to the stored periods and write the
 * result under If-Match. On a clash the document is re-read and the rule
 * re-applied, so the overlap check always runs against what is really stored.
 */
export async function changePeriods(
  change: (periods: RatePeriod[]) => PeriodsResult,
  adminId: string,
  now: Date = new Date(),
): Promise<PeriodsResult> {
  await ensureRatesDoc();
  let notFound = false;
  const written = await withEtagRetry<RatesDoc>(
    async () => {
      const doc = await readRates();
      return doc ? { doc } : null;
    },
    (doc) => {
      const result = change(doc.periods);
      if ('error' in result) {
        notFound = result.notFound === true;
        return { error: result.error };
      }
      return { ...doc, periods: result.periods, updatedBy: adminId, updatedAt: now.toISOString() };
    },
    (doc, etag) => replaceWithEtag(containers.settings, doc, RATES_ID, etag),
  );
  if ('error' in written) return notFound ? { error: written.error, notFound: true } : { error: written.error };
  return { periods: written.doc.periods };
}

/**
 * Finished slots from London midnight on the billing start. The slots
 * container is partitioned by /id, so this fans out over every slot — bounded
 * by the billing start (spec §8). One player's statement narrows it to slots
 * that player is on.
 */
export async function loadBillableSlots(start: string, now: Date, playerId?: string): Promise<SlotDoc[]> {
  const mine = playerId === undefined
    ? ''
    : ' AND EXISTS (SELECT VALUE b FROM b IN c.bookings WHERE b.playerId = @id)';
  const { resources } = await containers.slots.items.query<SlotDoc>({
    query: `SELECT * FROM c WHERE c.startsAt >= @from AND c.endsAt < @now${mine}`,
    parameters: [
      { name: '@from', value: londonMidnight(start).toISOString() },
      { name: '@now', value: now.toISOString() },
      ...(playerId === undefined ? [] : [{ name: '@id', value: playerId }]),
    ],
  }).fetchAll();
  return resources;
}

export async function loadLines(playerId?: string): Promise<AccountLine[]> {
  const query = playerId === undefined
    ? containers.accountLines.items.query<AccountLine>({ query: 'SELECT * FROM c' })
    : containers.accountLines.items.query<AccountLine>(
      { query: 'SELECT * FROM c WHERE c.playerId = @id', parameters: [{ name: '@id', value: playerId }] },
      { partitionKey: playerId },
    );
  const { resources } = await query.fetchAll();
  return resources;
}

export async function hasAccountLines(playerId: string): Promise<boolean> {
  const { resources } = await containers.accountLines.items.query<{ id: string }>(
    { query: 'SELECT TOP 1 c.id FROM c WHERE c.playerId = @id', parameters: [{ name: '@id', value: playerId }] },
    { partitionKey: playerId },
  ).fetchAll();
  return resources.length > 0;
}

function hasCode(error: unknown, code: number): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === code;
}

/**
 * 'exists' when a line with this id is already stored. A bulk item's id is
 * `${batchId}_${playerId}`, so that is how a resent submission recognises the
 * lines it wrote the first time (spec §7.3).
 */
export async function createLine(line: AccountLine): Promise<'created' | 'exists'> {
  try {
    await containers.accountLines.items.create(line);
    return 'created';
  } catch (error) {
    if (hasCode(error, 409)) return 'exists';
    throw error;
  }
}

/** Apply `change` to the stored line — never to a copy an admin loaded earlier. */
export async function updateLine(
  playerId: string,
  lineId: string,
  change: (line: AccountLine) => AccountLine | { error: string },
): Promise<{ line: AccountLine } | { error: string; notFound?: true }> {
  const written = await withEtagRetry<AccountLine>(
    async () => {
      const doc = await readItem<AccountLine>(containers.accountLines, lineId, playerId);
      return doc ? { doc } : null;
    },
    change,
    (doc, etag) => replaceWithEtag(containers.accountLines, doc, playerId, etag),
  );
  if ('error' in written) {
    return written.error === 'not found' ? { error: 'line not found', notFound: true } : { error: written.error };
  }
  return { line: written.doc };
}

/** True if a line was deleted, false if there was none to delete. */
export async function removeLine(playerId: string, lineId: string): Promise<boolean> {
  try {
    await containers.accountLines.item(lineId, playerId).delete();
    return true;
  } catch (error) {
    if (hasCode(error, 404)) return false;
    throw error;
  }
}

export async function allPlayerIds(): Promise<string[]> {
  const { resources } = await containers.players.items.query<string>({ query: 'SELECT VALUE c.id FROM c' }).fetchAll();
  return resources;
}
