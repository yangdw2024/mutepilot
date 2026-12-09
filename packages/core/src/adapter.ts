import type { CanonicalMessage } from './canonical.js';
import type { ChannelCapabilities, PlatformId } from './capabilities.js';
import type { GatewayEvent } from './events.js';
import type { HitlCardIR, OutboundReplyIR } from './outbound-ir.js';

export interface GroupMetaSnapshot {
  groupId: string;
  name: string;
  roleDescription: string;
  isExternalGroup: boolean;
  adminUserIds: string[];
  memberUserIds: string[];
  allowedProjectIds: string[];
}

export interface MediaDownloadResult {
  buffer: Buffer;
  mimeType: string;
  fileName?: string;
  sha256: string;
}

export interface SendMessageReceipt {
  platformMsgId: string;
  threadId?: string;
  sentAt: number;
  updatableHandle?: string;
  deliveredMode?: string;
}

export interface InteractionAckPayload {
  toast?: {
    type: 'info' | 'warning' | 'error' | 'success';
    message: string;
  };
  immediateCardUpdate?: HitlCardIR;
}

export interface ChannelAdapter {
  readonly platform: PlatformId;
  start(): Promise<void>;
  stop(): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; latencyMs: number; detail?: string }>;
  getCapabilities(scope?: {
    groupId?: string;
    isExternalGroup?: boolean;
  }): Promise<ChannelCapabilities>;
  onEvent(handler: (event: GatewayEvent) => Promise<void>): void;
  fetchGroupMeta(groupId: string): Promise<GroupMetaSnapshot>;
  fetchUserActiveGroupIds(userId: string): Promise<string[]>;
  fetchRecentMessages?(
    groupId: string,
    opts: { limit: number; beforeMsgId?: string; threadId?: string }
  ): Promise<CanonicalMessage[]>;
  expandMergeForward?(
    groupId: string,
    msgId: string,
    maxDepth: number
  ): Promise<CanonicalMessage[]>;
  downloadMedia(
    groupId: string,
    msgId: string,
    mediaHandle: string
  ): Promise<MediaDownloadResult>;
  sendReply(ir: OutboundReplyIR): Promise<SendMessageReceipt>;
  sendHitlCard(card: HitlCardIR): Promise<SendMessageReceipt>;
  updateHitlCard(
    updatableHandle: string,
    card: HitlCardIR,
    interactionToken?: string
  ): Promise<boolean>;
  ackInteraction?(
    interactionToken: string,
    ack: InteractionAckPayload
  ): Promise<void>;
}
