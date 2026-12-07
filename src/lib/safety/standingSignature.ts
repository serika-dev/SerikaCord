// Signature check for Serika Accounts' standing webhooks (server only).
// Same scheme as accounts' verifySignature (src/services/standing/webhooks.ts):
//   X-Serika-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(key, "<t>.<raw body>")>
// Constant-time compare; timestamps more than 5 minutes off are refused.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_MAX_SKEW_SECONDS = 300;

export function signStandingPayload(key: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex')}`;
}

export function verifyStandingSignature(key: string, rawBody: string, header: string | null | undefined, now = Date.now()): boolean {
  if (!key || !header || typeof header !== 'string') return false;
  const parts: Record<string, string> = {};
  for (const piece of header.split(',')) {
    const i = piece.indexOf('=');
    if (i > 0) parts[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > SIGNATURE_MAX_SKEW_SECONDS) return false;
  if (typeof v1 !== 'string' || !/^[0-9a-f]{64}$/i.test(v1)) return false;
  const expected = createHmac('sha256', key).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, 'hex');
  return given.length === expected.length && timingSafeEqual(expected, given);
}
