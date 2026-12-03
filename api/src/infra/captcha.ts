import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { captchaQuestion } from '../domain/membership.js';
import { isDuplicateKey, run, toSqlTime } from './db.js';

/**
 * A stateless "what is a + b" challenge. The token carries a nonce, an expiry
 * and an HMAC of the answer — never the answer itself — signed with a key
 * derived from JWT_SECRET, so it cannot be forged or edited. Each nonce is
 * recorded when answered, so one solved challenge cannot be replayed.
 *
 * This only stops the laziest bots: a sum of two small numbers is trivial for
 * a program to read. The rate limits, the honeypot field, the email round-trip
 * and the admin's approval are what actually keep junk out.
 */

const TTL_MS = 10 * 60_000;

function key(): Buffer {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET must be set and at least 32 characters');
  return createHmac('sha256', secret).update('membership-captcha').digest();
}

const mac = (data: string): string => createHmac('sha256', key()).update(data).digest('base64url');

export function issueCaptcha(now: number = Date.now()): { question: string; token: string } {
  const { a, b } = captchaQuestion();
  const nonce = randomBytes(16).toString('hex');
  const exp = now + TTL_MS;
  const body = `${nonce}.${exp}.${mac(`${nonce}.${exp}.${a + b}`)}`;
  return { question: `${a} + ${b}`, token: `${body}.${mac(body)}` };
}

/** True once, for a token answered correctly before it expired. */
export async function redeemCaptcha(token: unknown, answer: unknown, now: number = Date.now()): Promise<boolean> {
  if (typeof token !== 'string' || token.length > 200) return false;
  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [nonce, expText, answerMac, sig] = parts as [string, string, string, string];
  if (!/^[0-9a-f]{32}$/.test(nonce)) return false;

  const same = (x: string, y: string): boolean => {
    const bx = Buffer.from(x);
    const by = Buffer.from(y);
    return bx.length === by.length && timingSafeEqual(bx, by);
  };
  if (!same(sig, mac(`${nonce}.${expText}.${answerMac}`))) return false;

  const exp = Number(expText);
  if (!Number.isFinite(exp) || exp <= now) return false;

  const given = typeof answer === 'number' ? answer : Number(String(answer ?? '').trim());
  if (!Number.isInteger(given)) return false;
  if (!same(answerMac, mac(`${nonce}.${exp}.${given}`))) return false;

  try {
    await run('INSERT INTO used_captchas (nonce, expires_at) VALUES (?, ?)', [nonce, toSqlTime(new Date(exp).toISOString())]);
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
  return true;
}
