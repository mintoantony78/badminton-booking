import { describe, it, expect } from 'vitest';
import { BATCH_ID, lineError } from '../../src/domain/billing.js';

const item = { kind: 'ITEM', date: '2026-09-11', amountPence: 1500, label: 'Club t-shirt', method: null, note: '' };
const payment = { kind: 'PAYMENT', date: '2026-09-11', amountPence: 2000, label: null, method: 'BANK_TRANSFER', note: '' };

describe('lineError', () => {
  it('accepts a charge, a credit and a payment', () => {
    expect(lineError(item)).toBeNull();
    expect(lineError({ ...item, amountPence: -1000, label: 'Discount' })).toBeNull();
    expect(lineError(payment)).toBeNull();
    expect(lineError({ ...payment, note: undefined })).toBeNull();
  });

  it.each([
    [{ ...item, kind: 'REFUND' }, 'kind must be ITEM or PAYMENT'],
    [{ ...item, date: '2026-02-30' }, 'date must be a YYYY-MM-DD date'],
    [{ ...item, amountPence: 12.5 }, 'amountPence must be a whole number of pence'],
    [{ ...item, amountPence: '1500' }, 'amountPence must be a whole number of pence'],
    [{ ...item, amountPence: 0 }, 'an item needs an amount that is not zero'],
    [{ ...item, label: '   ' }, 'an item needs a label'],
    [{ ...item, label: 'x'.repeat(81) }, 'a label must be at most 80 characters'],
    [{ ...item, method: 'CASH' }, 'an item has no payment method'],
    [{ ...payment, amountPence: 0 }, 'a payment must be more than zero'],
    [{ ...payment, amountPence: -100 }, 'a payment must be more than zero'],
    [{ ...payment, method: 'CHEQUE' }, 'method must be one of CASH, BANK_TRANSFER, CARD, OTHER'],
    [{ ...payment, label: 'Thanks' }, 'a payment has no label'],
    [{ ...item, note: 'x'.repeat(501) }, 'a note must be at most 500 characters'],
  ])('refuses %o', (bad, error) => {
    expect(lineError(bad)).toBe(error);
  });
});

describe('BATCH_ID', () => {
  it('admits the id the screen makes, and nothing that could break a document id', () => {
    expect(BATCH_ID.test(`batch_${'3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'}`)).toBe(true);
    expect(BATCH_ID.test('batch_short')).toBe(false);
    expect(BATCH_ID.test('batch_abc/def/ghi')).toBe(false);
    expect(BATCH_ID.test('nobatch_12345678')).toBe(false);
  });
});
