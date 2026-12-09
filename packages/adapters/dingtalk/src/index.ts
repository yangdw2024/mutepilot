import crypto from 'node:crypto';
import {
  getDingTalkCapabilities,
  type CanonicalMessage,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ContentBlock,
  type GatewayEvent,
  type GroupMetaSnapshot,
  type HitlCardIR,
  type InteractionAckPayload,
  type MediaDownloadResult,
  type OutboundReplyIR,
  type SendMessageReceipt
} from '@group-agent/core';

export * from './crypto.js';

export interface DingTalkAdapterConfig {
  tenantId?: string;
  appSecret?: string;
  cardCallbackSecret?: string;
  robotCode?: string;
  botNames?: string[];
  postMentionBackfillDelayMs?: number;
}

export interface DingTalkRobotWebhookPayload {
  msgId: string;
  createAt?: number;
  conversationId: string;
  conversationType?: '1' | '2' | string;
  conversationTitle?: string;
  senderStaffId?: string;
  senderId?: string;
  senderNick?: string;
  chatbotUserId?: string;
  isInAtList?: boolean;
  atUsers?: Array<{ dingtalkId?: string; staffId?: string }>;
  msgtype: 'text' | 'picture' | 'richText' | 'file' | string;
  text?: { content?: string };
  content?: {
    downloadCode?: string;
    fileName?: string;
    richText?: Array<{ text?: string; downloadCode?: string; type?: string }>;
  };
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
}

export interface DingTalkCardCallbackPayload {
  outTrackId: string;
  corpId?: string;
  userId: string;
  conversationId?: string;
  /** Official DingTalk card callback JSON string: { cardPrivateData: { actionIds, params } } */
  content?: string;
  /** Alternative pre-parsed value object */
  value?: {
    actionId?: string;
    op?: 'approve' | 'reject' | 'edit_submit';
    editedFields?: Record<string, unknown>;
  };
}

export function buildDingTalkAiCard(card: HitlCardIR): Record<string, unknown> {
  const isPending = card.status === 'PENDING_APPROVAL';
  const markdownLines = [
    `### [${card.status} · ${card.riskTier}] ${card.title}`,
    `**发起人：** ${card.initiatorDisplay}`,
    `**可审批人：** ${card.allowedApproverDisplays.join(' / ')}`,
    ...card.summaryFields.map((f) => `- **${f.label}：** ${f.value}`)
  ];
  if (card.taintWarning) {
    markdownLines.unshift(`> ⚠️ **安全警告：** ${card.taintWarning}`);
  }
  if (card.resultBanner) {
    markdownLines.push(
      `\n${card.resultBanner.ok ? '✅' : '⛔'} **${card.resultBanner.text}**${
        card.resultBanner.externalUrl ? ` [查看详情](${card.resultBanner.externalUrl})` : ''
      }`
    );
  }

  return {
    cardData: {
      cardParamMap: {
        title: `[${card.riskTier}] ${card.title}`,
        status: card.status,
        markdown: markdownLines.join('\n'),
        showActions: String(isPending),
        approveParams: JSON.stringify({ actionId: card.actionId, op: 'approve' }),
        rejectParams: JSON.stringify({ actionId: card.actionId, op: 'reject' })
      }
    }
  };
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly platform = 'dingtalk' as const;
  private readonly tenantId: string;
  private readonly appSecret?: string;
  private readonly cardCallbackSecret?: string;
  private readonly botNames: string[];
  private readonly postMentionBackfillDelayMs?: number;
  private handler?: (event: GatewayEvent) => Promise<void>;

  private readonly sessionWebhooks = new Map<string, { url: string; expiresAt: number }>();
  private readonly pendingAcks = new Map<string, InteractionAckPayload>();
  public readonly sentReplies: OutboundReplyIR[] = [];
  public readonly sentCards: Array<{ handle: string; card: HitlCardIR }> = [];
  public readonly cardUpdates: Array<{
    handle: string;
    card: HitlCardIR;
    aiCard: Record<string, unknown>;
  }> = [];

  constructor(opts: DingTalkAdapterConfig = {}) {
    this.tenantId = opts.tenantId ?? 'tnt_default';
    this.appSecret = opts.appSecret;
    this.cardCallbackSecret = opts.cardCallbackSecret ?? opts.appSecret;
    this.botNames = opts.botNames ?? ['助手', 'Bot', 'AI助手'];
    this.postMentionBackfillDelayMs = opts.postMentionBackfillDelayMs;
  }

  getAppSecret(): string | undefined {
    return this.appSecret;
  }

  getCardCallbackSecret(): string | undefined {
    return this.cardCallbackSecret;
  }

  getSessionWebhook(conversationId: string): string | undefined {
    const entry = this.sessionWebhooks.get(conversationId);
    if (!entry) return undefined;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) return undefined;
    return entry.url;
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async healthCheck() {
    return {
      ok: true,
      latencyMs: 2,
      detail: this.appSecret ? 'dingtalk-webhook-hmac-ready' : 'dingtalk-stream-ready'
    };
  }

  async getCapabilities(scope?: { isExternalGroup?: boolean }): Promise<ChannelCapabilities> {
    const caps = getDingTalkCapabilities(Boolean(scope?.isExternalGroup));
    if (this.postMentionBackfillDelayMs !== undefined) caps.ingest.postMentionBackfillDelayMs = this.postMentionBackfillDelayMs;
    return caps;
  }

  onEvent(handler: (event: GatewayEvent) => Promise<void>): void {
    this.handler = handler;
  }

  async fetchGroupMeta(groupId: string): Promise<GroupMetaSnapshot> {
    return {
      groupId,
      name: `钉钉群(${groupId})`,
      roleDescription: '钉钉研发协作助手',
      isExternalGroup: groupId.startsWith('ext_'),
      adminUserIds: ['u_admin'],
      memberUserIds: ['u_admin'],
      allowedProjectIds: []
    };
  }

  async fetchUserActiveGroupIds(): Promise<string[]> {
    return [];
  }

  async fetchRecentMessages(): Promise<CanonicalMessage[]> {
    return [];
  }

  async downloadMedia(_groupId: string, _msgId: string, mediaHandle: string): Promise<MediaDownloadResult> {
    const buf = Buffer.from(`dingtalk-media:${mediaHandle}`, 'utf8');
    return {
      buffer: buf,
      mimeType: 'application/octet-stream',
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  }

  async sendReply(ir: OutboundReplyIR): Promise<SendMessageReceipt> {
    this.sentReplies.push(ir);
    return {
      platformMsgId: `dt_${crypto.randomUUID().slice(0, 10)}`,
      sentAt: Date.now(),
      deliveredMode: ir.channelType === 'dm' ? 'dingtalk_dm' : 'dingtalk_markdown'
    };
  }

  async sendHitlCard(card: HitlCardIR): Promise<SendMessageReceipt> {
    const id = `dt_card_${card.actionId}`;
    this.sentCards.push({ handle: id, card: structuredClone(card) });
    return {
      platformMsgId: id,
      updatableHandle: id,
      sentAt: Date.now(),
      deliveredMode: 'dingtalk_ai_card'
    };
  }

  async updateHitlCard(updatableHandle: string, card: HitlCardIR): Promise<boolean> {
    this.cardUpdates.push({
      handle: updatableHandle,
      card: structuredClone(card),
      aiCard: buildDingTalkAiCard(card)
    });
    return true;
  }

  async ackInteraction(interactionToken: string, ack: InteractionAckPayload): Promise<void> {
    this.pendingAcks.set(interactionToken, ack);
  }

  consumeInteractionAck(interactionToken: string): InteractionAckPayload | undefined {
    const ack = this.pendingAcks.get(interactionToken);
    this.pendingAcks.delete(interactionToken);
    return ack;
  }

  /**
   * Normalizes a DingTalk outgoing robot HTTP webhook JSON payload into a GatewayEvent.
   */
  async ingestRobotCallback(payload: DingTalkRobotWebhookPayload): Promise<{ event?: GatewayEvent }> {
    if (payload.sessionWebhook) {
      this.sessionWebhooks.set(payload.conversationId, {
        url: payload.sessionWebhook,
        expiresAt: payload.sessionWebhookExpiredTime ?? Date.now() + 3600_000
      });
    }

    const blocks: ContentBlock[] = [];
    let plainText = '';

    if (payload.msgtype === 'text') {
      plainText = (payload.text?.content ?? '').trim();
      blocks.push({ type: 'text', text: plainText });
    } else if (payload.msgtype === 'picture') {
      const code = payload.content?.downloadCode ?? `dt_img_${payload.msgId}`;
      blocks.push({
        type: 'image',
        artifactId: code.slice(-8),
        category: 'screenshot_code_or_ui',
        fastDigest: '钉钉图片待OCR',
        width: 1024,
        height: 768,
        mediaHandle: code
      });
    } else if (payload.msgtype === 'richText') {
      const parts = payload.content?.richText ?? [];
      const texts: string[] = [];
      for (const part of parts) {
        if (part.text) texts.push(part.text);
        else if (part.downloadCode) {
          blocks.push({
            type: 'image',
            artifactId: part.downloadCode.slice(-8),
            category: 'screenshot_code_or_ui',
            fastDigest: '钉钉富文本图片待OCR',
            width: 1024,
            height: 768,
            mediaHandle: part.downloadCode
          });
        }
      }
      plainText = texts.join(' ').trim();
      if (plainText) blocks.unshift({ type: 'text', text: plainText });
    } else if (payload.msgtype === 'file') {
      const code = payload.content?.downloadCode ?? `dt_file_${payload.msgId}`;
      const fileName = payload.content?.fileName ?? 'attachment.bin';
      const ext = fileName.includes('.') ? fileName.split('.').pop() ?? '' : '';
      blocks.push({
        type: 'file',
        artifactId: code.slice(-8),
        fileName,
        ext,
        sizeBytes: 1024,
        metaSummary: `钉钉文件 (${ext || 'bin'})`,
        mediaHandle: code
      });
    } else {
      return {};
    }

    const isBotMentioned =
      Boolean(payload.isInAtList) ||
      Boolean(
        payload.chatbotUserId &&
          payload.atUsers?.some(
            (u) => u.dingtalkId === payload.chatbotUserId || u.staffId === payload.chatbotUserId
          )
      ) ||
      this.botNames.some((n) => plainText.includes(`@${n}`));

    const senderUserId = payload.senderStaffId || payload.senderId || 'unknown';
    const occurredAt = payload.createAt ?? Date.now();

    const ev: GatewayEvent = {
      eventId: `dt_${payload.msgId}`,
      platform: 'dingtalk',
      tenantId: this.tenantId,
      occurredAt,
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned,
      isReplyToBot: false,
      message: {
        msgId: payload.msgId,
        tenantId: this.tenantId,
        groupId: payload.conversationId,
        timestamp: occurredAt,
        sender: {
          userId: senderUserId,
          name: payload.senderNick || senderUserId,
          isBot: false
        },
        status: 'active',
        mentions: isBotMentioned ? ['助手'] : [],
        blocks
      }
    };

    await this.emitNormalized(ev);
    return { event: ev };
  }

  /**
   * Normalizes a DingTalk Interactive/AI Card HTTP callback payload into a hitl.action_submitted event
   * and returns the synchronous card update / toast ACK payload.
   */
  async ingestCardCallback(payload: DingTalkCardCallbackPayload): Promise<{
    event?: GatewayEvent;
    ack?: InteractionAckPayload;
    cardResponse: Record<string, unknown>;
  }> {
    let actionId = payload.value?.actionId ?? '';
    let operation: 'approve' | 'reject' | 'edit_submit' = payload.value?.op ?? 'approve';
    let editedFields = payload.value?.editedFields;

    if (payload.content) {
      try {
        const parsed = JSON.parse(payload.content) as {
          cardPrivateData?: {
            actionIds?: string[];
            params?: {
              actionId?: string;
              op?: 'approve' | 'reject' | 'edit_submit';
              editedFields?: Record<string, unknown>;
            };
          };
        };
        const params = parsed.cardPrivateData?.params;
        if (params?.actionId) actionId = params.actionId;
        if (params?.op) operation = params.op;
        if (params?.editedFields) editedFields = params.editedFields;
      } catch {
        // Ignore malformed content JSON; fall back to outTrackId extraction below
      }
    }

    if (!actionId && payload.outTrackId.startsWith('dt_card_')) {
      actionId = payload.outTrackId.slice('dt_card_'.length);
    }
    if (!actionId) {
      return { cardResponse: {} };
    }

    const interactionToken = payload.outTrackId;
    const ev: GatewayEvent = {
      eventId: `dt_card_${payload.outTrackId}_${payload.userId}_${Date.now()}`,
      platform: 'dingtalk',
      tenantId: this.tenantId,
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'hitl.action_submitted',
      groupId: payload.conversationId || 'dt_default_group',
      actionId,
      operation,
      clickerUserId: payload.userId,
      editedFields,
      interactionToken
    };

    await this.emitNormalized(ev);
    const ack = this.consumeInteractionAck(interactionToken);

    const cardResponse: Record<string, unknown> = {};
    if (ack?.immediateCardUpdate) {
      Object.assign(cardResponse, buildDingTalkAiCard(ack.immediateCardUpdate));
    }
    if (ack?.toast) {
      cardResponse.toast = {
        type: ack.toast.type,
        message: ack.toast.message
      };
    }

    return { event: ev, ack, cardResponse };
  }

  async emitNormalized(event: GatewayEvent): Promise<void> {
    if (this.handler) await this.handler(event);
  }
}
