import crypto from 'node:crypto';
import {
  getDouyinMv3Capabilities,
  type ChannelAdapter,
  type ChannelCapabilities,
  type GatewayEvent,
  type GroupMetaSnapshot,
  type HitlCardIR,
  type MediaDownloadResult,
  type OutboundReplyIR,
  type SendMessageReceipt
} from '@mutepilot/core';
import {
  DouyinMv3BridgeDaemon,
  type DouyinMv3BridgeDaemonOptions,
  type HitlEscalationTicket
} from './bridge-daemon.js';

export interface DouyinMv3AdapterOptions extends DouyinMv3BridgeDaemonOptions {
  tenantId?: string;
  creatorUid?: string;
  /** Default false in unit tests unless startHttpServer=true is passed */
  startHttpServer?: boolean;
}

export class DouyinMv3Adapter implements ChannelAdapter {
  readonly platform = 'douyin_mv3' as const;
  public readonly daemon: DouyinMv3BridgeDaemon;
  public readonly sentHitlNotifications: string[] = [];
  private readonly tenantId: string;
  private readonly creatorUid: string;
  private readonly startHttpServer: boolean;
  private handler?: (event: GatewayEvent) => Promise<void>;
  private boundAddress?: { host: string; port: number };

  constructor(opts: DouyinMv3AdapterOptions = {}) {
    this.tenantId = opts.tenantId ?? 'tenant_douyin';
    this.creatorUid = opts.creatorUid ?? 'creator_owner_uid';
    this.startHttpServer = opts.startHttpServer ?? false;
    this.daemon = new DouyinMv3BridgeDaemon(opts);
  }

  async start(): Promise<void> {
    if (this.startHttpServer) {
      this.boundAddress = await this.daemon.start();
    }
  }

  async stop(): Promise<void> {
    await this.daemon.stop();
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
    const circuit = this.daemon.ledger.getCircuitStatus();
    const ok = circuit.state === 'ACTIVE';
    const modeLabel = this.daemon.isDryRun() ? 'dry-run-shadow' : 'live-dispatch';
    const portInfo = this.boundAddress ? `:${this.boundAddress.port}` : ':in-proc';
    return {
      ok,
      latencyMs: 2,
      detail: `douyin-mv3${portInfo}:${modeLabel}:${circuit.state}`
    };
  }

  async getCapabilities(): Promise<ChannelCapabilities> {
    return getDouyinMv3Capabilities({ dryRun: this.daemon.isDryRun() });
  }

  onEvent(handler: (event: GatewayEvent) => Promise<void>): void {
    this.handler = handler;
  }

  async fetchGroupMeta(groupId: string): Promise<GroupMetaSnapshot> {
    return {
      groupId,
      name: `抖音作品评论区(${groupId})`,
      roleDescription: '赛博接梗守评助手（只读隔离公域沙箱）',
      isExternalGroup: true,
      adminUserIds: [this.creatorUid],
      memberUserIds: [this.creatorUid],
      allowedProjectIds: []
    };
  }

  async fetchUserActiveGroupIds(): Promise<string[]> {
    return [];
  }

  async downloadMedia(
    _groupId: string,
    _msgId: string,
    mediaHandle: string
  ): Promise<MediaDownloadResult> {
    const buf = Buffer.from(`douyin-media:${mediaHandle}`, 'utf8');
    return {
      buffer: buf,
      mimeType: 'image/jpeg',
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  }

  async sendReply(ir: OutboundReplyIR): Promise<SendMessageReceipt> {
    const commentId = ir.replyToMsgId ?? `dyc_manual_${Date.now()}`;
    if (this.daemon.isDryRun()) {
      return {
        platformMsgId: `dy_dryrun_${commentId}`,
        threadId: ir.threadId,
        sentAt: Date.now(),
        deliveredMode: 'douyin_mv3_dry_run'
      };
    }
    const job = this.daemon.receipts.issueJob({
      commentId,
      videoId: ir.targetId,
      approvedReply: ir.fullMarkdown.slice(0, 60)
    });
    return {
      platformMsgId: job.jobId,
      threadId: ir.threadId,
      sentAt: Date.now(),
      updatableHandle: job.hmacReceipt,
      deliveredMode: 'douyin_mv3_hmac_queued'
    };
  }

  /**
   * CRITICAL SECURITY INVARIANT:
   * HITL approval cards (T2 business/after-sales tickets) NEVER post to Douyin public comments.
   * They route strictly to the private owner notification sink (Feishu / Silkline PWA).
   */
  async sendHitlCard(card: HitlCardIR): Promise<SendMessageReceipt> {
    const ownerSummary = `[抖音守评人工审批 · ${card.riskTier}] ${card.title} (#${card.shortCode})`;
    this.sentHitlNotifications.push(ownerSummary);
    return {
      platformMsgId: `dy_owner_hitl_${this.sentHitlNotifications.length}`,
      sentAt: Date.now(),
      deliveredMode: 'owner_private_hitl_sink'
    };
  }

  async updateHitlCard(): Promise<boolean> {
    return false;
  }

  async emitTicketAsGatewayEvent(ticket: HitlEscalationTicket): Promise<void> {
    if (!this.handler) return;
    const now = Date.now();
    await this.handler({
      eventId: `evt_${ticket.ticketId}`,
      platform: 'douyin_mv3',
      tenantId: this.tenantId,
      occurredAt: ticket.createdAt,
      receivedAt: now,
      ingestChannel: 'h5_bridge',
      type: 'message.created',
      isBotMentioned: false,
      isReplyToBot: false,
      message: {
        msgId: ticket.commentId,
        tenantId: this.tenantId,
        groupId: ticket.videoId,
        timestamp: ticket.createdAt,
        sender: {
          userId: ticket.authorUid,
          name: ticket.authorName,
          isBot: false
        },
        status: 'active',
        mentions: [],
        blocks: [{ type: 'text', text: ticket.rawText }]
      }
    });
  }
}
