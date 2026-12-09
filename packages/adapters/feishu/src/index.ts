import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import * as lark from '@larksuiteoapi/node-sdk';
import {
  getFeishuCapabilities,
  type CanonicalMessage,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ContentBlock,
  type GatewayEvent,
  type GroupMetaSnapshot,
  type HitlCardIR,
  type InteractionAckPayload,
  type MediaDownloadResult,
  type OutboundReplyIR,
  type SendMessageReceipt
} from '@group-agent/core';

export interface FeishuAdapterConfig {
  tenantId: string;
  appId: string;
  appSecret: string;
  botOpenId: string;
  domain?: 'feishu' | 'lark' | string;
  verificationToken?: string;
  encryptKey?: string;
  /** 'live' opens real @larksuiteoapi/node-sdk WSClient & REST Client; 'dry_run' avoids network calls */
  mode?: 'live' | 'dry_run';
  loggerLevel?: 'error' | 'warn' | 'info' | 'debug';
}

export interface FeishuRawMessageEvent {
  event_id?: string;
  event_type?: string;
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    create_time: string;
    chat_id: string;
    chat_type?: string;
    message_type: string;
    content: string;
    mentions?: Array<{ key: string; id: { open_id?: string; user_id?: string }; name: string }>;
  };
  sender: {
    sender_id?: { open_id?: string; user_id?: string };
    sender_type: string;
  };
}

export interface FeishuCardActionEvent {
  event_id?: string;
  token: string;
  operator: { open_id: string };
  context: { open_chat_id: string; open_message_id: string };
  action: {
    value: { actionId: string; op: 'approve' | 'reject' | 'edit_submit' };
    form_value?: Record<string, unknown>;
  };
}

/** Minimal structural subset of @larksuiteoapi/node-sdk Client (enables clean unit-test injection) */
export interface FeishuSdkClientLike {
  im: {
    v1: {
      message: {
        create(payload: {
          params: { receive_id_type: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id' };
          data: { receive_id: string; msg_type: string; content: string; uuid?: string };
        }): Promise<{ code?: number; msg?: string; data?: { message_id?: string; thread_id?: string } }>;
        reply(payload: {
          path: { message_id: string };
          data: { content: string; msg_type: string; reply_in_thread?: boolean; uuid?: string };
        }): Promise<{ code?: number; msg?: string; data?: { message_id?: string; thread_id?: string } }>;
        patch(payload: {
          path: { message_id: string };
          data: { content: string };
        }): Promise<{ code?: number; msg?: string }>;
        get(payload: {
          path: { message_id: string };
          params?: { user_id_type?: 'user_id' | 'union_id' | 'open_id'; with_sender_name?: boolean };
        }): Promise<{
          code?: number;
          data?: {
            items?: Array<{
              message_id?: string;
              upper_message_id?: string;
              msg_type?: string;
              create_time?: string;
              sender?: { id?: string; sender_name?: string; sender_type?: string };
              body?: { content?: string };
            }>;
          };
        }>;
      };
      messageResource: {
        get(payload: {
          path: { message_id: string; file_key: string };
          params: { type: string };
        }): Promise<{ getReadableStream(): Readable; headers?: Record<string, string> }>;
      };
      chat: {
        get(payload: {
          path: { chat_id: string };
          params?: { user_id_type?: 'user_id' | 'union_id' | 'open_id' };
        }): Promise<{
          code?: number;
          data?: {
            name?: string;
            description?: string;
            external?: boolean;
            owner_id?: string;
            user_manager_id_list?: string[];
          };
        }>;
      };
    };
  };
  request?<T = unknown>(opts: {
    method: string;
    url: string;
    data?: Record<string, unknown>;
  }): Promise<T>;
}

/** Minimal structural subset of @larksuiteoapi/node-sdk WSClient */
export interface FeishuWsClientLike {
  start(params: { eventDispatcher: lark.EventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
  getConnectionStatus?(): unknown;
}

export function buildFeishuMarkdownCard(markdown: string, title?: string): Record<string, unknown> {
  const card: Record<string, unknown> = {
    schema: '2.0',
    config: { wide_screen_mode: true },
    body: {
      elements: [{ tag: 'markdown', content: markdown }]
    }
  };
  if (title) {
    card.header = { template: 'blue', title: { tag: 'plain_text', content: title } };
  }
  return card;
}

/**
 * Renders platform-agnostic HitlCardIR into Feishu Interactive Card 2.0 JSON.
 */
export function buildFeishuCard20Json(card: HitlCardIR): Record<string, unknown> {
  const isFinal = card.status !== 'PENDING_APPROVAL';
  const headerTemplate = card.taintWarning
    ? 'red'
    : card.status === 'SUCCEEDED'
      ? 'green'
      : card.status === 'FAILED' || card.status === 'REJECTED' || card.status === 'EXPIRED'
        ? 'grey'
        : card.riskTier === 'T3'
          ? 'orange'
          : 'blue';

  const elements: Array<Record<string, unknown>> = [];

  if (card.taintWarning) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `**⚠️ 安全警告：**${card.taintWarning}` }
    });
  }

  const kvLines = [
    `**发起人：**${card.initiatorDisplay}｜**风险等级：**${card.riskTier}`,
    ...card.summaryFields.map((f) => `**${f.label}：**${f.value}`),
    `**可审批人：**${card.allowedApproverDisplays.join(' / ')}`
  ].join('\n');

  elements.push({ tag: 'markdown', content: kvLines });

  if (card.status === 'EXECUTING') {
    elements.push({ tag: 'markdown', content: '⏳ **审批已通过，正在后台执行外部工具…**' });
  } else if (card.resultBanner) {
    const icon = card.resultBanner.ok ? '✅' : '⛔';
    const link = card.resultBanner.externalUrl ? `｜[查看详情](${card.resultBanner.externalUrl})` : '';
    elements.push({ tag: 'markdown', content: `${icon} **${card.resultBanner.text}**${link}` });
  } else if (!isFinal) {
    elements.push({
      tag: 'column_set',
      columns: [
        {
          tag: 'column',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '确认执行' },
              type: card.riskTier === 'T3' ? 'danger' : 'primary',
              value: { actionId: card.actionId, op: 'approve' }
            }
          ]
        },
        {
          tag: 'column',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '取消' },
              type: 'default',
              value: { actionId: card.actionId, op: 'reject' }
            }
          ]
        }
      ]
    });
  }

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: headerTemplate,
      title: {
        tag: 'plain_text',
        content: `[${card.status === 'PENDING_APPROVAL' ? '待确认' : card.status} · ${card.riskTier}] ${card.title}`
      }
    },
    body: { elements }
  };
}

function mapDomain(domain?: 'feishu' | 'lark' | string): lark.Domain | string {
  if (!domain || domain === 'feishu') return lark.Domain.Feishu;
  if (domain === 'lark') return lark.Domain.Lark;
  return domain;
}

function mapLoggerLevel(level?: FeishuAdapterConfig['loggerLevel']): lark.LoggerLevel {
  switch (level) {
    case 'debug':
      return lark.LoggerLevel.debug;
    case 'info':
      return lark.LoggerLevel.info;
    case 'error':
      return lark.LoggerLevel.error;
    default:
      return lark.LoggerLevel.warn;
  }
}

function extractPostPlainText(postContent: Record<string, unknown>): string {
  const root = (postContent.zh_cn ?? postContent.en_us ?? postContent) as {
    title?: string;
    content?: Array<Array<{ tag?: string; text?: string; user_name?: string }>>;
  };
  const lines: string[] = [];
  if (root.title) lines.push(root.title);
  for (const para of root.content ?? []) {
    const line = para
      .map((node) => {
        if (node.tag === 'at' && node.user_name) return `@${node.user_name}`;
        return node.text ?? '';
      })
      .join('');
    if (line.trim()) lines.push(line);
  }
  return lines.join('\n').trim();
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

/**
 * Production Feishu ChannelAdapter backed by @larksuiteoapi/node-sdk (WSClient + Client + EventDispatcher).
 * Supports:
 * - Zero-public-IP WebSocket long connection for im.message.receive_v1, im.message.recalled_v1,
 *   im.chat.member.user.added_v1/deleted_v1, and card.action.trigger
 * - Recursive merge_forward expansion (maxDepth=2 + cycle protection) via im.v1.message.get
 * - Native Thread replies, Ephemeral privacy cards, Card 2.0 3s sync ACK, and im.v1.message.patch updates
 * - Quote-reply HITL card detection for natural-language parameter edits
 */
export class FeishuAdapter implements ChannelAdapter {
  readonly platform = 'feishu' as const;
  private readonly cfg: FeishuAdapterConfig;
  private readonly mode: 'live' | 'dry_run';
  private handler?: (event: GatewayEvent) => Promise<void>;
  private sdkClient?: FeishuSdkClientLike;
  private wsClient?: FeishuWsClientLike;
  private eventDispatcher?: lark.EventDispatcher;
  private wsStarted = false;

  private readonly groupCache = new Map<string, { meta: GroupMetaSnapshot; cachedAt: number }>();
  private readonly pendingCardAcks = new Map<string, InteractionAckPayload>();
  private readonly cardMsgIdToActionId = new Map<string, string>();
  private readonly botSentMsgIds = new Set<string>();
  private readonly mergeForwardFetcher?: (
    msgId: string
  ) => Promise<
    Array<{
      message_id: string;
      upper_message_id?: string;
      sender_name: string;
      text: string;
      msg_type: string;
      create_time: number;
    }>
  >;

  constructor(
    cfg: FeishuAdapterConfig,
    opts: {
      sdkClient?: FeishuSdkClientLike;
      wsClient?: FeishuWsClientLike;
      mergeForwardFetcher?: FeishuAdapter['mergeForwardFetcher'];
    } = {}
  ) {
    this.cfg = cfg;
    const hasRealCreds = Boolean(cfg.appId && cfg.appSecret && cfg.appId !== 'cli_dev');
    this.mode = cfg.mode ?? (opts.sdkClient || opts.wsClient || hasRealCreds ? 'live' : 'dry_run');
    this.sdkClient = opts.sdkClient;
    this.wsClient = opts.wsClient;
    this.mergeForwardFetcher = opts.mergeForwardFetcher;
  }

  /**
   * Builds and returns the configured @larksuiteoapi/node-sdk EventDispatcher.
   * Used automatically by WSClient in start(), or can be mounted on HTTP webhooks.
   */
  getEventDispatcher(): lark.EventDispatcher {
    if (this.eventDispatcher) return this.eventDispatcher;

    const dispatcher = new lark.EventDispatcher({
      verificationToken: this.cfg.verificationToken,
      encryptKey: this.cfg.encryptKey,
      loggerLevel: mapLoggerLevel(this.cfg.loggerLevel)
    });

    dispatcher.register<{
      'card.action.trigger'?: (data: FeishuCardActionEvent) => Promise<Record<string, unknown>>;
    }>({
      'im.message.receive_v1': async (data) => {
        await this.ingestRawMessage({
          event_id: data.event_id,
          event_type: data.event_type,
          message: {
            message_id: data.message.message_id,
            root_id: data.message.root_id,
            parent_id: data.message.parent_id,
            thread_id: data.message.thread_id,
            create_time: data.message.create_time,
            chat_id: data.message.chat_id,
            chat_type: data.message.chat_type,
            message_type: data.message.message_type,
            content: data.message.content,
            mentions: data.message.mentions
          },
          sender: {
            sender_id: data.sender.sender_id,
            sender_type: data.sender.sender_type
          }
        });
      },

      'im.message.recalled_v1': async (data) => {
        if (!data.chat_id || !data.message_id) return;
        await this.ingestRecallEvent({
          event_id: data.event_id ?? `recall_${data.message_id}`,
          chat_id: data.chat_id,
          message_id: data.message_id
        });
      },

      'im.chat.member.user.added_v1': async (data) => {
        if (!data.chat_id) return;
        this.groupCache.delete(data.chat_id);
        if (!this.handler) return;
        const affected = (data.users ?? [])
          .map((u) => u.user_id?.open_id)
          .filter((id): id is string => Boolean(id));
        await this.handler({
          eventId: data.event_id ?? `join_${data.chat_id}_${Date.now()}`,
          platform: 'feishu',
          tenantId: this.cfg.tenantId,
          occurredAt: Date.now(),
          receivedAt: Date.now(),
          ingestChannel: 'realtime',
          type: 'group.membership_changed',
          groupId: data.chat_id,
          changeType: data.external ? 'external_flag_changed' : 'member_joined',
          affectedUserIds: affected,
          isExternalGroupNow: Boolean(data.external)
        });
      },

      'im.chat.member.user.deleted_v1': async (data) => {
        if (!data.chat_id) return;
        this.groupCache.delete(data.chat_id);
        if (!this.handler) return;
        const affected = (data.users ?? [])
          .map((u) => u.user_id?.open_id)
          .filter((id): id is string => Boolean(id));
        await this.handler({
          eventId: data.event_id ?? `leave_${data.chat_id}_${Date.now()}`,
          platform: 'feishu',
          tenantId: this.cfg.tenantId,
          occurredAt: Date.now(),
          receivedAt: Date.now(),
          ingestChannel: 'realtime',
          type: 'group.membership_changed',
          groupId: data.chat_id,
          changeType: 'member_left',
          affectedUserIds: affected,
          isExternalGroupNow: Boolean(data.external)
        });
      },

      'card.action.trigger': async (data) => {
        return this.ingestCardAction(data);
      }
    });

    this.eventDispatcher = dispatcher;
    return dispatcher;
  }

  async start(): Promise<void> {
    const dispatcher = this.getEventDispatcher();
    if (this.mode === 'dry_run') return;

    if (!this.sdkClient) {
      this.sdkClient = new lark.Client({
        appId: this.cfg.appId,
        appSecret: this.cfg.appSecret,
        domain: mapDomain(this.cfg.domain),
        loggerLevel: mapLoggerLevel(this.cfg.loggerLevel)
      }) as unknown as FeishuSdkClientLike;
    }

    if (!this.wsClient) {
      this.wsClient = new lark.WSClient({
        appId: this.cfg.appId,
        appSecret: this.cfg.appSecret,
        domain: mapDomain(this.cfg.domain),
        loggerLevel: mapLoggerLevel(this.cfg.loggerLevel),
        autoReconnect: true
      }) as unknown as FeishuWsClientLike;
    }

    await this.wsClient.start({ eventDispatcher: dispatcher });
    this.wsStarted = true;
  }

  async stop(): Promise<void> {
    if (this.wsClient && this.wsStarted) {
      this.wsClient.close({ force: true });
      this.wsStarted = false;
    }
  }

  async healthCheck() {
    const wsStatus = this.wsClient?.getConnectionStatus?.();
    return {
      ok: Boolean(this.cfg.appId),
      latencyMs: 2,
      detail:
        this.mode === 'live'
          ? `feishu-ws-live(started=${this.wsStarted}${wsStatus ? `,status=${JSON.stringify(wsStatus)}` : ''})`
          : 'feishu-dry-run'
    };
  }

  async getCapabilities(scope?: { groupId?: string; isExternalGroup?: boolean }): Promise<ChannelCapabilities> {
    const ext =
      scope?.isExternalGroup ??
      (scope?.groupId ? this.groupCache.get(scope.groupId)?.meta.isExternalGroup ?? false : false);
    return getFeishuCapabilities(ext);
  }

  onEvent(handler: (event: GatewayEvent) => Promise<void>): void {
    this.handler = handler;
  }

  /**
   * Recursively expands Feishu merge_forward messages up to maxDepth=2 with cycle protection.
   * Uses real client.im.v1.message.get in live mode or injected mergeForwardFetcher in tests.
   */
  async expandMergeForward(groupId: string, msgId: string, maxDepth = 2): Promise<CanonicalMessage[]> {
    let items: Array<{
      message_id: string;
      upper_message_id?: string;
      sender_name: string;
      text: string;
      msg_type: string;
      create_time: number;
    }> = [];

    if (this.mergeForwardFetcher) {
      items = await this.mergeForwardFetcher(msgId);
    } else if (this.sdkClient) {
      const resp = await this.sdkClient.im.v1.message.get({
        path: { message_id: msgId },
        params: { user_id_type: 'open_id', with_sender_name: true }
      });
      items = (resp.data?.items ?? []).map((it) => {
        let text = '';
        try {
          const parsed = JSON.parse(it.body?.content ?? '{}') as Record<string, unknown>;
          text =
            it.msg_type === 'text'
              ? String(parsed.text ?? '')
              : it.msg_type === 'post'
                ? extractPostPlainText(parsed)
                : `[${it.msg_type ?? 'unknown'}]`;
        } catch {
          text = it.body?.content ?? '';
        }
        return {
          message_id: it.message_id ?? crypto.randomUUID(),
          upper_message_id: it.upper_message_id,
          sender_name: it.sender?.sender_name ?? it.sender?.id ?? '群成员',
          text,
          msg_type: it.msg_type ?? 'text',
          create_time: Number(it.create_time ?? Date.now())
        };
      });
    }

    if (items.length === 0) return [];
    const visited = new Set<string>();
    const results: CanonicalMessage[] = [];

    const walk = (parentId: string, depth: number) => {
      if (depth > maxDepth) return;
      for (const item of items) {
        if (item.upper_message_id !== parentId) continue;
        if (visited.has(item.message_id)) continue;
        visited.add(item.message_id);

        if (item.msg_type === 'merge_forward') {
          if (depth < maxDepth) {
            walk(item.message_id, depth + 1);
          } else {
            results.push({
              msgId: item.message_id,
              tenantId: this.cfg.tenantId,
              groupId,
              timestamp: item.create_time,
              sender: { userId: 'nested', name: item.sender_name, isBot: false },
              status: 'active',
              mentions: [],
              blocks: [{ type: 'text', text: '[嵌套转发已折叠]' }]
            });
          }
        } else {
          results.push({
            msgId: item.message_id,
            tenantId: this.cfg.tenantId,
            groupId,
            timestamp: item.create_time,
            sender: { userId: item.sender_name, name: item.sender_name, isBot: false },
            status: 'active',
            mentions: [],
            blocks: [{ type: 'text', text: item.text }]
          });
        }
      }
    };

    walk(msgId, 1);
    return results;
  }

  async ingestRawMessage(raw: FeishuRawMessageEvent): Promise<void> {
    const m = raw.message;
    let parsedContent: Record<string, unknown> = {};
    try {
      parsedContent = JSON.parse(m.content || '{}') as Record<string, unknown>;
    } catch {
      parsedContent = { text: m.content };
    }

    const blocks: ContentBlock[] = [];

    if (m.message_type === 'text') {
      let text = String(parsedContent.text ?? '');
      for (const mention of m.mentions ?? []) {
        text = text.replace(mention.key, `@${mention.name}`);
      }
      blocks.push({ type: 'text', text });
    } else if (m.message_type === 'post') {
      blocks.push({ type: 'text', text: extractPostPlainText(parsedContent) });
    } else if (m.message_type === 'image') {
      const imageKey = String(parsedContent.image_key ?? 'img_unknown');
      blocks.push({
        type: 'image',
        artifactId: imageKey.slice(-8),
        category: 'screenshot_code_or_ui',
        fastDigest: String(parsedContent.ocr_digest ?? '图片待OCR'),
        width: 1280,
        height: 720,
        mediaHandle: imageKey
      });
    } else if (m.message_type === 'file') {
      const fileKey = String(parsedContent.file_key ?? 'file_unknown');
      const fileName = String(parsedContent.file_name ?? 'attachment.bin');
      const ext = fileName.includes('.') ? fileName.split('.').pop() ?? '' : '';
      blocks.push({
        type: 'file',
        artifactId: fileKey.slice(-8),
        fileName,
        ext,
        sizeBytes: Number(parsedContent.file_size ?? 1024),
        metaSummary: `飞书文件 (${ext || 'bin'})`,
        mediaHandle: fileKey
      });
    } else if (m.message_type === 'merge_forward') {
      const expanded = await this.expandMergeForward(m.chat_id, m.message_id, 2);
      const compactBody =
        expanded.length > 0
          ? expanded
              .slice(0, 5)
              .map((c) => `${c.sender.name}: ${c.blocks[0]?.type === 'text' ? c.blocks[0].text : ''}`)
              .join(' | ')
          : '合并转发聊天记录';
      blocks.push({
        type: 'forward_bundle',
        artifactId: `fwd_${m.message_id.slice(-6)}`,
        title: '合并转发聊天记录',
        msgCount: expanded.length,
        participants: Array.from(new Set(expanded.map((c) => c.sender.name))),
        timeRange: 'recent',
        depthTruncated: expanded.some(
          (c) => c.blocks[0]?.type === 'text' && c.blocks[0].text === '[嵌套转发已折叠]'
        ),
        compactBody
      });
    } else {
      blocks.push({ type: 'text', text: `[暂未解析的消息类型: ${m.message_type}]` });
    }

    const isBotMentioned = (m.mentions ?? []).some((x) => x.id.open_id === this.cfg.botOpenId);
    const replyToCardActionId = m.parent_id ? this.cardMsgIdToActionId.get(m.parent_id) : undefined;
    const isReplyToBot = Boolean(m.parent_id && this.botSentMsgIds.has(m.parent_id));
    const occurredAt = Number(m.create_time) || Date.now();
    const senderOpenId = raw.sender.sender_id?.open_id ?? raw.sender.sender_id?.user_id ?? 'unknown';

    const event: GatewayEvent = {
      eventId: raw.event_id ?? `evt_${m.message_id}`,
      platform: 'feishu',
      tenantId: this.cfg.tenantId,
      occurredAt,
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned,
      isReplyToBot,
      replyToCardActionId,
      message: {
        msgId: m.message_id,
        tenantId: this.cfg.tenantId,
        groupId: m.chat_id,
        threadId: m.thread_id ?? m.root_id,
        timestamp: occurredAt,
        sender: {
          userId: senderOpenId,
          name: senderOpenId,
          isBot: raw.sender.sender_type === 'app'
        },
        status: 'active',
        replyToMsgId: m.parent_id,
        rootMsgId: m.root_id,
        mentions: (m.mentions ?? [])
          .map((x) => x.id.open_id)
          .filter((id): id is string => Boolean(id)),
        blocks
      }
    };

    if (this.handler) await this.handler(event);
  }

  async ingestRecallEvent(raw: {
    event_id: string;
    chat_id: string;
    message_id: string;
    operator_open_id?: string;
  }): Promise<void> {
    if (!this.handler) return;
    await this.handler({
      eventId: raw.event_id,
      platform: 'feishu',
      tenantId: this.cfg.tenantId,
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'message.recalled',
      groupId: raw.chat_id,
      recalledMsgId: raw.message_id,
      operatorUserId: raw.operator_open_id
    });
  }

  /**
   * Handles Feishu card.action.trigger and returns synchronous 3s callback response ({ toast, card }).
   */
  async ingestCardAction(raw: FeishuCardActionEvent): Promise<Record<string, unknown>> {
    if (this.handler) {
      await this.handler({
        eventId: raw.event_id ?? `card_${raw.token}`,
        platform: 'feishu',
        tenantId: this.cfg.tenantId,
        occurredAt: Date.now(),
        receivedAt: Date.now(),
        ingestChannel: 'realtime',
        type: 'hitl.action_submitted',
        groupId: raw.context.open_chat_id,
        actionId: raw.action.value.actionId,
        operation: raw.action.value.op,
        clickerUserId: raw.operator.open_id,
        editedFields: raw.action.form_value,
        interactionToken: raw.token
      });
    }

    const ack = this.pendingCardAcks.get(raw.token);
    this.pendingCardAcks.delete(raw.token);
    return {
      toast: ack?.toast ? { type: ack.toast.type, content: ack.toast.message } : undefined,
      card: ack?.immediateCardUpdate
        ? { type: 'raw', data: buildFeishuCard20Json(ack.immediateCardUpdate) }
        : undefined
    };
  }

  async ackInteraction(interactionToken: string, ack: InteractionAckPayload): Promise<void> {
    this.pendingCardAcks.set(interactionToken, ack);
  }

  async fetchGroupMeta(groupId: string): Promise<GroupMetaSnapshot> {
    const cached = this.groupCache.get(groupId);
    if (cached && Date.now() - cached.cachedAt < 60_000) {
      return cached.meta;
    }

    if (this.sdkClient) {
      const resp = await this.sdkClient.im.v1.chat.get({
        path: { chat_id: groupId },
        params: { user_id_type: 'open_id' }
      });
      const d = resp.data;
      if (d) {
        const admins = Array.from(
          new Set([d.owner_id, ...(d.user_manager_id_list ?? [])].filter((x): x is string => Boolean(x)))
        );
        const meta: GroupMetaSnapshot = {
          groupId,
          name: d.name ?? `飞书群(${groupId})`,
          roleDescription: d.description || '研发答疑与纪要助手',
          isExternalGroup: Boolean(d.external),
          adminUserIds: admins.length > 0 ? admins : ['u_admin'],
          memberUserIds: admins,
          allowedProjectIds: []
        };
        this.groupCache.set(groupId, { meta, cachedAt: Date.now() });
        return meta;
      }
    }

    return {
      groupId,
      name: `飞书群(${groupId})`,
      roleDescription: '研发答疑与纪要助手',
      isExternalGroup: false,
      adminUserIds: ['u_admin'],
      memberUserIds: ['u_admin'],
      allowedProjectIds: []
    };
  }

  async fetchUserActiveGroupIds(_userId: string): Promise<string[]> {
    return [...this.groupCache.keys()];
  }

  async downloadMedia(groupId: string, msgId: string, mediaHandle: string): Promise<MediaDownloadResult> {
    if (this.sdkClient) {
      const type = mediaHandle.startsWith('img_') ? 'image' : 'file';
      const resp = await this.sdkClient.im.v1.messageResource.get({
        path: { message_id: msgId, file_key: mediaHandle },
        params: { type }
      });
      const buffer = await readStreamToBuffer(resp.getReadableStream());
      const mimeType = resp.headers?.['content-type'] ?? (type === 'image' ? 'image/png' : 'application/octet-stream');
      return {
        buffer,
        mimeType,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex')
      };
    }

    const buf = Buffer.from(`feishu-resource:${groupId}:${msgId}:${mediaHandle}`, 'utf8');
    return {
      buffer: buf,
      mimeType: 'application/octet-stream',
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  }

  async sendReply(ir: OutboundReplyIR): Promise<SendMessageReceipt> {
    const cardContent = JSON.stringify(buildFeishuMarkdownCard(ir.fullMarkdown));

    if (this.sdkClient) {
      // Privacy-protected requester-only ephemeral card inside group
      if (ir.channelType === 'group' && ir.visibility === 'requester_only' && ir.requesterUserId) {
        if (this.sdkClient.request) {
          await this.sdkClient.request({
            method: 'POST',
            url: '/open-apis/ephemeral/v1/send',
            data: {
              chat_id: ir.targetId,
              open_id: ir.requesterUserId,
              msg_type: 'interactive',
              card: buildFeishuMarkdownCard(ir.fullMarkdown, '仅你可见 · 敏感查询结果')
            }
          });
          return {
            platformMsgId: `eph_${crypto.randomUUID().slice(0, 10)}`,
            sentAt: Date.now(),
            deliveredMode: 'feishu_ephemeral_card'
          };
        }
      }

      // Direct DM to user open_id
      if (ir.channelType === 'dm') {
        const res = await this.sdkClient.im.v1.message.create({
          params: { receive_id_type: 'open_id' },
          data: {
            receive_id: ir.targetId,
            msg_type: 'interactive',
            content: cardContent
          }
        });
        const id = res.data?.message_id ?? `om_${crypto.randomUUID().slice(0, 12)}`;
        this.botSentMsgIds.add(id);
        return { platformMsgId: id, sentAt: Date.now(), deliveredMode: 'feishu_dm' };
      }

      // Group reply (prefer Thread when replying to a message)
      if (ir.replyToMsgId) {
        const res = await this.sdkClient.im.v1.message.reply({
          path: { message_id: ir.replyToMsgId },
          data: {
            msg_type: 'interactive',
            content: cardContent,
            reply_in_thread: ir.preferThread
          }
        });
        const id = res.data?.message_id ?? `om_${crypto.randomUUID().slice(0, 12)}`;
        this.botSentMsgIds.add(id);
        return {
          platformMsgId: id,
          threadId: res.data?.thread_id ?? (ir.preferThread ? (ir.threadId ?? ir.replyToMsgId) : undefined),
          sentAt: Date.now(),
          deliveredMode: ir.preferThread ? 'feishu_thread' : 'feishu_reply'
        };
      }

      const res = await this.sdkClient.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: ir.targetId,
          msg_type: 'interactive',
          content: cardContent
        }
      });
      const id = res.data?.message_id ?? `om_${crypto.randomUUID().slice(0, 12)}`;
      this.botSentMsgIds.add(id);
      return { platformMsgId: id, sentAt: Date.now(), deliveredMode: 'feishu_chat' };
    }

    const dryId = `om_${crypto.randomUUID().slice(0, 12)}`;
    this.botSentMsgIds.add(dryId);
    return {
      platformMsgId: dryId,
      threadId: ir.preferThread ? (ir.threadId ?? ir.replyToMsgId) : undefined,
      sentAt: Date.now(),
      deliveredMode: ir.preferThread ? 'feishu_thread_dry' : 'feishu_chat_dry'
    };
  }

  async sendHitlCard(card: HitlCardIR): Promise<SendMessageReceipt> {
    const content = JSON.stringify(buildFeishuCard20Json(card));

    if (this.sdkClient) {
      const res = card.replyToMsgId
        ? await this.sdkClient.im.v1.message.reply({
            path: { message_id: card.replyToMsgId },
            data: { msg_type: 'interactive', content, reply_in_thread: true }
          })
        : await this.sdkClient.im.v1.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: card.groupId, msg_type: 'interactive', content }
          });

      const msgId = res.data?.message_id ?? `om_card_${crypto.randomUUID().slice(0, 10)}`;
      this.cardMsgIdToActionId.set(msgId, card.actionId);
      this.botSentMsgIds.add(msgId);
      return {
        platformMsgId: msgId,
        threadId: res.data?.thread_id ?? card.threadId,
        updatableHandle: msgId,
        sentAt: Date.now(),
        deliveredMode: 'feishu_card_2_0'
      };
    }

    const msgId = `om_card_${crypto.randomUUID().slice(0, 10)}`;
    this.cardMsgIdToActionId.set(msgId, card.actionId);
    this.botSentMsgIds.add(msgId);
    return {
      platformMsgId: msgId,
      updatableHandle: msgId,
      sentAt: Date.now(),
      deliveredMode: 'feishu_card_2_0_dry'
    };
  }

  async updateHitlCard(updatableHandle: string, card: HitlCardIR): Promise<boolean> {
    const content = JSON.stringify(buildFeishuCard20Json(card));
    if (this.sdkClient) {
      const res = await this.sdkClient.im.v1.message.patch({
        path: { message_id: updatableHandle },
        data: { content }
      });
      return res.code === undefined || res.code === 0;
    }
    return true;
  }
}
