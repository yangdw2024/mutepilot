import crypto from 'node:crypto';
import {
  getWeComCapabilities,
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
import { parseWeComXml, WXBizMsgCrypt, type WXBizMsgCryptConfig } from './crypto.js';

export * from './crypto.js';

export interface WeComAdapterConfig {
  tenantId?: string;
  hasArchiveChannel?: boolean;
  botNames?: string[];
  crypt?: WXBizMsgCryptConfig;
}

export function buildWeComTemplateCard(card: HitlCardIR): Record<string, unknown> {
  return {
    card_type: 'button_interaction',
    main_title: { title: `[${card.riskTier}] ${card.title}`, desc: `发起人：${card.initiatorDisplay}` },
    horizontal_content_list: card.summaryFields.slice(0, 4).map((f) => ({ keyname: f.label, value: f.value })),
    sub_title_text: card.resultBanner
      ? card.resultBanner.text
      : '如需调整参数，请直接引用回复本卡片说明修改内容',
    button_list:
      card.status === 'PENDING_APPROVAL'
        ? [
            { text: '确认执行', style: 1, key: `approve:${card.actionId}` },
            { text: '取消', style: 2, key: `reject:${card.actionId}` }
          ]
        : []
  };
}

export class WeComAdapter implements ChannelAdapter {
  readonly platform = 'wecom' as const;
  private readonly tenantId: string;
  private readonly hasArchiveChannel: boolean;
  private readonly botNames: string[];
  private readonly crypt?: WXBizMsgCrypt;
  private handler?: (event: GatewayEvent) => Promise<void>;

  private readonly pendingAcks = new Map<string, InteractionAckPayload>();
  public readonly sentReplies: OutboundReplyIR[] = [];
  public readonly sentCards: Array<{ handle: string; card: HitlCardIR }> = [];
  public readonly cardUpdates: Array<{
    handle: string;
    card: HitlCardIR;
    interactionToken?: string;
    templateCard: Record<string, unknown>;
  }> = [];

  constructor(opts: WeComAdapterConfig = {}) {
    this.tenantId = opts.tenantId ?? 'tnt_default';
    this.hasArchiveChannel = Boolean(opts.hasArchiveChannel);
    this.botNames = opts.botNames ?? ['助手', 'Bot', 'AI助手'];
    if (opts.crypt) {
      this.crypt = new WXBizMsgCrypt(opts.crypt);
    }
  }

  getCrypt(): WXBizMsgCrypt | undefined {
    return this.crypt;
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async healthCheck() {
    return {
      ok: true,
      latencyMs: 2,
      detail: this.crypt ? 'wecom-webhook-crypt-ready' : 'wecom-adapter-ready'
    };
  }

  async getCapabilities(scope?: { isExternalGroup?: boolean }): Promise<ChannelCapabilities> {
    return getWeComCapabilities({
      isExternalGroup: scope?.isExternalGroup,
      hasArchiveChannel: this.hasArchiveChannel
    });
  }

  onEvent(handler: (event: GatewayEvent) => Promise<void>): void {
    this.handler = handler;
  }

  async fetchGroupMeta(groupId: string): Promise<GroupMetaSnapshot> {
    return {
      groupId,
      name: `企微群(${groupId})`,
      roleDescription: '企业微信协作助手',
      isExternalGroup: groupId.startsWith('ext_'),
      adminUserIds: ['u_admin'],
      memberUserIds: ['u_admin'],
      allowedProjectIds: []
    };
  }

  async fetchUserActiveGroupIds(): Promise<string[]> {
    return [];
  }

  async downloadMedia(_groupId: string, _msgId: string, mediaHandle: string): Promise<MediaDownloadResult> {
    const buf = Buffer.from(`wecom-media:${mediaHandle}`, 'utf8');
    return {
      buffer: buf,
      mimeType: 'application/octet-stream',
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  }

  async sendReply(ir: OutboundReplyIR): Promise<SendMessageReceipt> {
    this.sentReplies.push(ir);
    return {
      platformMsgId: `wc_${crypto.randomUUID().slice(0, 10)}`,
      sentAt: Date.now(),
      deliveredMode: ir.channelType === 'dm' ? 'wecom_dm' : 'wecom_flat'
    };
  }

  async sendHitlCard(card: HitlCardIR): Promise<SendMessageReceipt> {
    void buildWeComTemplateCard(card);
    const id = `wc_card_${card.actionId}`;
    this.sentCards.push({ handle: id, card: structuredClone(card) });
    return {
      platformMsgId: id,
      updatableHandle: id,
      sentAt: Date.now(),
      deliveredMode: 'wecom_template_card'
    };
  }

  async updateHitlCard(
    updatableHandle: string,
    card: HitlCardIR,
    interactionToken?: string
  ): Promise<boolean> {
    // WeCom template card in-place updates require callback ResponseCode (interactionToken)
    if (!interactionToken) return false;
    const templateCard = buildWeComTemplateCard(card);
    this.cardUpdates.push({
      handle: updatableHandle,
      card: structuredClone(card),
      interactionToken,
      templateCard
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
   * Normalizes a decrypted WeCom callback XML payload into a GatewayEvent and dispatches it.
   * Supports:
   * - text / image / file messages
   * - template_card_event (HITL button clicks with ResponseCode)
   * - change_external_chat (external group membership changes)
   */
  async ingestDecryptedXml(plainXml: string): Promise<{
    event?: GatewayEvent;
    ack?: InteractionAckPayload;
  }> {
    const fields = parseWeComXml(plainXml);
    const msgType = (fields.MsgType ?? '').toLowerCase();
    const createTimeSec = Number(fields.CreateTime ?? '0');
    const occurredAt = createTimeSec > 0 ? createTimeSec * 1000 : Date.now();
    const receivedAt = Date.now();

    if (msgType === 'event') {
      const eventName = (fields.Event ?? '').toLowerCase();

      // 1. Template card button click (HITL approval / rejection)
      if (eventName === 'template_card_event') {
        const eventKey = fields.EventKey ?? '';
        const [rawOp, rawActionId] = eventKey.split(':');
        const operation =
          rawOp === 'approve' || rawOp === 'reject' || rawOp === 'edit_submit'
            ? rawOp
            : 'approve';
        const actionId = rawActionId || fields.TaskId || '';
        const responseCode = fields.ResponseCode ?? `wc_rc_${Date.now()}`;
        const groupId = fields.ChatId || fields.GroupId || 'wc_default_group';
        const clickerUserId = fields.FromUserName || 'unknown';

        if (!actionId) return {};

        const ev: GatewayEvent = {
          eventId: fields.MsgId || `wc_card_${actionId}_${responseCode}`,
          platform: 'wecom',
          tenantId: this.tenantId,
          occurredAt,
          receivedAt,
          ingestChannel: 'realtime',
          type: 'hitl.action_submitted',
          groupId,
          actionId,
          operation,
          clickerUserId,
          interactionToken: responseCode
        };

        await this.emitNormalized(ev);
        const ack = this.consumeInteractionAck(responseCode);
        return { event: ev, ack };
      }

      // 2. External group membership change
      if (eventName === 'change_external_chat') {
        const detail = (fields.UpdateDetail ?? '').toLowerCase();
        const changeType =
          detail === 'del_member'
            ? 'member_left'
            : detail === 'add_member'
              ? 'member_joined'
              : 'external_flag_changed';
        const chatId = fields.ChatId || 'ext_unknown';
        const ev: GatewayEvent = {
          eventId: `wc_ext_${chatId}_${occurredAt}_${detail}`,
          platform: 'wecom',
          tenantId: this.tenantId,
          occurredAt,
          receivedAt,
          ingestChannel: 'realtime',
          type: 'group.membership_changed',
          groupId: chatId,
          changeType,
          affectedUserIds: fields.MemChangeList ? fields.MemChangeList.split(',') : [],
          isExternalGroupNow: true
        };
        await this.emitNormalized(ev);
        return { event: ev };
      }

      return {};
    }

    // Standard message callbacks (text / image / file)
    const blocks: ContentBlock[] = [];
    const msgId = fields.MsgId || `wc_msg_${crypto.randomUUID().slice(0, 10)}`;
    const groupId = fields.ChatId || `dm_${fields.FromUserName || 'unknown'}`;
    const senderUserId = fields.FromUserName || 'unknown';
    let plainText = '';

    if (msgType === 'text') {
      plainText = fields.Content ?? '';
      blocks.push({ type: 'text', text: plainText });
    } else if (msgType === 'image') {
      const mediaId = fields.MediaId || `img_${msgId}`;
      blocks.push({
        type: 'image',
        artifactId: mediaId.slice(-8),
        category: 'screenshot_code_or_ui',
        fastDigest: fields.PicUrl ? `WeCom image (${fields.PicUrl})` : '企微图片待OCR',
        width: 1024,
        height: 768,
        mediaHandle: mediaId
      });
    } else if (msgType === 'file') {
      const mediaId = fields.MediaId || `file_${msgId}`;
      const fileName = fields.FileName || 'attachment.bin';
      const ext = fileName.includes('.') ? fileName.split('.').pop() ?? '' : '';
      blocks.push({
        type: 'file',
        artifactId: mediaId.slice(-8),
        fileName,
        ext,
        sizeBytes: Number(fields.FileSize ?? 1024),
        metaSummary: `企微文件 (${ext || 'bin'})`,
        mediaHandle: mediaId
      });
    } else {
      return {};
    }

    const isBotMentioned =
      fields.IsAtBot === '1' ||
      this.botNames.some((name) => plainText.includes(`@${name}`));

    const ev: GatewayEvent = {
      eventId: `wc_${msgId}`,
      platform: 'wecom',
      tenantId: this.tenantId,
      occurredAt,
      receivedAt,
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned,
      isReplyToBot: false,
      message: {
        msgId,
        tenantId: this.tenantId,
        groupId,
        timestamp: occurredAt,
        sender: {
          userId: senderUserId,
          name: fields.FromUserNick || senderUserId,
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

  /** Helper for emitting normalized events from HTTP webhook or archive sync worker */
  async emitNormalized(event: GatewayEvent): Promise<void> {
    if (this.handler) await this.handler(event);
  }
}
