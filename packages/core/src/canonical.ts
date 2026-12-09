export type MsgStatus = 'active' | 'edited' | 'recalled';

export type ImageCategory = 'sticker' | 'screenshot_code_or_ui' | 'photo' | 'chart';

export type ContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      artifactId: string;
      category: ImageCategory;
      fastDigest: string;
      ocrTruncated?: boolean;
      width: number;
      height: number;
      mediaHandle?: string;
    }
  | {
      type: 'file';
      artifactId: string;
      fileName: string;
      ext: string;
      sizeBytes: number;
      metaSummary: string;
      mediaHandle?: string;
    }
  | {
      type: 'forward_bundle';
      artifactId: string;
      title: string;
      msgCount: number;
      participants: string[];
      timeRange: string;
      depthTruncated: boolean;
      compactBody: string;
    };

export interface SenderInfo {
  userId: string;
  name: string;
  roleTag?: string;
  isBot: boolean;
}

export interface CanonicalMessage {
  msgId: string;
  localSeq?: number;
  tenantId: string;
  groupId: string;
  threadId?: string;
  timestamp: number;
  sender: SenderInfo;
  status: MsgStatus;
  replyToMsgId?: string;
  rootMsgId?: string;
  mentions: string[];
  blocks: ContentBlock[];
  /** True when the message explicitly replies to a bot HITL card or prompt */
  isReplyToHitlCard?: boolean;
  replyToCardActionId?: string;
}

export interface MessageBatch {
  batchId: string;
  traceId: string;
  tenantId: string;
  groupId: string;
  threadId?: string;
  bucketKey: string;
  generationId: number;
  messages: CanonicalMessage[];
  flushReason: 'idle' | 'max_wait' | 'max_size' | 'direct_backfill';
  waitMs: number;
  flushedAt: number;
}
