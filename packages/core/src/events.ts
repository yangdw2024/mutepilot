import type { CanonicalMessage } from './canonical.js';
import type { PlatformId } from './capabilities.js';

export interface EventEnvelope {
  eventId: string;
  platform: PlatformId;
  tenantId: string;
  occurredAt: number;
  receivedAt: number;
  ingestChannel: 'realtime' | 'archive_backfill' | 'h5_bridge';
}

export type GatewayEvent =
  | (EventEnvelope & {
      type: 'message.created';
      message: CanonicalMessage;
      isBotMentioned: boolean;
      isReplyToBot: boolean;
      replyToCardActionId?: string;
    })
  | (EventEnvelope & {
      type: 'message.recalled';
      groupId: string;
      threadId?: string;
      recalledMsgId: string;
      operatorUserId?: string;
    })
  | (EventEnvelope & {
      type: 'message.edited';
      message: CanonicalMessage;
    })
  | (EventEnvelope & {
      type: 'group.membership_changed';
      groupId: string;
      changeType: 'member_joined' | 'member_left' | 'external_flag_changed';
      affectedUserIds: string[];
      isExternalGroupNow: boolean;
    })
  | (EventEnvelope & {
      type: 'hitl.action_submitted';
      groupId: string;
      threadId?: string;
      actionId: string;
      shortCode?: string;
      operation: 'approve' | 'reject' | 'edit_submit';
      clickerUserId: string;
      editedFields?: Record<string, unknown>;
      interactionToken?: string;
    });
