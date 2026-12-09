import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayEvent } from '@group-agent/core';
import {
  FeishuAdapter,
  type FeishuSdkClientLike,
  type FeishuWsClientLike
} from '@group-agent/adapter-feishu';

function createMockSdk() {
  const createdMessages: Array<Record<string, unknown>> = [];
  const repliedMessages: Array<Record<string, unknown>> = [];
  const patchedMessages: Array<Record<string, unknown>> = [];
  const ephemeralCalls: Array<Record<string, unknown>> = [];
  let wsStarted = false;
  let wsClosed = false;

  const sdkClient: FeishuSdkClientLike = {
    im: {
      v1: {
        message: {
          create: vi.fn(async (payload) => {
            createdMessages.push(payload);
            return { code: 0, data: { message_id: `om_create_${createdMessages.length}` } };
          }),
          reply: vi.fn(async (payload) => {
            repliedMessages.push(payload);
            return {
              code: 0,
              data: {
                message_id: `om_reply_${repliedMessages.length}`,
                thread_id: payload.data.reply_in_thread ? 'omt_thread_1' : undefined
              }
            };
          }),
          patch: vi.fn(async (payload) => {
            patchedMessages.push(payload);
            return { code: 0 };
          }),
          get: vi.fn(async () => ({
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_fwd_root',
                  msg_type: 'merge_forward',
                  create_time: '1700000001000',
                  sender: { id: 'ou_zhao', sender_name: '赵强' },
                  body: { content: 'Merged and Forwarded Message' }
                },
                {
                  message_id: 'om_fwd_child_1',
                  upper_message_id: 'om_fwd_root',
                  msg_type: 'text',
                  create_time: '1700000002000',
                  sender: { id: 'ou_dba', sender_name: 'DBA' },
                  body: { content: JSON.stringify({ text: '测试库密码已轮换至 Vault /secret/test/db' }) }
                }
              ]
            }
          }))
        },
        messageResource: {
          get: vi.fn(async () => ({
            getReadableStream: () => Readable.from([Buffer.from('fake-png-binary')]),
            headers: { 'content-type': 'image/png' }
          }))
        },
        chat: {
          get: vi.fn(async ({ path }) => ({
            code: 0,
            data: {
              name: path.chat_id === 'oc_ext' ? '外部客户交付群' : '核心研发群',
              description: '研发答疑与纪要',
              external: path.chat_id === 'oc_ext',
              owner_id: 'ou_owner',
              user_manager_id_list: ['ou_admin']
            }
          }))
        }
      }
    },
    request: vi.fn(async (opts: Record<string, unknown>) => {
      ephemeralCalls.push(opts);
      return { code: 0 };
    }) as unknown as FeishuSdkClientLike['request']
  };

  let registeredDispatcher: { invoke?: Function; handles?: Map<string, Function> } | undefined;
  const wsClient: FeishuWsClientLike = {
    start: vi.fn(async ({ eventDispatcher }) => {
      wsStarted = true;
      registeredDispatcher = eventDispatcher as unknown as typeof registeredDispatcher;
    }),
    close: vi.fn(() => {
      wsClosed = true;
    }),
    getConnectionStatus: () => ({ connected: wsStarted && !wsClosed })
  };

  return {
    sdkClient,
    wsClient,
    createdMessages,
    repliedMessages,
    patchedMessages,
    ephemeralCalls,
    getDispatcher: () => registeredDispatcher,
    isStarted: () => wsStarted,
    isClosed: () => wsClosed
  };
}

describe('FeishuAdapter with real @larksuiteoapi/node-sdk EventDispatcher & WSClient wiring', () => {
  it('starts WSClient, registers all 5 Feishu event/callback handlers, and bridges events cleanly', async () => {
    const mocks = createMockSdk();
    const adapter = new FeishuAdapter(
      {
        tenantId: 'tnt_acme',
        appId: 'cli_real_app',
        appSecret: 'sec_real',
        botOpenId: 'ou_bot_1',
        mode: 'live'
      },
      { sdkClient: mocks.sdkClient, wsClient: mocks.wsClient }
    );

    const events: GatewayEvent[] = [];
    adapter.onEvent(async (ev) => {
      events.push(ev);
    });

    await adapter.start();
    expect(mocks.isStarted()).toBe(true);
    const health = await adapter.healthCheck();
    expect(health.detail).toContain('feishu-ws-live(started=true');

    const handles = mocks.getDispatcher()?.handles;
    expect(handles?.has('im.message.receive_v1')).toBe(true);
    expect(handles?.has('im.message.recalled_v1')).toBe(true);
    expect(handles?.has('im.chat.member.user.added_v1')).toBe(true);
    expect(handles?.has('im.chat.member.user.deleted_v1')).toBe(true);
    expect(handles?.has('card.action.trigger')).toBe(true);

    // Trigger im.message.receive_v1 with merge_forward -> automatically calls im.v1.message.get!
    const onReceive = handles!.get('im.message.receive_v1')!;
    await onReceive({
      event_id: 'ev_mf_1',
      event_type: 'im.message.receive_v1',
      sender: { sender_id: { open_id: 'ou_zhao' }, sender_type: 'user' },
      message: {
        message_id: 'om_fwd_root',
        chat_id: 'oc_dev',
        create_time: '1700000003000',
        message_type: 'merge_forward',
        content: '"Merged and Forwarded Message"'
      }
    });

    expect(events).toHaveLength(1);
    const msgEv = events[0]!;
    expect(msgEv.type).toBe('message.created');
    if (msgEv.type === 'message.created') {
      const blk = msgEv.message.blocks[0]!;
      expect(blk.type).toBe('forward_bundle');
      if (blk.type === 'forward_bundle') {
        expect(blk.compactBody).toContain('Vault /secret/test/db');
      }
    }

    // Trigger external member join -> invalidates cache & emits external_flag_changed
    const onMemberAdd = handles!.get('im.chat.member.user.added_v1')!;
    await onMemberAdd({
      event_id: 'ev_ext_join',
      chat_id: 'oc_ext',
      external: true,
      users: [{ user_id: { open_id: 'ou_client' } }]
    });
    expect(events[1]?.type).toBe('group.membership_changed');
    if (events[1]?.type === 'group.membership_changed') {
      expect(events[1].isExternalGroupNow).toBe(true);
    }

    await adapter.stop();
    expect(mocks.isClosed()).toBe(true);
  });

  it('handles Thread replies, Ephemeral privacy cards, Card 2.0 patch, quote-reply HITL detection, and media download', async () => {
    const mocks = createMockSdk();
    const adapter = new FeishuAdapter(
      {
        tenantId: 'tnt_acme',
        appId: 'cli_real_app',
        appSecret: 'sec_real',
        botOpenId: 'ou_bot_1',
        mode: 'live'
      },
      { sdkClient: mocks.sdkClient, wsClient: mocks.wsClient }
    );

    // 1. Fetch group meta via im.v1.chat.get
    const extMeta = await adapter.fetchGroupMeta('oc_ext');
    expect(extMeta.isExternalGroup).toBe(true);
    expect(extMeta.adminUserIds).toEqual(['ou_owner', 'ou_admin']);

    // 2. Send reply in Thread via im.v1.message.reply
    const threadReceipt = await adapter.sendReply({
      tenantId: 'tnt_acme',
      channelType: 'group',
      targetId: 'oc_dev',
      replyToMsgId: 'om_user_1',
      preferThread: true,
      visibility: 'public',
      compactSummary: '简短结论',
      fullMarkdown: '详细分析内容'
    });
    expect(threadReceipt.deliveredMode).toBe('feishu_thread');
    expect(mocks.repliedMessages).toHaveLength(1);

    // 3. Send requester-only ephemeral card via /open-apis/ephemeral/v1/send
    const ephReceipt = await adapter.sendReply({
      tenantId: 'tnt_acme',
      channelType: 'group',
      targetId: 'oc_dev',
      preferThread: false,
      visibility: 'requester_only',
      requesterUserId: 'ou_zhao',
      compactSummary: '敏感结果',
      fullMarkdown: '代理商联系方式 13812345678'
    });
    expect(ephReceipt.deliveredMode).toBe('feishu_ephemeral_card');
    expect(mocks.ephemeralCalls).toHaveLength(1);

    // 4. Send HITL Card 2.0, detect quote-reply to it, and patch it in place
    const cardReceipt = await adapter.sendHitlCard({
      actionId: 'act_99',
      shortCode: 'A99',
      groupId: 'oc_dev',
      replyToMsgId: 'om_user_1',
      riskTier: 'T2',
      status: 'PENDING_APPROVAL',
      title: '创建 Jira 缺陷单',
      initiatorDisplay: '@张工',
      allowedApproverDisplays: ['@张工', '@赵强'],
      summaryFields: [{ label: '项目', value: 'CORE' }],
      expiresAt: Date.now() + 900_000
    });
    expect(cardReceipt.updatableHandle).toBe('om_reply_2');

    // Quote-replying to the card message should populate replyToCardActionId='act_99'
    const captured: GatewayEvent[] = [];
    adapter.onEvent(async (e) => { captured.push(e); });
    await adapter.ingestRawMessage({
      event_id: 'ev_quote_card',
      sender: { sender_id: { open_id: 'ou_zhang' }, sender_type: 'user' },
      message: {
        message_id: 'om_quote_1',
        parent_id: 'om_reply_2',
        chat_id: 'oc_dev',
        create_time: String(Date.now()),
        message_type: 'text',
        content: JSON.stringify({ text: '优先级改成 P0' })
      }
    });
    expect(captured[0]?.type).toBe('message.created');
    if (captured[0]?.type === 'message.created') {
      expect(captured[0].replyToCardActionId).toBe('act_99');
      expect(captured[0].isReplyToBot).toBe(true);
    }

    const updated = await adapter.updateHitlCard('om_reply_2', {
      actionId: 'act_99',
      shortCode: 'A99',
      groupId: 'oc_dev',
      riskTier: 'T2',
      status: 'SUCCEEDED',
      title: '创建 Jira 缺陷单',
      initiatorDisplay: '@张工',
      allowedApproverDisplays: ['@张工', '@赵强'],
      summaryFields: [{ label: '项目', value: 'CORE' }],
      expiresAt: Date.now() + 900_000,
      resultBanner: { ok: true, text: '已创建 CORE-891' }
    });
    expect(updated).toBe(true);
    expect(mocks.patchedMessages).toHaveLength(1);

    // 5. Stream-based media download + sha256
    const media = await adapter.downloadMedia('oc_dev', 'om_user_1', 'img_v3_abc');
    expect(media.mimeType).toBe('image/png');
    expect(media.buffer.toString('utf8')).toBe('fake-png-binary');
    expect(media.sha256).toHaveLength(64);
  });
});
