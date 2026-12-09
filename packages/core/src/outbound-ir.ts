export interface OutboundReplyIR {
  tenantId: string;
  channelType: 'group' | 'dm';
  targetId: string;
  replyToMsgId?: string;
  threadId?: string;
  preferThread: boolean;
  visibility: 'public' | 'requester_only';
  requesterUserId?: string;
  compactSummary: string;
  fullMarkdown: string;
  detailUrl?: string;
}

export type HitlCardStatus =
  | 'PENDING_APPROVAL'
  | 'EXECUTING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'REJECTED'
  | 'SUPERSEDED'
  | 'EXPIRED';

export interface HitlCardIR {
  actionId: string;
  shortCode: string;
  groupId: string;
  threadId?: string;
  replyToMsgId?: string;
  riskTier: 'T2' | 'T3';
  status: HitlCardStatus;
  title: string;
  initiatorDisplay: string;
  allowedApproverDisplays: string[];
  summaryFields: Array<{ label: string; value: string }>;
  taintWarning?: string;
  expiresAt: number;
  editableFieldsSchema?: Array<{ key: string; label: string; currentValue: string }>;
  h5ApprovalUrl?: string;
  resultBanner?: { ok: boolean; text: string; externalUrl?: string };
}
