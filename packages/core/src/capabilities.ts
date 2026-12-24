export type PlatformId = 'feishu' | 'wecom' | 'dingtalk' | 'wechat_unofficial' | 'douyin_mv3';

export type HitlRenderMode =
  | 'native_dynamic_card'
  | 'native_template_card'
  | 'h5_approval_link'
  | 'text_command';

export interface ChannelCapabilities {
  platform: PlatformId;
  ingest: {
    fullGroupStream: boolean;
    hasArchiveBackfillChannel: boolean;
    supportsHistoryBackfill: boolean;
    postMentionBackfillDelayMs: number;
    supportsRecallEvent: boolean;
    supportsEditEvent: boolean;
    supportsMemberChangeEvent: boolean;
    maxBurstReplayAgeSec: number;
  };
  content: {
    supportsDirectFileOnMention: boolean;
    supportsMergeForwardExpand: boolean;
    supportsNativeThread: boolean;
    supportsMultiHopReplyChain: boolean;
    mediaUrlTtlSec: number;
    recommendedMaxReplyChars: number;
  };
  interaction: {
    hitlMode: HitlRenderMode;
    supportsCardInPlaceUpdate: boolean;
    supportsProactiveExpireUpdate: boolean;
    supportsModalParamEdit: boolean;
    supportsEphemeralToast: boolean;
    supportsEphemeralMessage: boolean;
    supportsDmFallback: boolean;
    callbackAckTimeoutMs: number;
  };
  riskControl: {
    maxRepliesPerMinPerGroup: number;
    disallowProactiveCompletely: boolean;
  };
}

export function getFeishuCapabilities(isExternalGroup = false): ChannelCapabilities {
  return {
    platform: 'feishu',
    ingest: {
      fullGroupStream: true,
      hasArchiveBackfillChannel: false,
      supportsHistoryBackfill: true,
      postMentionBackfillDelayMs: 0,
      supportsRecallEvent: true,
      supportsEditEvent: true,
      supportsMemberChangeEvent: true,
      maxBurstReplayAgeSec: 120
    },
    content: {
      supportsDirectFileOnMention: true,
      supportsMergeForwardExpand: true,
      supportsNativeThread: true,
      supportsMultiHopReplyChain: true,
      mediaUrlTtlSec: 0,
      recommendedMaxReplyChars: 1500
    },
    interaction: {
      hitlMode: 'native_dynamic_card',
      supportsCardInPlaceUpdate: true,
      supportsProactiveExpireUpdate: true,
      supportsModalParamEdit: true,
      supportsEphemeralToast: true,
      supportsEphemeralMessage: true,
      supportsDmFallback: !isExternalGroup,
      callbackAckTimeoutMs: 3000
    },
    riskControl: {
      maxRepliesPerMinPerGroup: 20,
      disallowProactiveCompletely: isExternalGroup
    }
  };
}

export function getWeComCapabilities(opts: {
  isExternalGroup?: boolean;
  hasArchiveChannel?: boolean;
} = {}): ChannelCapabilities {
  const isExternal = Boolean(opts.isExternalGroup);
  const hasArchive = Boolean(opts.hasArchiveChannel) && !isExternal;
  return {
    platform: 'wecom',
    ingest: {
      fullGroupStream: false,
      hasArchiveBackfillChannel: hasArchive,
      supportsHistoryBackfill: false,
      postMentionBackfillDelayMs: 0,
      supportsRecallEvent: false,
      supportsEditEvent: false,
      supportsMemberChangeEvent: true,
      maxBurstReplayAgeSec: 120
    },
    content: {
      supportsDirectFileOnMention: true,
      supportsMergeForwardExpand: false,
      supportsNativeThread: false,
      supportsMultiHopReplyChain: false,
      mediaUrlTtlSec: 259200,
      recommendedMaxReplyChars: isExternal ? 180 : 220
    },
    interaction: {
      hitlMode: isExternal ? 'h5_approval_link' : 'native_template_card',
      supportsCardInPlaceUpdate: !isExternal,
      supportsProactiveExpireUpdate: false,
      supportsModalParamEdit: false,
      supportsEphemeralToast: false,
      supportsEphemeralMessage: false,
      supportsDmFallback: !isExternal,
      callbackAckTimeoutMs: 3000
    },
    riskControl: {
      maxRepliesPerMinPerGroup: 15,
      disallowProactiveCompletely: isExternal || !hasArchive
    }
  };
}

export function getDingTalkCapabilities(isExternalGroup = false): ChannelCapabilities {
  return {
    platform: 'dingtalk',
    ingest: {
      fullGroupStream: false,
      hasArchiveBackfillChannel: false,
      supportsHistoryBackfill: true,
      postMentionBackfillDelayMs: 1500,
      supportsRecallEvent: false,
      supportsEditEvent: false,
      supportsMemberChangeEvent: true,
      maxBurstReplayAgeSec: 120
    },
    content: {
      supportsDirectFileOnMention: false,
      supportsMergeForwardExpand: false,
      supportsNativeThread: false,
      supportsMultiHopReplyChain: false,
      mediaUrlTtlSec: 86400,
      recommendedMaxReplyChars: 260
    },
    interaction: {
      hitlMode: 'native_template_card',
      supportsCardInPlaceUpdate: true,
      supportsProactiveExpireUpdate: true,
      supportsModalParamEdit: false,
      supportsEphemeralToast: false,
      supportsEphemeralMessage: false,
      supportsDmFallback: !isExternalGroup,
      callbackAckTimeoutMs: 3000
    },
    riskControl: {
      maxRepliesPerMinPerGroup: 15,
      disallowProactiveCompletely: true
    }
  };
}

export function getWeChatUnofficialCapabilities(useTextOnly = false): ChannelCapabilities {
  return {
    platform: 'wechat_unofficial',
    ingest: {
      fullGroupStream: true,
      hasArchiveBackfillChannel: false,
      supportsHistoryBackfill: false,
      postMentionBackfillDelayMs: 0,
      supportsRecallEvent: true,
      supportsEditEvent: false,
      supportsMemberChangeEvent: false,
      maxBurstReplayAgeSec: 60
    },
    content: {
      supportsDirectFileOnMention: true,
      supportsMergeForwardExpand: false,
      supportsNativeThread: false,
      supportsMultiHopReplyChain: false,
      mediaUrlTtlSec: 0,
      recommendedMaxReplyChars: 160
    },
    interaction: {
      hitlMode: useTextOnly ? 'text_command' : 'h5_approval_link',
      supportsCardInPlaceUpdate: false,
      supportsProactiveExpireUpdate: false,
      supportsModalParamEdit: !useTextOnly,
      supportsEphemeralToast: false,
      supportsEphemeralMessage: false,
      supportsDmFallback: false,
      callbackAckTimeoutMs: 5000
    },
    riskControl: {
      maxRepliesPerMinPerGroup: 4,
      disallowProactiveCompletely: true
    }
  };
}

export function getDouyinMv3Capabilities(opts: { dryRun?: boolean } = {}): ChannelCapabilities {
  const dryRun = opts.dryRun ?? true;
  return {
    platform: 'douyin_mv3',
    ingest: {
      fullGroupStream: true,
      hasArchiveBackfillChannel: false,
      supportsHistoryBackfill: false,
      postMentionBackfillDelayMs: 0,
      supportsRecallEvent: false,
      supportsEditEvent: false,
      supportsMemberChangeEvent: false,
      maxBurstReplayAgeSec: 900
    },
    content: {
      supportsDirectFileOnMention: false,
      supportsMergeForwardExpand: false,
      supportsNativeThread: true,
      supportsMultiHopReplyChain: false,
      mediaUrlTtlSec: 0,
      recommendedMaxReplyChars: 60
    },
    interaction: {
      hitlMode: 'h5_approval_link',
      supportsCardInPlaceUpdate: false,
      supportsProactiveExpireUpdate: false,
      supportsModalParamEdit: false,
      supportsEphemeralToast: false,
      supportsEphemeralMessage: false,
      supportsDmFallback: true,
      callbackAckTimeoutMs: 5000
    },
    riskControl: {
      maxRepliesPerMinPerGroup: dryRun ? 0 : 1,
      disallowProactiveCompletely: false
    }
  };
}

