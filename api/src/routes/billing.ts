import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { requireAdmin, requirePlayer } from '../infra/auth.js';
import { json, problem } from '../infra/http.js';
import { ConflictExhausted } from '../infra/cosmos.js';
import {
  BATCH_ID, billingStart, lineError, removePeriod, sessionCharges, statement, summaries, upsertPeriod,
  type PeriodInput, type PeriodsResult,
} from '../domain/billing.js';
import {
  allPlayerIds, changePeriods, createLine, loadBillableSlots, loadLines, loadPeriods, removeLine, updateLine,
} from '../services/billingService.js';
import { loadPlayers } from '../services/slotService.js';
import { PAGE_SIZE, pageOf, parsePage, parseRange, type DateRange } from './history.js';
import type { AccountLine, PaymentMethod } from '../domain/types.js';

/**
 * ConflictExhausted's own message talks about a booking; a rate or a line is
 * not one, so the billing routes answer that 409 in their own words.
 */
const RATES_CONFLICT = 'someone else just changed the rates — please try again';

function periodsAnswer(result: PeriodsResult): HttpResponseInit {
  if ('error' in result) return problem(result.notFound ? 404 : 400, result.error);
  return json(200, { periods: result.periods });
}

async function guardRates(change: () => Promise<PeriodsResult>): Promise<HttpResponseInit> {
  try {
    return periodsAnswer(await change());
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, RATES_CONFLICT);
    throw error;
  }
}

export async function listRates(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const periods = [...await loadPeriods()].sort((a, b) => a.from.localeCompare(b.from));
  return json(200, { periods });
}

export async function saveRate(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as PeriodInput | null;
  if (!body || typeof body !== 'object') return problem(400, 'a rate period is required');
  const input: PeriodInput = {
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    from: body.from, to: body.to, pencePerHour: body.pencePerHour, note: body.note,
  };
  // Chosen once, outside the retry: a re-applied change must add the same period.
  const newId = `rate_${crypto.randomUUID()}`;
  return guardRates(() => changePeriods((periods) => upsertPeriod(periods, input, newId), auth.player.id));
}

export async function deleteRate(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const id = req.params.id ?? '';
  return guardRates(() => changePeriods((periods) => removePeriod(periods, id), auth.player.id));
}

const LINE_CONFLICT = 'someone else just changed this line — please try again';

interface LineBody {
  kind?: unknown;
  playerId?: unknown;
  playerIds?: unknown;
  batchId?: unknown;
  date?: unknown;
  amountPence?: unknown;
  label?: unknown;
  method?: unknown;
  note?: unknown;
}

const trimmed = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : value);

/**
 * An item for one or more players, or a payment for one. Every player is
 * checked before anything is written, because a bulk item cannot be one atomic
 * write (each player's lines are their own partition) — and each bulk line's id
 * is `${batchId}_${playerId}`, so a resent submission completes the batch
 * without duplicating it.
 */
export async function addLines(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const body = (await req.json().catch(() => null)) as LineBody | null;
  if (!body || typeof body !== 'object') return problem(400, 'an account line is required');

  const invalid = lineError({ ...body, label: trimmed(body.label) });
  if (invalid) return problem(400, invalid);

  let playerIds: string[];
  if (body.kind === 'ITEM') {
    if (!Array.isArray(body.playerIds) || body.playerIds.length === 0
      || !body.playerIds.every((id) => typeof id === 'string' && id !== '')) {
      return problem(400, 'playerIds must list at least one player');
    }
    playerIds = [...new Set(body.playerIds as string[])];
    if (body.batchId !== undefined && (typeof body.batchId !== 'string' || !BATCH_ID.test(body.batchId))) {
      return problem(400, 'batchId must be batch_ followed by 8 to 64 letters, digits or hyphens');
    }
    if (body.batchId === undefined && playerIds.length > 1) {
      return problem(400, 'a batchId is required to add an item to several players');
    }
  } else {
    if (typeof body.playerId !== 'string' || body.playerId === '') return problem(400, 'playerId is required');
    if (body.batchId !== undefined) return problem(400, 'a payment is recorded for one player, without a batchId');
    playerIds = [body.playerId];
  }

  const players = await loadPlayers(playerIds);
  const missing = playerIds.filter((id) => !players.has(id));
  if (missing.length > 0) return problem(404, `no such player: ${missing.join(', ')}`);

  const batchId = typeof body.batchId === 'string' ? body.batchId : null;
  const createdAt = new Date().toISOString();
  const created: string[] = [];
  const alreadyPresent: string[] = [];

  for (const playerId of playerIds) {
    // lineError has vouched for every field by this point.
    const line: AccountLine = {
      id: batchId === null ? `line_${crypto.randomUUID()}` : `${batchId}_${playerId}`,
      playerId,
      kind: body.kind as AccountLine['kind'],
      date: body.date as string,
      amountPence: body.amountPence as number,
      label: body.kind === 'ITEM' ? (trimmed(body.label) as string) : null,
      method: body.kind === 'PAYMENT' ? (body.method as PaymentMethod) : null,
      note: typeof body.note === 'string' ? body.note : '',
      batchId,
      createdBy: auth.player.id,
      createdAt,
      updatedBy: null,
      updatedAt: null,
    };
    ((await createLine(line)) === 'created' ? created : alreadyPresent).push(line.id);
  }

  return json(201, { created, alreadyPresent });
}

/** Changes a line's date, amount, label (items) or method (payments), and note. */
export async function editLine(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const playerId = req.params.playerId ?? '';
  const lineId = req.params.lineId ?? '';
  const body = (await req.json().catch(() => null)) as LineBody | null;
  if (!body || typeof body !== 'object') return problem(400, 'nothing to change');
  const updatedAt = new Date().toISOString();

  try {
    const result = await updateLine(playerId, lineId, (line) => {
      const next = {
        ...line,
        ...(body.date !== undefined ? { date: body.date } : {}),
        ...(body.amountPence !== undefined ? { amountPence: body.amountPence } : {}),
        ...(line.kind === 'ITEM' && body.label !== undefined ? { label: trimmed(body.label) } : {}),
        ...(line.kind === 'PAYMENT' && body.method !== undefined ? { method: body.method } : {}),
        ...(body.note !== undefined ? { note: typeof body.note === 'string' ? body.note : '' } : {}),
        updatedBy: auth.player.id,
        updatedAt,
      };
      const invalid = lineError(next);
      return invalid ? { error: invalid } : (next as AccountLine);
    });
    if ('error' in result) return problem(result.notFound ? 404 : 400, result.error);
    return json(200, { line: result.line });
  } catch (error) {
    if (error instanceof ConflictExhausted) return problem(409, LINE_CONFLICT);
    throw error;
  }
}

export async function deleteLine(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const lineId = req.params.lineId ?? '';
  const removed = await removeLine(req.params.playerId ?? '', lineId);
  return removed ? json(200, { deleted: lineId }) : problem(404, 'line not found');
}

export async function listAccounts(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;

  const now = new Date();
  const periods = await loadPeriods();
  const start = billingStart(periods);
  const [ids, slots, lines] = await Promise.all([
    allPlayerIds(),
    start === null ? Promise.resolve([]) : loadBillableSlots(start, now),
    loadLines(),
  ]);
  return json(200, { billingStart: start, accounts: summaries(ids, sessionCharges(slots, periods, now), lines) });
}

/**
 * One member's statement. Both bounds or neither, as history's routes take
 * them — but without history's 366-day cap, which bounds a query this route
 * runs regardless of the range (spec §5). No range means the whole account.
 */
async function statementFor(playerId: string, req: HttpRequest): Promise<HttpResponseInit> {
  const params = new URL(req.url).searchParams;
  const from = params.get('from');
  const to = params.get('to');
  let range: DateRange | null = null;
  if (from !== null || to !== null) {
    const parsed = parseRange(from, to, null, Number.POSITIVE_INFINITY);
    if ('error' in parsed) return problem(400, parsed.error);
    range = parsed.range;
  }
  const wanted = parsePage(params.get('page'));
  if ('error' in wanted) return problem(400, wanted.error);

  const now = new Date();
  const periods = await loadPeriods();
  const start = billingStart(periods);
  const [slots, lines] = await Promise.all([
    start === null ? Promise.resolve([]) : loadBillableSlots(start, now, playerId),
    loadLines(playerId),
  ]);
  // A slot comes back because this player is on it; its other players are not
  // this statement's business.
  const charges = sessionCharges(slots, periods, now).filter((c) => c.playerId === playerId);
  const result = statement(charges, lines, range);
  const { rows, page, pageCount, total } = pageOf(result.lines, wanted.page);

  return json(200, {
    billingStart: start,
    ...result.totals,
    range: result.range,
    page, pageCount, pageSize: PAGE_SIZE, total,
    lines: rows,
  });
}

export async function playerStatement(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requireAdmin(req);
  if ('response' in auth) return auth.response;
  const playerId = req.params.playerId ?? '';
  if (!(await loadPlayers([playerId])).has(playerId)) return problem(404, 'player not found');
  return statementFor(playerId, req);
}

/**
 * requirePlayer, not requireApproved: a deactivated member may still owe money
 * and must be able to see it (spec §5). It only ever reads the caller's own.
 */
export async function myAccount(req: HttpRequest): Promise<HttpResponseInit> {
  const auth = await requirePlayer(req);
  if ('response' in auth) return auth.response;
  return statementFor(auth.player.id, req);
}

// `manage/`, not `admin/`: the Functions host reserves the admin prefix.
app.http('listRates', { methods: ['GET'], route: 'manage/rates', authLevel: 'anonymous', handler: listRates });
app.http('saveRate', { methods: ['POST'], route: 'manage/rates', authLevel: 'anonymous', handler: saveRate });
app.http('deleteRate', { methods: ['DELETE'], route: 'manage/rates/{id}', authLevel: 'anonymous', handler: deleteRate });

app.http('addLines', { methods: ['POST'], route: 'manage/accounts/lines', authLevel: 'anonymous', handler: addLines });
app.http('editLine', { methods: ['PATCH'], route: 'manage/accounts/{playerId}/lines/{lineId}', authLevel: 'anonymous', handler: editLine });
app.http('deleteLine', { methods: ['DELETE'], route: 'manage/accounts/{playerId}/lines/{lineId}', authLevel: 'anonymous', handler: deleteLine });

app.http('listAccounts', { methods: ['GET'], route: 'manage/accounts', authLevel: 'anonymous', handler: listAccounts });
app.http('playerStatement', { methods: ['GET'], route: 'manage/accounts/{playerId}', authLevel: 'anonymous', handler: playerStatement });
app.http('myAccount', { methods: ['GET'], route: 'me/account', authLevel: 'anonymous', handler: myAccount });
