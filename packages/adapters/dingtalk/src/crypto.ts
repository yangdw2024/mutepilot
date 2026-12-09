import crypto from 'node:crypto';

export interface DingTalkVerifyOptions {
  appSecret: string;
  timestamp: string;
  sign: string;
  /** Maximum allowed clock skew / replay age in ms (DingTalk official spec: 1 hour = 3,600,000 ms) */
  maxSkewMs?: number;
  nowMs?: number;
}

/**
 * Computes official DingTalk outgoing robot & interactive card callback signature:
 * Base64(HMAC-SHA256(key = appSecret, data = `${timestamp}\n${appSecret}`))
 */
export function signDingTalkCallback(timestamp: string, appSecret: string): string {
  const stringToSign = `${timestamp}\n${appSecret}`;
  return crypto.createHmac('sha256', appSecret).update(stringToSign, 'utf8').digest('base64');
}

/**
 * Verifies DingTalk HTTP callback `timestamp` and `sign` headers with anti-replay check
 * and constant-time comparison.
 */
export function verifyDingTalkSignature(
  opts: DingTalkVerifyOptions
): { ok: true } | { ok: false; error: 'MISSING_HEADERS' | 'TIMESTAMP_EXPIRED' | 'INVALID_SIGNATURE' } {
  if (!opts.appSecret || !opts.timestamp || !opts.sign) {
    return { ok: false, error: 'MISSING_HEADERS' };
  }

  const tsNum = Number(opts.timestamp);
  if (!Number.isFinite(tsNum)) {
    return { ok: false, error: 'TIMESTAMP_EXPIRED' };
  }

  const now = opts.nowMs ?? Date.now();
  const maxSkewMs = opts.maxSkewMs ?? 3_600_000;
  if (Math.abs(now - tsNum) > maxSkewMs) {
    return { ok: false, error: 'TIMESTAMP_EXPIRED' };
  }

  const expected = signDingTalkCallback(opts.timestamp, opts.appSecret);
  const actualBuf = Buffer.from(opts.sign, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return { ok: false, error: 'INVALID_SIGNATURE' };
  }
  const valid = crypto.timingSafeEqual(actualBuf, expectedBuf);
  return valid ? { ok: true } : { ok: false, error: 'INVALID_SIGNATURE' };
}
