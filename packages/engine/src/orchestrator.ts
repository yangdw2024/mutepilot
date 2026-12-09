import crypto from 'node:crypto';
import type {
  CanonicalMessage,
  ChannelAdapter,
  GatewayEvent,
  MessageBatch,
  SecurityContext
} from '@group-agent/core';
import {
  HitlStateMachine,
  IdentityMapper,
  ToolPolicyGuard,
  type IAuditLogger,
  type IBudgetLedger,
  type PendingAction,
  type PolicyEvaluation,
  type TokenUsage
} from '@group-agent/governance';
import { L1SlidingWindow, type IMemoryStore } from '@group-agent/memory';
import { ArtifactVault, ToolRegistry } from '@group-agent/tools';
import { AdaptiveDebounce, type DebounceConfig } from './adaptive-debounce.js';
import { DeliveryOrchestrator } from './delivery-orchestrator.js';
import { buildDualViews, type CompressedDualView } from './dsl-compressor.js';
import { evaluateL0Rules, ProactiveCooldownTracker } from './gatekeeper/l0-rules.js';
import { L1GatekeeperClassifier } from './gatekeeper/l1-classifier.js';
import { ProactiveObservationQueue } from './proactive-queue.js';
import { TelemetryCollector } from './telemetry.js';

export interface MainAgentPlan {
  replyMarkdown: string;
  compactSummary: string;
  toolCall?: {
    toolName: string;
    args: Record<string, unknown>;
    title?: string;
    summaryFields?: Array<{ label: string; value: string }>;
    resourcePrecondition?: { resourceId: string; expectedRevision: string };
  };
  usage?: TokenUsage;
}

export type MainAgentPlanner = (input: {
  batch: MessageBatch;
  views: CompressedDualView;
  triggerType: 'DIRECT_REPLY' | 'PROACTIVE';
  securityContext: SecurityContext;
  l3Summary: string;
  isEconomyMode: boolean;
}) => Promise<MainAgentPlan>;

export interface GroupAgentOrchestratorConfig {
  adapter: ChannelAdapter;
  memoryStore: IMemoryStore;
  l1Window: L1SlidingWindow;
  budgetLedger: IBudgetLedger;
  auditLogger: IAuditLogger;
  hitl: HitlStateMachine;
  policyGuard: ToolPolicyGuard;
  toolRegistry: ToolRegistry;
  artifactVault: ArtifactVault;
  identityMapper: IdentityMapper;
  classifier: L1GatekeeperClassifier;
  telemetry: TelemetryCollector;
  debounceConfig?: Partial<DebounceConfig>;
  proactiveDelayOverrideMs?: number;
  shadowModeGroups?: Set<string>;
  mainAgentPlanner?: MainAgentPlanner;
  botUserId?: string;
  botDisplayNames?: string[];
}

/**
 * Default local deterministic Main Agent Planner (invoked when no external LLM planner is injected).
 * Demonstrates L3 memory lookup, T0 artifact read, T1 DB query with DLP, and T2/T3 HITL ticket/calendar drafting.
 */
export const defaultMainAgentPlanner: MainAgentPlanner = async ({
  views,
  triggerType,
  l3Summary,
  isEconomyMode
}) => {
  const text = views.humanAuthoredText;

  // T2/T3 Calendar invite intent
  if (/(约|发|建).*(日程|会议|评审会)/.test(text)) {
    const emailMatches = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
    const xmlEmailMatches =
      emailMatches.length > 0
        ? emailMatches
        : views.mainAgentXml.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
    const attendees = xmlEmailMatches.length > 0 ? xmlEmailMatches : ['zhang@acme.internal', 'li@acme.internal'];
    return {
      replyMarkdown: '已为您整理会议日程草案，请在下方卡片确认后发送邀请。',
      compactSummary: '已生成会议日程确认卡片。',
      toolCall: {
        toolName: 'send_calendar_invite',
        title: '发送会议日程邀请',
        args: { title: 'V2.3 技术评审会', startTime: '明天 15:00', attendees },
        summaryFields: [
          { label: '会议主题', value: 'V2.3 技术评审会' },
          { label: '时间', value: '明天 15:00' },
          { label: '参会人', value: attendees.join(', ') }
        ]
      }
    };
  }

  // T2 Ticket creation intent
  if (/(建单|建一个.*单|提个.*Bug|提单|创建.*缺陷)/.test(text)) {
    const summary = text.replace(/@(助手|Bot|AI助手)/g, '').trim().slice(0, 60) || '群聊排查问题跟进';
    return {
      replyMarkdown: '已根据当前群聊上下文整理缺陷单草案，请审批人确认后创建。',
      compactSummary: '已生成缺陷单创建确认卡片。',
      toolCall: {
        toolName: 'create_ticket',
        title: '创建研发缺陷单 (Jira)',
        args: { project: 'CORE-BACKEND', summary, assignee: 'u_zhao' },
        summaryFields: [
          { label: '目标项目', value: 'CORE-BACKEND' },
          { label: '工单标题', value: summary },
          { label: '指派给', value: '@赵强(运维)' }
        ]
      }
    };
  }

  // T1 Read-only DB query intent
  if (/(查库|查下.*返点|查下.*底价|查下.*指标|SELECT\s+)/i.test(text)) {
    const explicitSql = text.match(/(SELECT\s+[^\n]+)/i)?.[1];
    const sql =
      explicitSql ??
      (/(返点|底价|代理商)/.test(text)
        ? 'SELECT agency_name, rebate_rate, contact_phone FROM agency_rebates'
        : 'SELECT service, p99_ms, error_rate FROM service_metrics');
    return {
      replyMarkdown: '正在执行只读查询…',
      compactSummary: '正在查询…',
      toolCall: {
        toolName: 'query_readonly_db',
        args: { sql }
      }
    };
  }

  // T0 Artifact read intent
  const artifactMatch = text.match(/artifact[_\s]?([a-zA-Z0-9_-]+)/i);
  if (artifactMatch) {
    return {
      replyMarkdown: '正在读取附件内容…',
      compactSummary: '读取附件中…',
      toolCall: {
        toolName: 'read_artifact',
        args: { artifactId: artifactMatch[1]! }
      }
    };
  }

  // Knowledge / memory response
  const suffix = isEconomyMode ? '\n\n_（当前处于省流降级模式）_' : '';
  if (l3Summary) {
    const body =
      triggerType === 'PROACTIVE'
        ? `补位同步一下群内已沉淀的记录供参考：\n${l3Summary}${suffix}`
        : `根据本群已确认的记录整理如下：\n${l3Summary}${suffix}`;
    return {
      replyMarkdown: body,
      compactSummary: body.slice(0, 180)
    };
  }

  const fallback =
    triggerType === 'PROACTIVE'
      ? `看到群里刚提到该报错且暂无同事回复，建议先核对最近一次配置或密钥轮换记录。${suffix}`
      : `已收到你的问题。当前群内暂无相关历史决议记录，你可以补充具体日志或指令（如“建单”、“查库”）。${suffix}`;
  return {
    replyMarkdown: fallback,
    compactSummary: fallback.slice(0, 180)
  };
};

/**
 * End-to-End Enterprise Group Chat AI Agent Orchestrator.
 * Connects Adapter -> Idempotency -> Capability Ingest -> Adaptive Debounce ->
 * L0/L1 Gatekeeper -> Pending Proactive Window -> Policy-Enforced Memory ->
 * ToolPolicyGuard + HITL State Machine -> Budget Circuit Breaker -> Immutable Audit.
 */
export class GroupAgentOrchestrator {
  private readonly cfg: GroupAgentOrchestratorConfig;
  private readonly debounce: AdaptiveDebounce;
  private readonly proactiveQueue: ProactiveObservationQueue;
  private readonly cooldown = new ProactiveCooldownTracker();
  private readonly delivery = new DeliveryOrchestrator();
  private readonly seenEventIds = new Set<string>();
  private readonly lastBotReplyAt = new Map<string, number>();
  private readonly lastIgnoreByUserGroup = new Map<string, number>();
  private readonly shadowModeGroups: Set<string>;
  private readonly planner: MainAgentPlanner;
  private readonly batchContextCache = new Map<
    string,
    { batch: MessageBatch; views: CompressedDualView }
  >();

  constructor(cfg: GroupAgentOrchestratorConfig) {
    this.cfg = cfg;
    this.shadowModeGroups = cfg.shadowModeGroups ?? new Set<string>();
    this.planner = cfg.mainAgentPlanner ?? defaultMainAgentPlanner;

    this.proactiveQueue = new ProactiveObservationQueue({
      getCurrentGenerationId: (bucketKey) => this.debounce.getGenerationId(bucketKey),
      onOutcome: (job, outcome, actualWaitMs) => {
        this.cfg.telemetry.markProactiveOutcome(outcome);
        this.cfg.telemetry.recordSpan({
          spanName: 'proactive.pending_wait',
          traceId: job.traceId,
          groupId: job.groupId,
          durationMs: actualWaitMs,
          attributes: {
            batchId: job.batchId,
            plannedDelaySec: Math.round(job.plannedDelayMs / 1000),
            outcome
          }
        });
      },
      onFire: async (job) => {
        const cached = this.batchContextCache.get(job.batchId);
        if (!cached) return;
        this.cooldown.recordProactiveReply(job.groupId);
        await this.invokeMainAgent(cached.batch, cached.views, 'PROACTIVE', job.targetMsgId);
      }
    });

    this.debounce = new AdaptiveDebounce(
      {
        onBucketMutated: (bucketKey, _newGen, reason) => {
          this.proactiveQueue.cancel(
            bucketKey,
            reason === 'recalled' ? 'aborted_by_recall' : 'canceled_by_human'
          );
        },
        onFlush: async (batch) => {
          await this.handleFlushedBatch(batch);
        }
      },
      cfg.debounceConfig
    );

    this.cfg.adapter.onEvent(async (ev) => {
      await this.handleEvent(ev);
    });
  }

  setShadowMode(groupId: string, enabled: boolean): void {
    if (enabled) this.shadowModeGroups.add(groupId);
    else this.shadowModeGroups.delete(groupId);
  }

  isShadowMode(groupId: string): boolean {
    return this.shadowModeGroups.has(groupId);
  }

  async handleEvent(ev: GatewayEvent): Promise<void> {
    // 0. Global at-least-once event idempotency deduplication
    if (this.seenEventIds.has(ev.eventId)) return;
    this.seenEventIds.add(ev.eventId);

    switch (ev.type) {
      case 'message.recalled': {
        const key = AdaptiveDebounce.makeBucketKey(ev.groupId, ev.threadId);
        this.debounce.notifyRecall(ev.groupId, ev.threadId, ev.recalledMsgId);
        this.cfg.l1Window.markRecalled(key, ev.recalledMsgId);
        const revoked = await this.cfg.memoryStore.revokeBySourceMessage(ev.tenantId, ev.recalledMsgId);
        this.cfg.telemetry.recordSpan({
          spanName: 'memory.reconcile',
          traceId: `recall_${ev.recalledMsgId}`,
          groupId: ev.groupId,
          durationMs: 1,
          attributes: { reconcileOp: 'REVOKED', revokedCount: revoked.length }
        });
        return;
      }

      case 'group.membership_changed': {
        // External member join or member departure is handled dynamically by fetchGroupMeta / SecurityContext
        return;
      }

      case 'hitl.action_submitted': {
        await this.handleHitlSubmission(ev);
        return;
      }

      case 'message.created': {
        await this.handleIncomingMessage(ev);
        return;
      }

      case 'message.edited': {
        const key = AdaptiveDebounce.makeBucketKey(ev.message.groupId, ev.message.threadId);
        this.cfg.l1Window.append(key, ev.message);
        return;
      }
    }
  }

  private async handleIncomingMessage(
    ev: Extract<GatewayEvent, { type: 'message.created' }>
  ): Promise<void> {
    const msg = ev.message;
    // Normalize sender identity via IdentityMapper
    const unified = this.cfg.identityMapper.resolve(ev.platform, msg.sender.userId);
    const normalizedMsg: CanonicalMessage = {
      ...msg,
      sender: {
        ...msg.sender,
        userId: unified.employeeId,
        name: msg.sender.name || unified.displayName,
        roleTag: msg.sender.roleTag ?? unified.roleTag
      }
    };

    const groupMeta = await this.cfg.adapter.fetchGroupMeta(normalizedMsg.groupId);
    const caps = await this.cfg.adapter.getCapabilities({
      groupId: normalizedMsg.groupId,
      isExternalGroup: groupMeta.isExternalGroup
    });

    // 1. High-risk channel replay age guard (prevents WeChat reconnect spam bursts)
    const ageSec = (ev.receivedAt - ev.occurredAt) / 1000;
    if (ageSec > caps.ingest.maxBurstReplayAgeSec) {
      const key = AdaptiveDebounce.makeBucketKey(normalizedMsg.groupId, normalizedMsg.threadId);
      this.cfg.l1Window.append(key, normalizedMsg);
      return;
    }

    // 2. Text-command HITL fallback interceptor (for WeChat / text_command mode)
    const plainText = normalizedMsg.blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join(' ')
      .trim();

    const cmdMatch = plainText.match(/^(同意|确认|取消|拒绝)\s*#([A-Z0-9]{2,8})$/i);
    if (cmdMatch && (caps.interaction.hitlMode === 'text_command' || caps.interaction.hitlMode === 'h5_approval_link')) {
      const op = cmdMatch[1] === '同意' || cmdMatch[1] === '确认' ? 'approve' : 'reject';
      const draft = this.cfg.hitl.getByShortCode(cmdMatch[2]!);
      if (draft) {
        await this.handleHitlSubmission({
          eventId: `cmd_${ev.eventId}`,
          platform: ev.platform,
          tenantId: ev.tenantId,
          occurredAt: ev.occurredAt,
          receivedAt: ev.receivedAt,
          ingestChannel: 'realtime',
          type: 'hitl.action_submitted',
          groupId: normalizedMsg.groupId,
          threadId: normalizedMsg.threadId,
          actionId: draft.actionId,
          shortCode: draft.shortCode,
          operation: op,
          clickerUserId: normalizedMsg.sender.userId
        });
        return;
      }
    }

    // 3. Missed-intent recovery telemetry signal (user explicitly @Bots within 60s of an IGNORE)
    if (ev.isBotMentioned) {
      const igKey = `${normalizedMsg.groupId}:${normalizedMsg.sender.userId}`;
      const lastIg = this.lastIgnoreByUserGroup.get(igKey);
      if (lastIg && Date.now() - lastIg <= 60_000) {
        this.cfg.telemetry.markMissedIntentRecovery();
        this.lastIgnoreByUserGroup.delete(igKey);
      }
    }

    // 4. Natural-language quote-reply on a pending HITL card -> supersede old card & re-draft
    if (ev.replyToCardActionId) {
      const supersededCard = this.cfg.hitl.supersedeDraft(ev.replyToCardActionId);
      const oldAction = this.cfg.hitl.getByActionId(ev.replyToCardActionId);
      if (supersededCard && oldAction) {
        await this.delivery.tryUpdateHitlCard(
          this.cfg.adapter,
          oldAction.updatableHandle,
          supersededCard,
          { isExternalGroup: groupMeta.isExternalGroup }
        );
      }
      normalizedMsg.isReplyToHitlCard = true;
      normalizedMsg.replyToCardActionId = ev.replyToCardActionId;
    }

    // 5. Append to L1 sliding window (assigns #localSeq)
    const bucketKey = AdaptiveDebounce.makeBucketKey(normalizedMsg.groupId, normalizedMsg.threadId);
    const stamped = this.cfg.l1Window.append(bucketKey, normalizedMsg);

    // 6. DingTalk-style non-full-stream backfill when @mentioned
    if (
      !caps.ingest.fullGroupStream &&
      ev.isBotMentioned &&
      caps.ingest.supportsHistoryBackfill &&
      this.cfg.adapter.fetchRecentMessages
    ) {
      if (caps.ingest.postMentionBackfillDelayMs > 0) {
        await new Promise((r) => setTimeout(r, caps.ingest.postMentionBackfillDelayMs));
      }
      const recent = await this.cfg.adapter.fetchRecentMessages(normalizedMsg.groupId, { limit: 6 });
      const mergedMap = new Map<string, CanonicalMessage>();
      for (const r of recent) mergedMap.set(r.msgId, this.cfg.l1Window.append(bucketKey, r));
      mergedMap.set(stamped.msgId, stamped);
      const batch: MessageBatch = {
        batchId: `bat_${crypto.randomUUID().slice(0, 12)}`,
        traceId: `tr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        tenantId: normalizedMsg.tenantId,
        groupId: normalizedMsg.groupId,
        threadId: normalizedMsg.threadId,
        bucketKey,
        generationId: this.debounce.getGenerationId(bucketKey) + 1,
        messages: [...mergedMap.values()].sort((a, b) => a.timestamp - b.timestamp),
        flushReason: 'direct_backfill',
        waitMs: caps.ingest.postMentionBackfillDelayMs,
        flushedAt: Date.now()
      };
      await this.handleFlushedBatch(batch);
      return;
    }

    // 7. Standard Adaptive Debounce bucket
    this.debounce.push(stamped, {
      isBotMentioned: ev.isBotMentioned,
      isReplyToBot: ev.isReplyToBot
    });
  }

  /**
   * Exposed for deterministic tests that want to flush a bucket immediately without waiting timers.
   */
  flushBucketNow(groupId: string, threadId?: string): void {
    this.debounce.flushNow(AdaptiveDebounce.makeBucketKey(groupId, threadId), 'idle');
  }

  private async handleFlushedBatch(batch: MessageBatch): Promise<void> {
    this.cfg.telemetry.recordSpan({
      spanName: 'ingest.debounce',
      traceId: batch.traceId,
      groupId: batch.groupId,
      durationMs: batch.waitMs,
      attributes: {
        batchId: batch.batchId,
        msgCount: batch.messages.length,
        flushReason: batch.flushReason,
        generationId: batch.generationId
      }
    });

    const groupMeta = await this.cfg.adapter.fetchGroupMeta(batch.groupId);
    const caps = await this.cfg.adapter.getCapabilities({
      groupId: batch.groupId,
      isExternalGroup: groupMeta.isExternalGroup
    });

    // Step 1: L0 Deterministic Rules (0 Token)
    const l0 = evaluateL0Rules(batch.messages, {
      botUserId: this.cfg.botUserId,
      botDisplayNames: this.cfg.botDisplayNames
    });

    if (l0.decision === 'IGNORE') {
      this.cfg.telemetry.recordSpan({
        spanName: 'gatekeeper.l0_l1',
        traceId: batch.traceId,
        groupId: batch.groupId,
        durationMs: 1,
        attributes: { l0HitRule: l0.hitRule, action: 'IGNORE' }
      });
      return;
    }

    // Step 2: Check Group Budget Circuit Breaker
    const budgetSnap = await this.cfg.budgetLedger.getSnapshot(batch.tenantId, batch.groupId);
    if (budgetSnap.circuitLevel === 'RED') {
      if (l0.decision === 'DIRECT_REPLY') {
        await this.delivery.dispatchReply(
          this.cfg.adapter,
          {
            tenantId: batch.tenantId,
            channelType: 'group',
            targetId: batch.groupId,
            replyToMsgId: l0.targetMsgId,
            threadId: batch.threadId,
            preferThread: true,
            visibility: 'public',
            compactSummary: '本群今日 AI 算力配额已达上限，将于次日 00:00 自动恢复或联系管理员临时提额。',
            fullMarkdown: '本群今日 AI 算力配额已达上限，将于次日 00:00 自动恢复或联系管理员临时提额。'
          },
          { isExternalGroup: groupMeta.isExternalGroup }
        );
      }
      return;
    }

    // Build dual compressed views (L1 DSL + Main Agent XML)
    const lastBot = this.lastBotReplyAt.get(batch.groupId);
    const lastBotReplySec = lastBot ? Math.floor((Date.now() - lastBot) / 1000) : 9999;
    const proactiveAllowed =
      !groupMeta.isExternalGroup &&
      !caps.riskControl.disallowProactiveCompletely &&
      budgetSnap.circuitLevel === 'GREEN' &&
      this.cooldown.canSpeakProactively(batch.groupId);

    const views = buildDualViews({
      bucketKey: batch.bucketKey,
      meta: {
        groupName: groupMeta.name,
        external: groupMeta.isExternalGroup,
        role: groupMeta.roleDescription,
        proactiveAllowed,
        lastBotReplySec
      },
      window: this.cfg.l1Window,
      currentBatch: batch.messages
    });

    // Fast path for explicit L0 DIRECT_REPLY
    if (l0.decision === 'DIRECT_REPLY') {
      this.cfg.telemetry.recordSpan({
        spanName: 'gatekeeper.l0_l1',
        traceId: batch.traceId,
        groupId: batch.groupId,
        durationMs: 1,
        attributes: { l0HitRule: l0.hitRule, action: 'DIRECT_REPLY' }
      });
      await this.invokeMainAgent(batch, views, 'DIRECT_REPLY', l0.targetMsgId);
      return;
    }

    // Step 3: Reserve L1 budget & invoke L1 Gatekeeper Classifier
    const l1Res = await this.cfg.budgetLedger.reserve(batch.tenantId, batch.groupId, 'L1', 500);
    if (!l1Res.allowed || !l1Res.reservation) return;

    const l1Out = await this.cfg.classifier.classify(views.l1Dsl);
    await this.cfg.budgetLedger.settle(l1Res.reservation, l1Out.usage);

    const dec = l1Out.decision;
    this.cfg.telemetry.recordSpan({
      spanName: 'gatekeeper.l0_l1',
      traceId: batch.traceId,
      groupId: batch.groupId,
      durationMs: l1Out.latencyMs,
      attributes: {
        l0HitRule: l0.hitRule,
        l1Action: dec.action,
        confidence: dec.confidence,
        securityFlag: dec.security_flag,
        reason: dec.reason,
        memoryHint: dec.memory_payload.operation_hint,
        schemaValid: l1Out.schemaValid
      }
    });

    // Step 4: Async Memory Reconcile (independent of speaking, blocked on ORANGE budget)
    if (dec.memory_payload.should_extract && dec.confidence >= 0.7 && dec.memory_payload.summary) {
      const recRes = await this.cfg.budgetLedger.reserve(batch.tenantId, batch.groupId, 'RECONCILE', 300);
      if (recRes.allowed && recRes.reservation) {
        const res = await this.cfg.memoryStore.reconcile({
          tenantId: batch.tenantId,
          scope: { type: 'GROUP', id: batch.groupId },
          itemType: dec.memory_payload.type ?? 'fact',
          operationHint: dec.memory_payload.operation_hint,
          title: dec.memory_payload.summary.slice(0, 32),
          content: dec.memory_payload.summary,
          ownerUserId: dec.memory_payload.owner_hint ?? undefined,
          sourceGroupId: batch.groupId,
          sourceMsgIds: batch.messages.map((m) => m.msgId),
          confidence: dec.confidence
        });
        await this.cfg.budgetLedger.settle(recRes.reservation, { actualMicroUsd: 120 });
        this.cfg.telemetry.recordSpan({
          spanName: 'memory.reconcile',
          traceId: batch.traceId,
          groupId: batch.groupId,
          durationMs: 2,
          attributes: { reconcileOp: res.operation, itemId: res.item?.id }
        });
      }
    }

    if (dec.action === 'IGNORE') {
      this.cfg.telemetry.markL1Ignore();
      const lastSender = batch.messages[batch.messages.length - 1]?.sender.userId;
      if (lastSender) {
        this.lastIgnoreByUserGroup.set(`${batch.groupId}:${lastSender}`, Date.now());
      }
      return;
    }

    if (dec.action === 'RECORD_ONLY') {
      return;
    }

    if (dec.action === 'DIRECT_REPLY') {
      const targetMsgId = dec.target_seq
        ? this.cfg.l1Window.resolveSeqToMsgId(batch.bucketKey, dec.target_seq)
        : batch.messages[batch.messages.length - 1]?.msgId;
      await this.invokeMainAgent(batch, views, 'DIRECT_REPLY', targetMsgId);
      return;
    }

    // Step 5: High-bar PROACTIVE -> Pending Observation Queue (20-45s wait)
    if (dec.action === 'PROACTIVE' && proactiveAllowed && dec.confidence >= 0.85) {
      const targetMsgId = dec.target_seq
        ? this.cfg.l1Window.resolveSeqToMsgId(batch.bucketKey, dec.target_seq)
        : batch.messages[0]?.msgId;
      const delayMs = this.cfg.proactiveDelayOverrideMs ?? Math.max(20, dec.proactive_delay_sec || 30) * 1000;
      this.batchContextCache.set(batch.batchId, { batch, views });
      this.cfg.telemetry.markProactiveScheduled();
      this.proactiveQueue.schedule({
        bucketKey: batch.bucketKey,
        groupId: batch.groupId,
        batchId: batch.batchId,
        traceId: batch.traceId,
        capturedGenerationId: batch.generationId,
        delayMs,
        targetMsgId,
        shadowMode: this.shadowModeGroups.has(batch.groupId)
      });
    }
  }

  private async invokeMainAgent(
    batch: MessageBatch,
    views: CompressedDualView,
    triggerType: 'DIRECT_REPLY' | 'PROACTIVE',
    targetMsgId?: string
  ): Promise<void> {
    const started = Date.now();
    const groupMeta = await this.cfg.adapter.fetchGroupMeta(batch.groupId);
    const initiator = batch.messages[batch.messages.length - 1]!.sender;

    // Reserve main agent budget
    const mainRes = await this.cfg.budgetLedger.reserve(batch.tenantId, batch.groupId, 'MAIN_AGENT', 5000);
    if (!mainRes.allowed || !mainRes.reservation) return;
    const isEconomyMode = mainRes.level === 'ORANGE';

    // Build authoritative SecurityContext (NEVER trust LLM-supplied scopes)
    const activeGroups = await this.cfg.adapter.fetchUserActiveGroupIds(initiator.userId);
    const secCtx: SecurityContext = {
      tenantId: batch.tenantId,
      requesterUserId: initiator.userId,
      channelType: 'group',
      currentGroupId: batch.groupId,
      isExternalGroup: groupMeta.isExternalGroup,
      isGroupAdmin: groupMeta.adminUserIds.includes(initiator.userId),
      allowedProjectIds: groupMeta.allowedProjectIds,
      activeMemberGroupIds: activeGroups
    };

    // Policy-Enforced L3 retrieval
    const verifiedMemories = await this.cfg.memoryStore.queryActive(secCtx, views.humanAuthoredText, { limit: 6 });
    const l3Summary = verifiedMemories
      .map((m) => `• [${m.itemType}] ${m.content}（负责人：${m.ownerUserId ?? '未指定'}）`)
      .join('\n');

    const enrichedViews = buildDualViews({
      bucketKey: batch.bucketKey,
      meta: {
        groupName: groupMeta.name,
        external: groupMeta.isExternalGroup,
        role: groupMeta.roleDescription,
        proactiveAllowed: false,
        lastBotReplySec: 0
      },
      window: this.cfg.l1Window,
      currentBatch: batch.messages,
      verifiedL3Memories: verifiedMemories
    });

    const plan = await this.planner({
      batch,
      views: enrichedViews,
      triggerType,
      securityContext: secCtx,
      l3Summary,
      isEconomyMode
    });

    await this.cfg.budgetLedger.settle(
      mainRes.reservation,
      plan.usage ?? { actualMicroUsd: isEconomyMode ? 800 : 1800 }
    );

    // CRITICAL: In-flight Race Abort Check (if any source message was recalled while LLM reasoned)
    const anySourceRecalled = batch.messages.some((m) =>
      this.cfg.l1Window.isRecalled(batch.bucketKey, m.msgId)
    );
    if (anySourceRecalled) {
      this.cfg.telemetry.markMainAgentRun(true);
      await this.cfg.auditLogger.append({
        traceId: batch.traceId,
        tenantId: batch.tenantId,
        channel: {
          type: 'group',
          groupId: batch.groupId,
          isExternalGroup: groupMeta.isExternalGroup,
          sourceMsgIds: batch.messages.map((m) => m.msgId)
        },
        actors: { initiatorUserId: initiator.userId },
        tool: { name: 'main_agent_reply', riskTier: 'T0', args: {} },
        security: {
          policyDecision: 'ABORTED_IN_FLIGHT_RECALL',
          taintDetected: views.taintDetected,
          taintSources: views.taintSources,
          outputDlpTriggered: false
        },
        result: { status: 'BLOCKED', durationMs: Date.now() - started }
      });
      return;
    }

    this.cfg.telemetry.markMainAgentRun(false);

    // Handle optional tool call via ToolPolicyGuard
    if (plan.toolCall) {
      await this.handlePlannedToolCall(batch, views, secCtx, groupMeta, triggerType, targetMsgId, plan);
      return;
    }

    await this.delivery.dispatchReply(
      this.cfg.adapter,
      {
        tenantId: batch.tenantId,
        channelType: 'group',
        targetId: batch.groupId,
        replyToMsgId: targetMsgId,
        threadId: batch.threadId,
        preferThread: true,
        visibility: 'public',
        compactSummary: plan.compactSummary,
        fullMarkdown: plan.replyMarkdown
      },
      { isExternalGroup: groupMeta.isExternalGroup }
    );
    this.lastBotReplyAt.set(batch.groupId, Date.now());
  }

  private async handlePlannedToolCall(
    batch: MessageBatch,
    views: CompressedDualView,
    secCtx: SecurityContext,
    groupMeta: Awaited<ReturnType<ChannelAdapter['fetchGroupMeta']>>,
    triggerType: 'DIRECT_REPLY' | 'PROACTIVE',
    targetMsgId: string | undefined,
    plan: MainAgentPlan
  ): Promise<void> {
    const tc = plan.toolCall!;
    const toolDef = this.cfg.toolRegistry.get(tc.toolName);
    if (!toolDef) return;

    const targetArtifactScope =
      tc.toolName === 'read_artifact' && typeof tc.args.artifactId === 'string'
        ? this.cfg.artifactVault.get(tc.args.artifactId)?.scope
        : undefined;

    const evaluation: PolicyEvaluation = this.cfg.policyGuard.evaluate(secCtx, {
      toolName: tc.toolName,
      baseRiskTier: toolDef.riskTier,
      args: tc.args,
      triggerType,
      targetArtifactScope,
      taintDetected: views.taintDetected,
      taintSources: views.taintSources,
      humanAuthoredText: views.humanAuthoredText,
      resourceOwners: groupMeta.adminUserIds
    });

    if (evaluation.outcome === 'DENY') {
      await this.cfg.auditLogger.append({
        traceId: batch.traceId,
        tenantId: batch.tenantId,
        channel: {
          type: 'group',
          groupId: batch.groupId,
          isExternalGroup: groupMeta.isExternalGroup,
          sourceMsgIds: batch.messages.map((m) => m.msgId)
        },
        actors: { initiatorUserId: secCtx.requesterUserId },
        tool: { name: tc.toolName, riskTier: evaluation.effectiveRiskTier, args: tc.args },
        security: {
          policyDecision: evaluation.decision,
          taintDetected: views.taintDetected,
          taintSources: views.taintSources,
          outputDlpTriggered: false
        },
        result: { status: 'BLOCKED', error: evaluation.reason, durationMs: 1 }
      });

      await this.delivery.dispatchReply(
        this.cfg.adapter,
        {
          tenantId: batch.tenantId,
          channelType: 'group',
          targetId: batch.groupId,
          replyToMsgId: targetMsgId,
          threadId: batch.threadId,
          preferThread: true,
          visibility: 'public',
          compactSummary: `已拦截工具调用（${tc.toolName}）：${evaluation.reason}`,
          fullMarkdown: `安全策略已拦截该操作（${tc.toolName}）：${evaluation.reason}`
        },
        { isExternalGroup: groupMeta.isExternalGroup }
      );
      return;
    }

    if (evaluation.outcome === 'ALLOW_AUTO') {
      const tStart = Date.now();
      const execOut = await toolDef.execute(evaluation.sanitizedArgs ?? tc.args, {
        securityContext: secCtx,
        oboIdentity: `${secCtx.requesterUserId}@acme.internal`
      });

      const deliveryRes = await this.delivery.dispatchReply(
        this.cfg.adapter,
        {
          tenantId: batch.tenantId,
          channelType: 'group',
          targetId: batch.groupId,
          replyToMsgId: targetMsgId,
          threadId: batch.threadId,
          preferThread: true,
          visibility: 'public',
          requesterUserId: secCtx.requesterUserId,
          compactSummary: execOut.summary.slice(0, 180),
          fullMarkdown: execOut.summary
        },
        {
          isExternalGroup: groupMeta.isExternalGroup,
          forceDlpCheck: evaluation.effectiveRiskTier === 'T1'
        }
      );

      await this.cfg.auditLogger.append({
        traceId: batch.traceId,
        tenantId: batch.tenantId,
        channel: {
          type: 'group',
          groupId: batch.groupId,
          isExternalGroup: groupMeta.isExternalGroup,
          sourceMsgIds: batch.messages.map((m) => m.msgId)
        },
        actors: {
          initiatorUserId: secCtx.requesterUserId,
          executionOboIdentity: `${secCtx.requesterUserId}@acme.internal`
        },
        tool: {
          name: tc.toolName,
          riskTier: evaluation.effectiveRiskTier,
          args: evaluation.sanitizedArgs ?? tc.args
        },
        security: {
          policyDecision: deliveryRes.dlpDowngraded ? 'ALLOW_AUTO_DLP_DOWNGRADED' : 'ALLOW_AUTO',
          taintDetected: views.taintDetected,
          taintSources: views.taintSources,
          outputDlpTriggered: deliveryRes.dlpDowngraded
        },
        result: {
          status: 'SUCCEEDED',
          externalRef: execOut.externalRef,
          durationMs: Date.now() - tStart
        }
      });
      this.lastBotReplyAt.set(batch.groupId, Date.now());
      return;
    }

    // REQUIRE_HITL (T2 / T3): freeze server-side draft & dispatch interactive card
    const initiatorName = batch.messages[batch.messages.length - 1]!.sender.name;
    const approvers = evaluation.allowedApprovers ?? [secCtx.requesterUserId];
    const { action, cardIR } = this.cfg.hitl.createDraft({
      traceId: batch.traceId,
      tenantId: batch.tenantId,
      groupId: batch.groupId,
      threadId: batch.threadId,
      replyToMsgId: targetMsgId,
      initiatorUserId: secCtx.requesterUserId,
      initiatorDisplay: `@${initiatorName}`,
      riskTier: evaluation.effectiveRiskTier as 'T2' | 'T3',
      allowedApprovers: approvers,
      allowedApproverDisplays: approvers.map((id) => `@${id}`),
      taintDetected: views.taintDetected,
      taintSources: views.taintSources,
      taintWarning: evaluation.taintWarning,
      title: tc.title ?? toolDef.title,
      toolName: tc.toolName,
      frozenArgs: evaluation.sanitizedArgs ?? tc.args,
      summaryFields:
        tc.summaryFields ??
        Object.entries(tc.args).map(([k, v]) => ({ label: k, value: String(v) })),
      resourcePrecondition: tc.resourcePrecondition
    });

    const { receipt } = await this.delivery.dispatchHitlCard(this.cfg.adapter, cardIR, {
      isExternalGroup: groupMeta.isExternalGroup
    });
    this.cfg.hitl.attachCardReceipt(action.actionId, receipt.platformMsgId, receipt.updatableHandle);
    this.lastBotReplyAt.set(batch.groupId, Date.now());
  }

  private async handleHitlSubmission(
    ev: Extract<GatewayEvent, { type: 'hitl.action_submitted' }>
  ): Promise<void> {
    const unified = this.cfg.identityMapper.resolve(ev.platform, ev.clickerUserId);
    const decision = this.cfg.hitl.submitDecision({
      actionId: ev.actionId,
      clickerUserId: unified.employeeId,
      operation: ev.operation,
      editedFields: ev.editedFields
    });

    // Immediate <=50ms synchronous ACK to satisfy platform 3-second callback timeout
    if (ev.interactionToken && this.cfg.adapter.ackInteraction) {
      await this.cfg.adapter.ackInteraction(ev.interactionToken, {
        toast: { type: decision.toastType, message: decision.toastMessage },
        immediateCardUpdate: decision.accepted ? decision.cardIR : undefined
      });
    }

    if (!decision.accepted || !decision.action) {
      // If card just expired on click and platform supports callback-token update, refresh it now
      if (decision.action?.status === 'EXPIRED' && decision.cardIR) {
        await this.delivery.tryUpdateHitlCard(
          this.cfg.adapter,
          decision.action.updatableHandle,
          decision.cardIR,
          { interactionToken: ev.interactionToken }
        );
      }
      return;
    }

    // If rejected, update card in place and stop
    if (!decision.shouldExecuteNow) {
      if (decision.cardIR) {
        await this.delivery.tryUpdateHitlCard(
          this.cfg.adapter,
          decision.action.updatableHandle,
          decision.cardIR,
          { interactionToken: ev.interactionToken }
        );
      }
      return;
    }

    // Execute frozen tool args using approver's OBO identity
    const action: PendingAction = decision.action;
    const toolDef = this.cfg.toolRegistry.get(action.toolName);
    const { cardIR } = await this.cfg.hitl.finalizeExecution(action.actionId, async (frozen) => {
      if (!toolDef) throw new Error(`Tool ${frozen.toolName} not registered`);
      const out = await toolDef.execute(frozen.frozenArgs, {
        securityContext: {
          tenantId: frozen.tenantId,
          requesterUserId: frozen.decidedBy ?? frozen.initiatorUserId,
          channelType: 'group',
          currentGroupId: frozen.groupId,
          isExternalGroup: false,
          isGroupAdmin: true,
          allowedProjectIds: [],
          activeMemberGroupIds: [frozen.groupId]
        },
        oboIdentity: `${frozen.decidedBy ?? frozen.initiatorUserId}@acme.internal`,
        idempotencyKey: frozen.idempotencyKey
      });
      return { summary: out.summary, externalRef: out.externalRef };
    });

    await this.delivery.tryUpdateHitlCard(
      this.cfg.adapter,
      action.updatableHandle,
      cardIR,
      { interactionToken: ev.interactionToken }
    );
  }

  async sweepExpiredHitlCards(now = Date.now()): Promise<number> {
    const expired = this.cfg.hitl.sweepExpired(now);
    for (const { action, cardIR } of expired) {
      await this.delivery.tryUpdateHitlCard(
        this.cfg.adapter,
        action.updatableHandle,
        cardIR,
        { isProactiveExpiry: true }
      );
    }
    return expired.length;
  }

  shutdown(): void {
    this.debounce.clearAllTimers();
    this.proactiveQueue.clearAll();
  }
}
