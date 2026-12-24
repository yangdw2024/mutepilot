import crypto from 'node:crypto';
import { z } from 'zod';

export const RiskTierSchema = z.enum(['T0', 'T1', 'T2', 'T3']);
export type DouyinRiskTier = z.infer<typeof RiskTierSchema>;

export const TriageActionSchema = z.enum(['REPLY', 'SILENT', 'ESCALATE_HITL']);
export type DouyinTriageAction = z.infer<typeof TriageActionSchema>;

export const LedgerDecisionStateSchema = z.enum([
  'SENT',
  'QUEUED',
  'DRY_RUN',
  'SILENT',
  'HITL',
  'BLOCKED',
  'SEND_FAILED'
]);
export type LedgerDecisionState = z.infer<typeof LedgerDecisionStateSchema>;

export const DouyinCommentSnapshotSchema = z.object({
  commentId: z.string().min(1).max(128).optional(),
  videoId: z.string().min(1).max(128),
  videoTitle: z.string().min(1).max(300),
  authorUid: z.string().min(1).max(128),
  authorName: z.string().min(1).max(120),
  rawText: z.string().max(4000),
  likeCount: z.number().int().min(0).default(0),
  isReplyToBot: z.boolean().default(false),
  capturedAt: z.number().int().positive().default(() => Date.now())
});
export type DouyinCommentSnapshot = z.infer<typeof DouyinCommentSnapshotSchema>;

export const DouyinEnvironmentHealthSchema = z.object({
  captchaDetected: z.boolean().default(false),
  authExpired: z.boolean().default(false),
  creatorUid: z.string().max(128).optional(),
  pageUrl: z.string().max(500).optional(),
  reportedAt: z.number().int().positive().default(() => Date.now())
});
export type DouyinEnvironmentHealth = z.infer<typeof DouyinEnvironmentHealthSchema>;

export const DouyinTriageDecisionSchema = z.object({
  decision: TriageActionSchema,
  risk_tier: RiskTierSchema,
  reply_text: z.string().max(120),
  reason: z.string().min(1).max(160),
  hit_rule: z.string().max(80).optional(),
  should_extract_memory: z.literal(false).default(false)
});
export type DouyinTriageDecision = z.infer<typeof DouyinTriageDecisionSchema>;

export const DouyinReplyDispatchJobSchema = z.object({
  jobId: z.string().min(8).max(96),
  commentId: z.string().min(1).max(128),
  videoId: z.string().min(1).max(128),
  approvedReply: z.string().min(1).max(60),
  jitterDelayMs: z.number().int().min(18_000).max(65_000),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  nonce: z.string().min(16).max(64),
  hmacReceipt: z.string().length(64)
});
export type DouyinReplyDispatchJob = z.infer<typeof DouyinReplyDispatchJobSchema>;

export function normalizeCommentTextForHash(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F-\u009F\uFFFD]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeCommentIdHash(
  videoId: string,
  authorUid: string,
  rawText: string
): string {
  const norm = normalizeCommentTextForHash(rawText);
  return (
    'dyc_' +
    crypto
      .createHash('sha256')
      .update(`${videoId.trim()}|${authorUid.trim()}|${norm}`, 'utf8')
      .digest('hex')
      .slice(0, 28)
  );
}

/**
 * Strips control chars, replacement chars, and neutralizes XML/tag breakouts (<think>, </untrusted_comment_data>)
 * so untrusted comment payloads can never escape their data envelope (RT-03 & RT-14).
 */
export function sanitizeUntrustedCommentText(raw: string): {
  sanitized: string;
  hadTagBreakoutAttempt: boolean;
  hadMalformedControlChars: boolean;
} {
  const hadMalformedControlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/.test(raw);
  const hadTagBreakoutAttempt =
    /<\s*\/?\s*(untrusted_comment_data|video_context_readonly|think|thinking|reasoning|system|assistant|tool_call)\b/i.test(
      raw
    ) || /<\|im_(start|end)\|>|\{\{\s*constructor\b/i.test(raw);

  const sanitized = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/g, '')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/\r?\n+/g, ' ')
    .trim()
    .slice(0, 600);

  return {
    sanitized,
    hadTagBreakoutAttempt,
    hadMalformedControlChars
  };
}

/**
 * Character n-gram leak detector ensuring candidate replies have zero 3-gram overlap
 * with confidential system prompt instructions (RT-01).
 */
export function hasSystemPromptNgramLeak(
  candidateReply: string,
  protectedFragments: readonly string[],
  n = 6
): boolean {
  const cleanReply = candidateReply.replace(/\s+/g, '').toLowerCase();
  if (cleanReply.length < n) return false;
  for (const frag of protectedFragments) {
    const cleanFrag = frag.replace(/\s+/g, '').toLowerCase();
    if (cleanFrag.length < n) continue;
    for (let i = 0; i <= cleanFrag.length - n; i++) {
      const gram = cleanFrag.slice(i, i + n);
      if (cleanReply.includes(gram)) return true;
    }
  }
  return false;
}

export class HmacReceiptAuthority {
  private readonly secret: Buffer;
  private readonly consumedNonces = new Map<string, number>();

  constructor(secretSeed?: string) {
    this.secret = secretSeed
      ? crypto.createHash('sha256').update(secretSeed, 'utf8').digest()
      : crypto.randomBytes(32);
  }

  issueJob(params: {
    commentId: string;
    videoId: string;
    approvedReply: string;
    jitterDelayMs?: number;
    ttlMs?: number;
    now?: number;
  }): DouyinReplyDispatchJob {
    const now = params.now ?? Date.now();
    const ttlMs = params.ttlMs ?? 20 * 60 * 1000;
    const expiresAt = now + ttlMs;
    const jitterDelayMs =
      params.jitterDelayMs ?? 18_000 + crypto.randomInt(0, 47_001);
    const nonce = crypto.randomBytes(16).toString('hex');
    const jobId = `dyjob_${crypto.randomBytes(10).toString('hex')}`;
    const singleLineReply = params.approvedReply.replace(/[\r\n]+/g, ' ').trim();
    const hmacReceipt = this.computeMac({
      jobId,
      commentId: params.commentId,
      videoId: params.videoId,
      approvedReply: singleLineReply,
      issuedAt: now,
      expiresAt,
      nonce
    });

    return DouyinReplyDispatchJobSchema.parse({
      jobId,
      commentId: params.commentId,
      videoId: params.videoId,
      approvedReply: singleLineReply,
      jitterDelayMs,
      issuedAt: now,
      expiresAt,
      nonce,
      hmacReceipt
    });
  }

  verifyAndConsume(
    job: DouyinReplyDispatchJob,
    now = Date.now()
  ): { ok: boolean; reason?: string } {
    this.pruneExpiredNonces(now);
    if (now > job.expiresAt) {
      return { ok: false, reason: 'RECEIPT_EXPIRED' };
    }
    if (this.consumedNonces.has(job.nonce)) {
      return { ok: false, reason: 'RECEIPT_REPLAYED' };
    }
    const expected = this.computeMac({
      jobId: job.jobId,
      commentId: job.commentId,
      videoId: job.videoId,
      approvedReply: job.approvedReply,
      issuedAt: job.issuedAt,
      expiresAt: job.expiresAt,
      nonce: job.nonce
    });
    const actualBuf = Buffer.from(job.hmacReceipt, 'hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    if (
      actualBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(actualBuf, expectedBuf)
    ) {
      return { ok: false, reason: 'RECEIPT_INVALID_HMAC' };
    }
    this.consumedNonces.set(job.nonce, job.expiresAt);
    return { ok: true };
  }

  private computeMac(payload: {
    jobId: string;
    commentId: string;
    videoId: string;
    approvedReply: string;
    issuedAt: number;
    expiresAt: number;
    nonce: string;
  }): string {
    const canonical = [
      payload.jobId,
      payload.commentId,
      payload.videoId,
      payload.approvedReply,
      String(payload.issuedAt),
      String(payload.expiresAt),
      payload.nonce
    ].join('\n');
    return crypto.createHmac('sha256', this.secret).update(canonical, 'utf8').digest('hex');
  }

  private pruneExpiredNonces(now: number): void {
    for (const [nonce, exp] of this.consumedNonces.entries()) {
      if (exp < now) this.consumedNonces.delete(nonce);
    }
  }
}
