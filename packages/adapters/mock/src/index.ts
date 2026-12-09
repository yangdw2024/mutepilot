import crypto from 'node:crypto';
import {
  getFeishuCapabilities,
  type CanonicalMessage,
  type ChannelAdapter,
  type ChannelCapabilities,
  type GatewayEvent,
  type GroupMetaSnapshot,
  type HitlCardIR,
  type InteractionAckPayload,
  type MediaDownloadResult,
  type OutboundReplyIR,
  type PlatformId,
  type SendMessageReceipt
} from '@group-agent/core';

export class MockChannelAdapter implements ChannelAdapter {
  readonly platform: PlatformId;
  private handler?: (event: GatewayEvent) => Promise<void>;
  private readonly groups = new Map<string, GroupMetaSnapshot>();
  private readonly userGroups = new Map<string, string[]>();
  private readonly recentHistory = new Map<string, CanonicalMessage[]>();
  private readonly capabilityFactory: (isExternal: boolean) => ChannelCapabilities;

  public readonly sentReplies: OutboundReplyIR[] = [];
  public readonly sentCards: Array<{ handle: string; card: HitlCardIR }> = [];
  public readonly cardUpdates: Array<{ handle: string; card: HitlCardIR }> = [];
  public readonly acks: Array<{ token: string; ack: InteractionAckPayload }> = [];

  constructor(opts: {
    platform?: PlatformId;
    capabilityFactory?: (isExternal: boolean) => ChannelCapabilities;
  } = {}) {
    this.platform = opts.platform ?? 'feishu';
    this.capabilityFactory = opts.capabilityFactory ?? ((ext) => getFeishuCapabilities(ext));
  }

  registerGroup(meta: GroupMetaSnapshot): void {
    this.groups.set(meta.groupId, meta);
    for (const uid of meta.memberUserIds) {
      const curr = new Set(this.userGroups.get(uid) ?? []);
      curr.add(meta.groupId);
      this.userGroups.set(uid, [...curr]);
    }
  }

  seedRecentMessages(groupId: string, messages: CanonicalMessage[]): void {
    this.recentHistory.set(groupId, [...messages]);
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async healthCheck() {
    return { ok: true, latencyMs: 1, detail: `mock:${this.platform}` };
  }

  async getCapabilities(scope?: { groupId?: string; isExternalGroup?: boolean }): Promise<ChannelCapabilities> {
    const ext =
      scope?.isExternalGroup ??
      (scope?.groupId ? this.groups.get(scope.groupId)?.isExternalGroup ?? false : false);
    return this.capabilityFactory(ext);
  }

  onEvent(handler: (event: GatewayEvent) => Promise<void>): void {
    this.handler = handler;
  }

  async emit(event: GatewayEvent): Promise<void> {
    if (this.handler) await this.handler(event);
  }

  async fetchGroupMeta(groupId: string): Promise<GroupMetaSnapshot> {
    return (
      this.groups.get(groupId) ?? {
        groupId,
        name: `测试群(${groupId})`,
        roleDescription: '研发答疑与纪要助手',
        isExternalGroup: false,
        adminUserIds: ['u_admin'],
        memberUserIds: ['u_admin', 'u_zhang', 'u_zhao'],
        allowedProjectIds: []
      }
    );
  }

  async fetchUserActiveGroupIds(userId: string): Promise<string[]> {
    return [...(this.userGroups.get(userId) ?? [])];
  }

  async fetchRecentMessages(groupId: string, opts: { limit: number }): Promise<CanonicalMessage[]> {
    return (this.recentHistory.get(groupId) ?? []).slice(-opts.limit);
  }

  async downloadMedia(_groupId: string, _msgId: string, mediaHandle: string): Promise<MediaDownloadResult> {
    const buf = Buffer.from(`mock-media:${mediaHandle}`, 'utf8');
    return {
      buffer: buf,
      mimeType: 'image/png',
      fileName: `${mediaHandle}.png`,
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  }

  async sendReply(ir: OutboundReplyIR): Promise<SendMessageReceipt> {
    this.sentReplies.push(ir);
    return {
      platformMsgId: `pm_${this.sentReplies.length}`,
      threadId: ir.preferThread ? (ir.threadId ?? ir.replyToMsgId ?? `th_${this.sentReplies.length}`) : undefined,
      sentAt: Date.now()
    };
  }

  async sendHitlCard(card: HitlCardIR): Promise<SendMessageReceipt> {
    const handle = `card_${this.sentCards.length + 1}`;
    this.sentCards.push({ handle, card: structuredClone(card) });
    return {
      platformMsgId: handle,
      updatableHandle: handle,
      sentAt: Date.now()
    };
  }

  async updateHitlCard(updatableHandle: string, card: HitlCardIR): Promise<boolean> {
    this.cardUpdates.push({ handle: updatableHandle, card: structuredClone(card) });
    return true;
  }

  async ackInteraction(interactionToken: string, ack: InteractionAckPayload): Promise<void> {
    this.acks.push({ token: interactionToken, ack });
  }
}
