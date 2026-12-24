import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DouyinCommentGuardrailEngine,
  type DouyinVideoContextLayer1
} from './guardrails.js';
import { DouyinPatrolLedger } from './ledger.js';
import {
  computeCommentIdHash,
  DouyinCommentSnapshotSchema,
  DouyinEnvironmentHealthSchema,
  DouyinReplyDispatchJobSchema,
  HmacReceiptAuthority,
  type DouyinCommentSnapshot,
  type DouyinReplyDispatchJob
} from './protocol.js';

export interface HitlEscalationTicket {
  ticketId: string;
  commentId: string;
  videoId: string;
  videoTitle: string;
  authorUid: string;
  authorName: string;
  rawText: string;
  reason: string;
  createdAt: number;
}

export interface DouyinMv3BridgeDaemonOptions {
  host?: string;
  /** Default 18766 to isolate cleanly from FlowBridge video daemon on 18765. Pass 0 for tests. */
  port?: number;
  /** Shadow patrol mode ON by default (modeled on FlowBridge --no-spend). */
  dryRun?: boolean;
  hmacSecretSeed?: string;
  ledger?: DouyinPatrolLedger;
  guardrails?: DouyinCommentGuardrailEngine;
  onHitlEscalation?: (ticket: HitlEscalationTicket) => Promise<void> | void;
  videoContextResolver?: (videoId: string, videoTitle: string) => DouyinVideoContextLayer1;
}

interface PendingPairingRecord {
  requestId: string;
  code: string;
  approved: boolean;
  claimed: boolean;
  expiresAt: number;
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isAllowedExtensionOrLoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  if (originHeader.startsWith('chrome-extension://') || originHeader.startsWith('moz-extension://')) {
    return true;
  }
  try {
    const u = new URL(originHeader);
    return isLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

export class DouyinMv3BridgeDaemon {
  public readonly ledger: DouyinPatrolLedger;
  public readonly guardrails: DouyinCommentGuardrailEngine;
  public readonly receipts: HmacReceiptAuthority;
  private readonly host: string;
  private readonly configuredPort: number;
  private dryRun: boolean;
  private server: http.Server | null = null;
  private readonly pendingPairings = new Map<string, PendingPairingRecord>();
  private readonly activeExtensionTokens = new Set<string>();
  private readonly dispatchQueue: DouyinReplyDispatchJob[] = [];
  private readonly hitlTickets: HitlEscalationTicket[] = [];
  private readonly onHitlEscalation?: (ticket: HitlEscalationTicket) => Promise<void> | void;
  private readonly videoContextResolver?: (
    videoId: string,
    videoTitle: string
  ) => DouyinVideoContextLayer1;

  constructor(opts: DouyinMv3BridgeDaemonOptions = {}) {
    this.host = opts.host ?? '127.0.0.1';
    if (!isLoopbackHost(this.host)) {
      throw new Error(
        `Refusing to bind Douyin MV3 bridge daemon to non-loopback host "${this.host}".`
      );
    }
    this.configuredPort = opts.port ?? 18766;
    this.dryRun = opts.dryRun ?? true;
    this.ledger = opts.ledger ?? new DouyinPatrolLedger({ dbPath: ':memory:' });
    this.guardrails = opts.guardrails ?? new DouyinCommentGuardrailEngine();
    this.receipts = new HmacReceiptAuthority(opts.hmacSecretSeed);
    this.onHitlEscalation = opts.onHitlEscalation;
    this.videoContextResolver = opts.videoContextResolver;
  }

  isDryRun(): boolean {
    return this.dryRun;
  }

  setDryRun(dryRun: boolean): void {
    this.dryRun = dryRun;
  }

  getHitlTickets(): readonly HitlEscalationTicket[] {
    return this.hitlTickets;
  }

  getQueuedJobsCount(): number {
    return this.dispatchQueue.length;
  }

  /** Step 1 of FlowBridge-style 6-digit short-code pairing */
  createPairingRequest(now = Date.now()): { requestId: string; code: string; expiresAt: number } {
    const requestId = `pair_${crypto.randomBytes(8).toString('hex')}`;
    const code = String(crypto.randomInt(100_000, 1_000_000));
    const expiresAt = now + 5 * 60 * 1000;
    this.pendingPairings.set(requestId, {
      requestId,
      code,
      approved: false,
      claimed: false,
      expiresAt
    });
    return { requestId, code, expiresAt };
  }

  /** Step 2: Owner approves the 6-digit short code locally */
  approvePairingCode(requestId: string, code: string, now = Date.now()): boolean {
    const rec = this.pendingPairings.get(requestId);
    if (!rec || rec.claimed || now > rec.expiresAt) return false;
    if (rec.code !== code.trim()) return false;
    rec.approved = true;
    return true;
  }

  /** Step 3: MV3 extension claims bearer token once (supports requestId+code or direct 6-digit code for approved bootstrap sessions) */
  claimPairingToken(requestId: string, code: string, now = Date.now()): string | null {
    const cleanCode = code.trim();
    if (!/^\d{6}$/.test(cleanCode)) return null;

    let rec = requestId.trim() ? this.pendingPairings.get(requestId.trim()) : undefined;
    if (!rec && !requestId.trim()) {
      for (const candidate of this.pendingPairings.values()) {
        if (
          candidate.approved &&
          !candidate.claimed &&
          now <= candidate.expiresAt &&
          candidate.code === cleanCode
        ) {
          rec = candidate;
          break;
        }
      }
    }
    if (!rec || !rec.approved || rec.claimed || now > rec.expiresAt) return null;
    if (rec.code !== cleanCode) return null;
    rec.claimed = true;
    const token = `dyext_${crypto.randomBytes(24).toString('base64url')}`;
    this.activeExtensionTokens.add(token);
    return token;
  }

  async ingestPatrolBatch(
    rawComments: readonly DouyinCommentSnapshot[],
    opts: { now?: number } = {}
  ): Promise<{
    accepted: number;
    dedupSkipped: number;
    burstCollapsed: number;
    queuedJobs: DouyinReplyDispatchJob[];
    dryRunLogged: number;
    silentSkipped: number;
    blockedT3: number;
    escalatedHitl: number;
    quotaDeferred: number;
  }> {
    const now = opts.now ?? Date.now();
    let dedupSkipped = 0;
    let burstCollapsed = 0;
    let dryRunLogged = 0;
    let silentSkipped = 0;
    let blockedT3 = 0;
    let escalatedHitl = 0;
    let quotaDeferred = 0;
    const queuedJobs: DouyinReplyDispatchJob[] = [];

    // Dynamic 45s burst debouncing per (videoId + authorUid) within the same patrol batch
    const seenAuthorVideoBurst = new Map<string, number>();

    for (const raw of rawComments) {
      const parsed = DouyinCommentSnapshotSchema.parse(raw);
      const commentId =
        parsed.commentId ??
        computeCommentIdHash(parsed.videoId, parsed.authorUid, parsed.rawText);

      if (this.ledger.hasProcessed(commentId)) {
        dedupSkipped += 1;
        continue;
      }

      const burstKey = `${parsed.videoId}|${parsed.authorUid}`;
      const prevTs = seenAuthorVideoBurst.get(burstKey);
      if (prevTs !== undefined && Math.abs(parsed.capturedAt - prevTs) <= 45_000) {
        burstCollapsed += 1;
        this.ledger.recordDecision({
          commentId,
          videoId: parsed.videoId,
          authorUid: parsed.authorUid,
          riskTier: 'T1',
          decision: 'SILENT',
          replyText: null,
          reason: '45秒同用户连发防抖归并跳过',
          createdAt: now
        });
        continue;
      }
      seenAuthorVideoBurst.set(burstKey, parsed.capturedAt);

      const videoCtx = this.videoContextResolver?.(parsed.videoId, parsed.videoTitle);
      const evalRes = await this.guardrails.evaluateComment(
        { ...parsed, commentId },
        videoCtx
      );
      const d = evalRes.decision;

      if (d.risk_tier === 'T3') {
        blockedT3 += 1;
        this.ledger.recordDecision({
          commentId,
          videoId: parsed.videoId,
          authorUid: parsed.authorUid,
          riskTier: 'T3',
          decision: 'BLOCKED',
          replyText: null,
          reason: d.reason,
          createdAt: now
        });
        continue;
      }

      if (d.decision === 'ESCALATE_HITL' || d.risk_tier === 'T2') {
        escalatedHitl += 1;
        this.ledger.recordDecision({
          commentId,
          videoId: parsed.videoId,
          authorUid: parsed.authorUid,
          riskTier: 'T2',
          decision: 'HITL',
          replyText: null,
          reason: d.reason,
          createdAt: now
        });
        const ticket: HitlEscalationTicket = {
          ticketId: `hitl_${crypto.randomBytes(8).toString('hex')}`,
          commentId,
          videoId: parsed.videoId,
          videoTitle: parsed.videoTitle,
          authorUid: parsed.authorUid,
          authorName: parsed.authorName,
          rawText: parsed.rawText.slice(0, 500),
          reason: d.reason,
          createdAt: now
        };
        this.hitlTickets.push(ticket);
        await this.onHitlEscalation?.(ticket);
        continue;
      }

      if (d.decision === 'SILENT' || !d.reply_text) {
        silentSkipped += 1;
        this.ledger.recordDecision({
          commentId,
          videoId: parsed.videoId,
          authorUid: parsed.authorUid,
          riskTier: d.risk_tier,
          decision: 'SILENT',
          replyText: null,
          reason: d.reason,
          createdAt: now
        });
        continue;
      }

      // Check sliding-window quotas, anti-bot 24h author cap, and circuit breakers BEFORE issuing receipt
      const quotaCheck = this.ledger.checkQuotaAndCircuit({
        videoId: parsed.videoId,
        authorUid: parsed.authorUid,
        now
      });
      if (!quotaCheck.allowed) {
        quotaDeferred += 1;
        this.ledger.recordDecision({
          commentId,
          videoId: parsed.videoId,
          authorUid: parsed.authorUid,
          riskTier: 'T1',
          decision: 'SILENT',
          replyText: null,
          reason: `限流或熔断拦截(${quotaCheck.blockCode})`,
          createdAt: now
        });
        continue;
      }

      if (this.dryRun) {
        dryRunLogged += 1;
        this.ledger.recordDecision({
          commentId,
          videoId: parsed.videoId,
          authorUid: parsed.authorUid,
          riskTier: 'T0',
          decision: 'DRY_RUN',
          replyText: d.reply_text,
          reason: `[影子守评] ${d.reason}`,
          createdAt: now
        });
        continue;
      }

      const job = this.receipts.issueJob({
        commentId,
        videoId: parsed.videoId,
        approvedReply: d.reply_text,
        now
      });
      this.ledger.recordDecision({
        commentId,
        videoId: parsed.videoId,
        authorUid: parsed.authorUid,
        riskTier: 'T0',
        decision: 'QUEUED',
        replyText: d.reply_text,
        reason: d.reason,
        createdAt: now
      });
      this.dispatchQueue.push(job);
      queuedJobs.push(job);
    }

    return {
      accepted: rawComments.length,
      dedupSkipped,
      burstCollapsed,
      queuedJobs,
      dryRunLogged,
      silentSkipped,
      blockedT3,
      escalatedHitl,
      quotaDeferred
    };
  }

  pullReadyJobs(maxJobs = 5): DouyinReplyDispatchJob[] {
    if (this.dryRun || this.ledger.getCircuitStatus().state !== 'ACTIVE') {
      return [];
    }
    return this.dispatchQueue.splice(0, Math.max(1, Math.min(5, maxJobs)));
  }

  acknowledgeJobExecution(
    job: DouyinReplyDispatchJob,
    outcome: 'SENT' | 'SEND_FAILED',
    now = Date.now()
  ): { ok: boolean; reason?: string } {
    const parsedJob = DouyinReplyDispatchJobSchema.parse(job);
    const verify = this.receipts.verifyAndConsume(parsedJob, now);
    if (!verify.ok) {
      return verify;
    }
    this.ledger.updateDeliveryState(parsedJob.commentId, outcome, now);
    if (outcome === 'SEND_FAILED') {
      this.ledger.tripCircuit('PAUSED_MANUAL', 'DOM回填发送失败，暂停等待人工巡检', now);
    }
    return { ok: true };
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      return { host: this.host, port: addr.port };
    }

    this.server = http.createServer(async (req, res) => {
      const origin = req.headers.origin;
      if (!isAllowedExtensionOrLoopbackOrigin(origin)) {
        this.sendJson(res, 403, { ok: false, error: 'FORBIDDEN_ORIGIN' });
        return;
      }
      const corsHeaders: Record<string, string> = origin
        ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
          }
        : {};

      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      const urlObj = new URL(req.url ?? '/', `http://${this.host}`);
      const pathname = urlObj.pathname;

      try {
        if (req.method === 'POST' && pathname === '/api/pair/request') {
          const pair = this.createPairingRequest();
          // Intentionally only returns requestId + expiresAt over HTTP; 6-digit code stays on local Studio/terminal!
          this.sendJson(
            res,
            200,
            { ok: true, requestId: pair.requestId, expiresAt: pair.expiresAt },
            corsHeaders
          );
          return;
        }

        if (req.method === 'POST' && pathname === '/api/pair/claim') {
          const body = (await this.readJson(req)) as { requestId?: string; code?: string };
          const token = this.claimPairingToken(String(body.requestId ?? ''), String(body.code ?? ''));
          if (!token) {
            this.sendJson(res, 401, { ok: false, error: 'PAIRING_NOT_APPROVED_OR_EXPIRED' }, corsHeaders);
            return;
          }
          this.sendJson(res, 200, { ok: true, extensionToken: token }, corsHeaders);
          return;
        }

        // All /api/patrol/* endpoints require a paired bearer token
        if (pathname.startsWith('/api/patrol/')) {
          if (!this.isAuthorized(req)) {
            this.sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED_EXTENSION_TOKEN' }, corsHeaders);
            return;
          }

          if (req.method === 'GET' && pathname === '/api/patrol/status') {
            this.sendJson(
              res,
              200,
              {
                ok: true,
                dryRun: this.dryRun,
                queuedJobs: this.dispatchQueue.length,
                hitlTickets: this.hitlTickets.length,
                stats: this.ledger.getStats()
              },
              corsHeaders
            );
            return;
          }

          if (req.method === 'GET' && pathname === '/api/patrol/recent') {
            const limitParam = Number(urlObj.searchParams.get('limit') ?? '15');
            const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 15;
            this.sendJson(
              res,
              200,
              {
                ok: true,
                dryRun: this.dryRun,
                stats: this.ledger.getStats(),
                entries: this.ledger.listRecentEntries(limit)
              },
              corsHeaders
            );
            return;
          }

          if (req.method === 'POST' && pathname === '/api/patrol/heartbeat') {
            const health = DouyinEnvironmentHealthSchema.parse(await this.readJson(req));
            if (health.captchaDetected) {
              this.ledger.tripCircuit('PAUSED_CAPTCHA', '检测到抖音验证码滑块弹窗，立即熔断停机');
            } else if (health.authExpired) {
              this.ledger.tripCircuit('PAUSED_AUTH', '检测到创作者中心登录态过期，等待人工扫码');
            }
            this.sendJson(
              res,
              200,
              { ok: true, circuit: this.ledger.getCircuitStatus(), dryRun: this.dryRun },
              corsHeaders
            );
            return;
          }

          if (req.method === 'POST' && pathname === '/api/patrol/ingest') {
            const body = (await this.readJson(req)) as { comments?: DouyinCommentSnapshot[] };
            const summary = await this.ingestPatrolBatch(body.comments ?? []);
            this.sendJson(res, 200, { ok: true, ...summary }, corsHeaders);
            return;
          }

          if (req.method === 'POST' && pathname === '/api/patrol/pull-jobs') {
            const jobs = this.pullReadyJobs(5);
            this.sendJson(res, 200, { ok: true, jobs }, corsHeaders);
            return;
          }

          if (req.method === 'POST' && pathname === '/api/patrol/ack') {
            const body = (await this.readJson(req)) as {
              job: DouyinReplyDispatchJob;
              outcome: 'SENT' | 'SEND_FAILED';
            };
            const ack = this.acknowledgeJobExecution(body.job, body.outcome);
            this.sendJson(res, ack.ok ? 200 : 403, ack, corsHeaders);
            return;
          }
        }

        this.sendJson(res, 404, { ok: false, error: 'NOT_FOUND' }, corsHeaders);
      } catch (err) {
        this.sendJson(
          res,
          400,
          { ok: false, error: err instanceof Error ? err.message : 'BAD_REQUEST' },
          corsHeaders
        );
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.configuredPort, this.host, () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    return { host: this.host, port: addr.port };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ')) return false;
    const token = auth.slice('Bearer '.length).trim();
    return this.activeExtensionTokens.has(token);
  }

  private async readJson(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 512 * 1024) {
        throw new Error('PAYLOAD_TOO_LARGE');
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : {};
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {}
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    });
    res.end(body);
  }
}
