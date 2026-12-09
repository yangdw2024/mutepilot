import crypto from 'node:crypto';
import {
  getWeChatUnofficialCapabilities,
  type ChannelAdapter,
  type ChannelCapabilities,
  type GatewayEvent,
  type GroupMetaSnapshot,
  type HitlCardIR,
  type MediaDownloadResult,
  type OutboundReplyIR,
  type SendMessageReceipt
} from '@group-agent/core';

export function formatWeChatHitlFallbackText(card: HitlCardIR): string {
  const lines = [
    `[待确认 · ${card.riskTier}] ${card.title}`,
    ...card.summaryFields.slice(0, 3).map((f) => `• ${f.label}：${f.value}`),
    `• 仅限 ${card.allowedApproverDisplays.join(' / ')} 审批（15分钟有效）`
  ];
  if (card.taintWarning) lines.push(`⚠️ ${card.taintWarning}`);
  if (card.h5ApprovalUrl) {
    lines.push(`👉 核对参数或一键确认：${card.h5ApprovalUrl}`);
  }
  lines.push(`（或直接回复：同意 #${card.shortCode} / 取消 #${card.shortCode}）`);
  return lines.join('\n');
}

export class WeChatUnofficialAdapter implements ChannelAdapter {
  readonly platform = 'wechat_unofficial' as const;
  private readonly useTextOnly: boolean;
  private handler?: (event: GatewayEvent) => Promise<void>;
  public readonly sentTexts: string[] = [];

  constructor(opts: { useTextOnly?: boolean } = {}) {
    this.useTextOnly = Boolean(opts.useTextOnly);
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async healthCheck() {
    return { ok: true, latencyMs: 5, detail: 'wechat-degraded-h5-mode' };
  }

  async getCapabilities(): Promise<ChannelCapabilities> {
    return getWeChatUnofficialCapabilities(this.useTextOnly);
  }

  onEvent(handler: (event: GatewayEvent) => Promise<void>): void {
    this.handler = handler;
  }

  async fetchGroupMeta(groupId: string): Promise<GroupMetaSnapshot> {
    return {
      groupId,
      name: `微信群(${groupId})`,
      roleDescription: '低打扰群聊纪要助手',
      isExternalGroup: false,
      adminUserIds: ['u_admin'],
      memberUserIds: ['u_admin'],
      allowedProjectIds: []
    };
  }

  async fetchUserActiveGroupIds(): Promise<string[]> {
    return [];
  }

  async downloadMedia(_groupId: string, _msgId: string, mediaHandle: string): Promise<MediaDownloadResult> {
    const buf = Buffer.from(`wx-media:${mediaHandle}`, 'utf8');
    return { buffer: buf, mimeType: 'image/jpeg', sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  }

  async sendReply(ir: OutboundReplyIR): Promise<SendMessageReceipt> {
    this.sentTexts.push(ir.fullMarkdown);
    return { platformMsgId: `wx_${this.sentTexts.length}`, sentAt: Date.now(), deliveredMode: 'wechat_text' };
  }

  async sendHitlCard(card: HitlCardIR): Promise<SendMessageReceipt> {
    const rendered = formatWeChatHitlFallbackText(card);
    this.sentTexts.push(rendered);
    return {
      platformMsgId: `wx_hitl_${this.sentTexts.length}`,
      sentAt: Date.now(),
      deliveredMode: this.useTextOnly ? 'text_command' : 'h5_approval_link'
    };
  }

  async updateHitlCard(): Promise<boolean> {
    return false;
  }

  async emitNormalized(event: GatewayEvent): Promise<void> {
    if (this.handler) await this.handler(event);
  }
}
