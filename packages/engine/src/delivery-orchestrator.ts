import type {
  ChannelAdapter,
  HitlCardIR,
  OutboundReplyIR,
  SendMessageReceipt
} from '@group-agent/core';
import { scanOutputDlp } from '@group-agent/governance';

/**
 * Capability-driven outbound delivery orchestrator.
 * Automatically degrades Thread -> flat summary, T1 sensitive PII -> Ephemeral/DM/Redacted,
 * and HITL cards -> dynamic card / template card / H5 short link / text command.
 */
export class DeliveryOrchestrator {
  async dispatchReply(
    adapter: ChannelAdapter,
    ir: OutboundReplyIR,
    opts: { isExternalGroup?: boolean; forceDlpCheck?: boolean } = {}
  ): Promise<{ receipt: SendMessageReceipt; dlpDowngraded: boolean; deliveryRoute: string }> {
    const caps = await adapter.getCapabilities({
      groupId: ir.channelType === 'group' ? ir.targetId : undefined,
      isExternalGroup: opts.isExternalGroup
    });

    // 1. Output DLP Check (for T1 sensitive reads or explicit requester_only visibility)
    const dlp = opts.forceDlpCheck ? scanOutputDlp(ir.fullMarkdown) : { hasSensitiveData: false, findings: [], redactedText: ir.fullMarkdown };
    const mustProtectPrivacy = ir.visibility === 'requester_only' || dlp.hasSensitiveData;

    if (mustProtectPrivacy && ir.channelType === 'group') {
      // Priority 1: Native Ephemeral Message inside group
      if (caps.interaction.supportsEphemeralMessage && ir.requesterUserId) {
        const receipt = await adapter.sendReply({ ...ir, visibility: 'requester_only' });
        return { receipt, dlpDowngraded: true, deliveryRoute: 'ephemeral_in_group' };
      }

      // Priority 2: Fallback to DM private message + brief notice in group
      if (caps.interaction.supportsDmFallback && ir.requesterUserId) {
        await adapter.sendReply({
          ...ir,
          channelType: 'dm',
          targetId: ir.requesterUserId,
          preferThread: false,
          visibility: 'requester_only'
        });
        const noticeReceipt = await adapter.sendReply({
          ...ir,
          visibility: 'public',
          compactSummary: `查询结果包含敏感字段（${dlp.findings.join('/') || '受限数据'}），已通过私聊发送给发起人，不在大群公屏展示。`,
          fullMarkdown: `查询结果包含敏感字段（${dlp.findings.join('/') || '受限数据'}），已通过私聊发送给发起人，不在大群公屏展示。`
        });
        return { receipt: noticeReceipt, dlpDowngraded: true, deliveryRoute: 'dm_fallback' };
      }

      // Priority 3: Refuse raw leak, send strictly redacted summary only
      const redactedReceipt = await adapter.sendReply({
        ...ir,
        visibility: 'public',
        compactSummary: `[已脱敏] ${dlp.redactedText.slice(0, caps.content.recommendedMaxReplyChars)}`,
        fullMarkdown: `[已脱敏] ${dlp.redactedText}`
      });
      return { receipt: redactedReceipt, dlpDowngraded: true, deliveryRoute: 'redacted_only' };
    }

    // 2. Thread vs Flat-Group Length Degradation
    if (!caps.content.supportsNativeThread && ir.fullMarkdown.length > caps.content.recommendedMaxReplyChars) {
      const compactBody = ir.detailUrl
        ? `${ir.compactSummary.slice(0, caps.content.recommendedMaxReplyChars)}\n查看完整报告：${ir.detailUrl}`
        : `${ir.compactSummary.slice(0, caps.content.recommendedMaxReplyChars)}…`;

      const receipt = await adapter.sendReply({
        ...ir,
        preferThread: false,
        fullMarkdown: compactBody
      });
      return { receipt, dlpDowngraded: false, deliveryRoute: 'flat_group_compacted' };
    }

    const receipt = await adapter.sendReply({
      ...ir,
      preferThread: caps.content.supportsNativeThread && ir.preferThread
    });
    return {
      receipt,
      dlpDowngraded: false,
      deliveryRoute: caps.content.supportsNativeThread && ir.preferThread ? 'native_thread' : 'flat_group'
    };
  }

  async dispatchHitlCard(
    adapter: ChannelAdapter,
    card: HitlCardIR,
    opts: { isExternalGroup?: boolean } = {}
  ): Promise<{ receipt: SendMessageReceipt; renderMode: string }> {
    const caps = await adapter.getCapabilities({
      groupId: card.groupId,
      isExternalGroup: opts.isExternalGroup
    });
    const receipt = await adapter.sendHitlCard(card);
    return { receipt, renderMode: caps.interaction.hitlMode };
  }

  async tryUpdateHitlCard(
    adapter: ChannelAdapter,
    updatableHandle: string | undefined,
    card: HitlCardIR,
    opts: { interactionToken?: string; isProactiveExpiry?: boolean; isExternalGroup?: boolean } = {}
  ): Promise<boolean> {
    if (!updatableHandle) return false;
    const caps = await adapter.getCapabilities({
      groupId: card.groupId,
      isExternalGroup: opts.isExternalGroup
    });
    if (!caps.interaction.supportsCardInPlaceUpdate) return false;
    if (opts.isProactiveExpiry && !caps.interaction.supportsProactiveExpireUpdate) {
      // e.g. WeCom legacy template cards cannot be proactively updated without callback response_code
      return false;
    }
    return adapter.updateHitlCard(updatableHandle, card, opts.interactionToken);
  }
}
