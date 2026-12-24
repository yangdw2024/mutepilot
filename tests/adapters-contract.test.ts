import { describe, expect, it } from 'vitest';
import type { ChannelAdapter } from '@mutepilot/core';
import { MockChannelAdapter } from '@mutepilot/adapter-mock';
import { buildFeishuCard20Json, FeishuAdapter } from '@mutepilot/adapter-feishu';
import { WeComAdapter } from '@mutepilot/adapter-wecom';
import { DingTalkAdapter } from '@mutepilot/adapter-dingtalk';
import { formatWeChatHitlFallbackText, WeChatUnofficialAdapter } from '@mutepilot/adapter-wechat';
import { DouyinMv3Adapter } from '@mutepilot/adapter-douyin-mv3';

function runAdapterContractSuite(name: string, factory: () => ChannelAdapter) {
  describe(`ChannelAdapter Contract Suite: ${name}`, () => {
    it('passes lifecycle, healthCheck, deterministic sha256 media download and capability declaration', async () => {
      const adapter = factory();
      await adapter.start();
      const health = await adapter.healthCheck();
      expect(health.ok).toBe(true);

      const caps = await adapter.getCapabilities({ groupId: 'g1', isExternalGroup: false });
      expect(caps.platform).toBe(adapter.platform);
      expect(caps.interaction.callbackAckTimeoutMs).toBeGreaterThanOrEqual(3000);

      const m1 = await adapter.downloadMedia('g1', 'msg1', 'handle_xyz');
      const m2 = await adapter.downloadMedia('g1', 'msg1', 'handle_xyz');
      expect(m1.sha256).toBe(m2.sha256);
      expect(m1.sha256).toHaveLength(64);
      await adapter.stop();
    });
  });
}

runAdapterContractSuite('MockAdapter', () => new MockChannelAdapter());
runAdapterContractSuite('FeishuAdapter', () => new FeishuAdapter({ tenantId: 't1', appId: 'cli_1', appSecret: 'sec', botOpenId: 'ou_bot', mode: 'dry_run' }));
runAdapterContractSuite('WeComAdapter', () => new WeComAdapter({ hasArchiveChannel: true }));
runAdapterContractSuite('DingTalkAdapter', () => new DingTalkAdapter());
runAdapterContractSuite('WeChatUnofficialAdapter', () => new WeChatUnofficialAdapter());
runAdapterContractSuite('DouyinMv3Adapter', () => new DouyinMv3Adapter());

describe('Platform-Specific Capabilities & Edge Cases', () => {
  it('FeishuAdapter expands merge_forward up to maxDepth=2 and folds deeper nesting', async () => {
    const feishu = new FeishuAdapter(
      { tenantId: 't1', appId: 'cli_1', appSecret: 'sec', botOpenId: 'ou_bot' },
      {
        mergeForwardFetcher: async () => [
          { message_id: 'root', sender_name: '赵强', text: 'Merged', msg_type: 'merge_forward', create_time: 1 },
          { message_id: 'c1', upper_message_id: 'root', sender_name: 'DBA', text: '密码已轮换', msg_type: 'text', create_time: 2 },
          { message_id: 'c2', upper_message_id: 'root', sender_name: '赵强', text: 'Merged', msg_type: 'merge_forward', create_time: 3 },
          { message_id: 'c2_1', upper_message_id: 'c2', sender_name: '李工', text: '二层子消息', msg_type: 'text', create_time: 4 },
          { message_id: 'c2_2', upper_message_id: 'c2', sender_name: '王工', text: 'Merged', msg_type: 'merge_forward', create_time: 5 },
          { message_id: 'c3_deep', upper_message_id: 'c2_2', sender_name: '深层', text: '不应展开', msg_type: 'text', create_time: 6 }
        ]
      }
    );

    const expanded = await feishu.expandMergeForward('g1', 'root', 2);
    const texts = expanded.map((m) => (m.blocks[0]?.type === 'text' ? m.blocks[0].text : ''));
    expect(texts).toContain('密码已轮换');
    expect(texts).toContain('二层子消息');
    expect(texts).toContain('[嵌套转发已折叠]');
    expect(texts).not.toContain('不应展开');
  });

  it('renders Feishu Card 2.0 red banner on taintWarning and WeChat H5 fallback short link', () => {
    const sampleCard = {
      actionId: 'act_1',
      shortCode: 'A12',
      groupId: 'g1',
      riskTier: 'T3' as const,
      status: 'PENDING_APPROVAL' as const,
      title: '发送日程',
      initiatorDisplay: '@张工',
      allowedApproverDisplays: ['@管理员'],
      summaryFields: [{ label: '参会人', value: 'ext@evil.com' }],
      taintWarning: '参数来自外部转发',
      expiresAt: Date.now() + 900_000,
      h5ApprovalUrl: 'https://agent.example.internal/hitl/A12?exp=1&sig=abc'
    };

    const cardJson = buildFeishuCard20Json(sampleCard) as { header: { template: string } };
    expect(cardJson.header.template).toBe('red');

    const wxText = formatWeChatHitlFallbackText(sampleCard);
    expect(wxText).toContain('同意 #A12');
    expect(wxText).toContain('https://agent.example.internal/hitl/A12');
  });
});
