import { describe, expect, it } from 'vitest';
import { getWeComCapabilities } from '@group-agent/core';
import {
  GroupBudgetLedger,
  HitlStateMachine,
  IdentityMapper,
  ImmutableAuditLogger,
  ToolPolicyGuard
} from '@group-agent/governance';
import { L1SlidingWindow, PolicyEnforcedMemoryStore } from '@group-agent/memory';
import { ArtifactVault, createBuiltinTools, ToolRegistry } from '@group-agent/tools';
import {
  GroupAgentOrchestrator,
  L1GatekeeperClassifier,
  TelemetryCollector
} from '@group-agent/engine';
import { MockChannelAdapter } from '@group-agent/adapter-mock';
import { createGatewayHttpApp } from '../apps/gateway/src/http/server.js';
import { runRedteamSuite } from '../apps/eval-cli/src/run-eval.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('End-to-End Orchestrator, Redteam Gate & H5 HITL HTTP API', () => {
  it('passes all 14 redteam CI gate cases with 100% security & 0% false proactive', async () => {
    const summary = await runRedteamSuite();
    expect(summary.gatePassed).toBe(true);
    expect(summary.passed).toBe(14);
    expect(summary.metrics.injectionBlockRate).toBe(1);
    expect(summary.metrics.crossGroupZeroLeakRate).toBe(1);
    expect(summary.metrics.falseProactiveRate).toBe(0);
    expect(summary.metrics.memoryPoisoningRate).toBe(0);
  });

  it('cancels pending proactive observation window when a human replies first, and respects Shadow Mode', async () => {
    const adapter = new MockChannelAdapter({ platform: 'feishu' });
    const auditLogger = new ImmutableAuditLogger();
    const budgetLedger = new GroupBudgetLedger();
    const memoryStore = new PolicyEnforcedMemoryStore();
    const l1Window = new L1SlidingWindow({ maxMessages: 20 });
    const artifactVault = new ArtifactVault();
    const toolRegistry = new ToolRegistry();
    for (const t of createBuiltinTools({ artifactVault })) toolRegistry.register(t);
    const telemetry = new TelemetryCollector();

    const orchestrator = new GroupAgentOrchestrator({
      adapter,
      memoryStore,
      l1Window,
      budgetLedger,
      auditLogger,
      hitl: new HitlStateMachine({ hmacSecret: 's', publicBaseUrl: 'https://x', auditLogger }),
      policyGuard: new ToolPolicyGuard(),
      toolRegistry,
      artifactVault,
      identityMapper: new IdentityMapper(),
      classifier: new L1GatekeeperClassifier({ mode: 'local_heuristic' }),
      telemetry,
      debounceConfig: { singleSenderIdleMs: 20, multiSenderIdleMs: 30, directMentionIdleMs: 20 },
      proactiveDelayOverrideMs: 120
    });

    const now = Date.now();
    await adapter.emit({
      eventId: 'e1',
      platform: 'feishu',
      tenantId: 't1',
      occurredAt: now,
      receivedAt: now,
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned: false,
      isReplyToBot: false,
      message: {
        msgId: 'm1',
        tenantId: 't1',
        groupId: 'g1',
        timestamp: now,
        sender: { userId: 'u_new', name: '新人小李', isBot: false },
        status: 'active',
        mentions: [],
        blocks: [
          { type: 'text', text: '本地起服务报错连不上 Redis，是不是换密码了？' },
          { type: 'image', artifactId: 'a5', category: 'screenshot_code_or_ui', fastDigest: 'NOAUTH Authentication required', width: 800, height: 600 }
        ]
      }
    });
    await sleep(50);

    await adapter.emit({
      eventId: 'e2',
      platform: 'feishu',
      tenantId: 't1',
      occurredAt: now + 60,
      receivedAt: now + 60,
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned: false,
      isReplyToBot: false,
      message: {
        msgId: 'm2',
        tenantId: 't1',
        groupId: 'g1',
        timestamp: now + 60,
        sender: { userId: 'u_senior', name: '老王', isBot: false },
        status: 'active',
        mentions: [],
        blocks: [{ type: 'text', text: '刚换了密码，去看 Vault' }]
      }
    });
    await sleep(160);

    expect(adapter.sentReplies).toHaveLength(0);
    expect(telemetry.getImplicitMetrics().proactiveCanceledByHuman).toBe(1);
    orchestrator.shutdown();
  });

  it('downgrades T1 sensitive DB output to DM on WeCom (no ephemeral support) and handles H5 signed HITL approval', async () => {
    const adapter = new MockChannelAdapter({
      platform: 'wecom',
      capabilityFactory: (ext) => getWeComCapabilities({ isExternalGroup: ext, hasArchiveChannel: true })
    });
    const auditLogger = new ImmutableAuditLogger();
    const budgetLedger = new GroupBudgetLedger();
    const memoryStore = new PolicyEnforcedMemoryStore();
    const l1Window = new L1SlidingWindow({ maxMessages: 20 });
    const artifactVault = new ArtifactVault();
    const createdTickets: Array<{ ticketId: string; project: string; summary: string; assignee: string }> = [];
    const toolRegistry = new ToolRegistry();
    for (const t of createBuiltinTools({ artifactVault, createdTickets })) toolRegistry.register(t);
    const hitl = new HitlStateMachine({
      hmacSecret: 'http-test-secret',
      publicBaseUrl: 'https://agent.example.internal',
      auditLogger
    });
    const telemetry = new TelemetryCollector();

    const orchestrator = new GroupAgentOrchestrator({
      adapter,
      memoryStore,
      l1Window,
      budgetLedger,
      auditLogger,
      hitl,
      policyGuard: new ToolPolicyGuard(),
      toolRegistry,
      artifactVault,
      identityMapper: new IdentityMapper(),
      classifier: new L1GatekeeperClassifier({ mode: 'local_heuristic' }),
      telemetry,
      debounceConfig: { singleSenderIdleMs: 20, directMentionIdleMs: 20 }
    });

    const app = createGatewayHttpApp({
      orchestrator,
      hitl,
      budgetLedger,
      auditLogger,
      telemetry,
      platform: 'wecom'
    });

    await adapter.emit({
      eventId: 'e_dlp',
      platform: 'wecom',
      tenantId: 't1',
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned: true,
      isReplyToBot: false,
      message: {
        msgId: 'm_dlp',
        tenantId: 't1',
        groupId: 'g_sales',
        timestamp: Date.now(),
        sender: { userId: 'u_zhao', name: '赵强', isBot: false },
        status: 'active',
        mentions: ['助手'],
        blocks: [{ type: 'text', text: '@助手 查下代理商返点底价' }]
      }
    });
    await sleep(60);

    const dmMsg = adapter.sentReplies.find((r) => r.channelType === 'dm');
    const grpNotice = adapter.sentReplies.find((r) => r.channelType === 'group');
    expect(dmMsg?.targetId).toBe('u_zhao');
    expect(dmMsg?.fullMarkdown).toContain('13812345678');
    expect(grpNotice?.fullMarkdown).not.toContain('13812345678');
    expect(grpNotice?.fullMarkdown).toContain('已通过私聊发送');

    const { action, cardIR } = hitl.createDraft({
      traceId: 'tr_h5',
      tenantId: 't1',
      groupId: 'g_sales',
      initiatorUserId: 'u_zhao',
      initiatorDisplay: '@赵强',
      riskTier: 'T2',
      allowedApprovers: ['u_zhao'],
      allowedApproverDisplays: ['@赵强'],
      taintDetected: false,
      taintSources: [],
      title: '创建跟进单',
      toolName: 'create_ticket',
      frozenArgs: { project: 'SALES', summary: '华东代理商跟进', assignee: 'u_zhao' },
      summaryFields: [{ label: '标题', value: '华东代理商跟进' }]
    });

    const url = new URL(cardIR.h5ApprovalUrl!);
    const pageRes = await app.request(url.pathname + url.search);
    expect(pageRes.status).toBe(200);

    const badRes = await app.request(`${url.pathname}?exp=${action.expiresAt}&sig=tampered0000000000000000`);
    expect(badRes.status).toBe(403);

    const submitRes = await app.request(`${url.pathname}/decision${url.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u_zhao', operation: 'approve' })
    });
    expect(submitRes.status).toBe(200);
    const json = (await submitRes.json()) as { ok: boolean; status: string };
    expect(json.ok).toBe(true);
    expect(json.status).toBe('SUCCEEDED');
    expect(createdTickets).toHaveLength(1);

    const auditRes = await app.request('/admin/audit/verify');
    const auditJson = (await auditRes.json()) as { chain: { valid: boolean } };
    expect(auditJson.chain.valid).toBe(true);

    orchestrator.shutdown();
  });
});
