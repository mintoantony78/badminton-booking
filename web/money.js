/**
 * Money and hours as the screens show them. The API speaks whole pence (spec
 * B7); this is the only place pence become pounds, and pounds pence.
 */
export function pounds(pence) {
  const sign = pence < 0 ? '−' : '';
  return `${sign}£${(Math.abs(pence) / 100).toFixed(2)}`;
}

/**
 * '12', '12.5' and '£12.50' → 1250. Anything else — '12,50', '1,200',
 * '12.505', '' — → null, so the form can say so before anything is sent.
 */
export function parsePounds(text) {
  const match = /^£?(\d+)(?:\.(\d{1,2}))?$/.exec(String(text).trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

/** At most two decimal places, without trailing zeros: '1.5 h', '12 h'. */
export const hoursText = (hours) => `${Number(hours.toFixed(2))} h`;

export const METHOD_TEXT = {
  CASH: 'Cash',
  BANK_TRANSFER: 'Bank transfer',
  CARD: 'Card',
  OTHER: 'Other',
};

export function balanceWords(pence) {
  if (pence > 0) return `You owe ${pounds(pence)}`;
  if (pence < 0) return `You are ${pounds(-pence)} in credit`;
  return 'All paid up';
}

/** Owed reads red, credit green, nothing plain. */
export const balanceClass = (pence) => (pence > 0 ? 'amount-owed' : pence < 0 ? 'amount-credit' : '');

/**
 * A fresh id for one bulk submission. The screen keeps it only to resend that
 * same submission after a failure — never for a different one (spec §3.2).
 */
export const newBatchId = () => `batch_${crypto.randomUUID()}`;
