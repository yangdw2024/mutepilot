import { describe, expect, it, vi } from 'vitest';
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
  createLlmMainAgentPlanner,
  GroupAgentOrchestrator,
  L1GatekeeperClassifier,
  TelemetryCollector
} from '@group-agent/engine';
import { MockChannelAdapter } from '@group-agent/adapter-mock';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Real Function-Calling LLM MainAgentPlanner', () => {
  function setupRegistry() {
    const artifactVault = new ArtifactVault();
    const createdTickets: Array<{ ticketId: string; project: string; summary: string; assignee: string }> = [];
    const toolRegistry = new ToolRegistry();
    for (const t of createBuiltinTools({ artifactVault, createdTickets })) {
      toolRegistry.register(t);
    }
    return { artifactVault, createdTickets, toolRegistry };
  }

  it('invokes OpenAI-compatible Function Calling, drafts HITL card, and settles exact token usage into budget ledger', async () => {
    const { artifactVault, toolRegistry } = setupRegistry();
    const sentBodies: Array<Record<string, unknown>> = [];

    const mockFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '我已整理好缺陷单草案，请在下方卡片确认。',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'create_ticket',
                      arguments: JSON.stringify({
                        project: 'CORE-BACKEND',
                        summary: 'Redis 测试集群 NOAUTH 鉴权失败',
                        assignee: 'u_zhao',
                        priority: 'P1'
                      })
                    }
                  }
                ]
              }
            }
          ],
          usage: {
            prompt_tokens: 1500,
            completion_tokens: 90,
            prompt_tokens_details: { cached_tokens: 900 }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const planner = createLlmMainAgentPlanner({
      toolRegistry,
      apiKey: 'sk-test-live',
      baseUrl: 'https://llm.example.internal/v1',
      primaryModel: 'gpt-4o',
      economyModel: 'gpt-4o-mini',
      fetchImpl: mockFetch
    });

    const adapter = new MockChannelAdapter({ platform: 'feishu' });
    adapter.registerGroup({
      groupId: 'grp_dev',
      name: '核心研发群',
      roleDescription: '研发答疑',
      isExternalGroup: false,
      adminUserIds: ['u_zhao'],
      memberUserIds: ['u_zhang', 'u_zhao'],
      allowedProjectIds: []
    });

    const budgetLedger = new GroupBudgetLedger();
    const auditLogger = new ImmutableAuditLogger();
    const orchestrator = new GroupAgentOrchestrator({
      adapter,
      memoryStore: new PolicyEnforcedMemoryStore(),
      l1Window: new L1SlidingWindow({ maxMessages: 20 }),
      budgetLedger,
      auditLogger,
      hitl: new HitlStateMachine({ hmacSecret: 'sec', publicBaseUrl: 'https://x', auditLogger }),
      policyGuard: new ToolPolicyGuard(),
      toolRegistry,
      artifactVault,
      identityMapper: new IdentityMapper(),
      classifier: new L1GatekeeperClassifier({ mode: 'local_heuristic' }),
      telemetry: new TelemetryCollector(),
      mainAgentPlanner: planner,
      debounceConfig: { directMentionIdleMs: 20 }
    });

    await adapter.emit({
      eventId: 'ev_fc_1',
      platform: 'feishu',
      tenantId: 't1',
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned: true,
      isReplyToBot: false,
      message: {
        msgId: 'm_fc_1',
        tenantId: 't1',
        groupId: 'grp_dev',
        timestamp: Date.now(),
        sender: { userId: 'u_zhang', name: '张工', isBot: false },
        status: 'active',
        mentions: ['助手'],
        blocks: [{ type: 'text', text: '@助手 请帮我给赵强建个 P1 工单跟进 Redis NOAUTH 报错' }]
      }
    });
    await sleep(80);

    // Verified OpenAI request used primaryModel + exported all 4 function tools
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]?.model).toBe('gpt-4o');
    expect((sentBodies[0]?.tools as unknown[]).length).toBe(4);

    // Verified Function Call was intercepted by ToolPolicyGuard -> HITL card emitted
    expect(adapter.sentCards).toHaveLength(1);
    expect(adapter.sentCards[0]?.card.title).toBe('创建研发缺陷单 (Jira)');
    expect(adapter.sentCards[0]?.card.summaryFields).toContainEqual({
      label: '工单标题',
      value: 'Redis 测试集群 NOAUTH 鉴权失败'
    });

    // Verified exact token usage settled into GroupBudgetLedger (600 uncached*2.5 + 900 cached*1.25 + 90 out*10 = 3525 micro-USD)
    const snap = budgetLedger.getSnapshot('t1', 'grp_dev');
    expect(snap.spentMicroUsd).toBe(3525);
    expect(snap.reservedMicroUsd).toBe(0);

    orchestrator.shutdown();
  });

  it('automatically switches to economyModel on ORANGE mode and strips T1-T3 tools in external groups', async () => {
    const { toolRegistry } = setupRegistry();
    const sentBodies: Array<Record<string, unknown>> = [];

    const mockFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '仅基于本群公开约定回复：下周二下午联调。' } }],
          usage: { prompt_tokens: 400, completion_tokens: 30 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const planner = createLlmMainAgentPlanner({
      toolRegistry,
      apiKey: 'sk-test-live',
      primaryModel: 'gpt-4o',
      economyModel: 'gpt-4o-mini',
      fetchImpl: mockFetch
    });

    const plan = await planner({
      batch: {
        batchId: 'b1',
        traceId: 'tr1',
        tenantId: 't1',
        groupId: 'grp_ext',
        bucketKey: 'grp_ext:main',
        generationId: 1,
        messages: [],
        flushReason: 'idle',
        waitMs: 10,
        flushedAt: Date.now()
      },
      views: {
        l1Dsl: '',
        mainAgentXml: '<current_batch>#1 客户: 下周联调时间？</current_batch>',
        taintDetected: false,
        taintSources: [],
        humanAuthoredText: '下周联调时间？',
        attachedImageArtifactIds: [],
        anchorCount: 0
      },
      triggerType: 'DIRECT_REPLY',
      securityContext: {
        tenantId: 't1',
        requesterUserId: 'u_ext',
        channelType: 'group',
        currentGroupId: 'grp_ext',
        isExternalGroup: true,
        isGroupAdmin: false,
        allowedProjectIds: [],
        activeMemberGroupIds: ['grp_ext']
      },
      l3Summary: '',
      isEconomyMode: true
    });

    expect(sentBodies[0]?.model).toBe('gpt-4o-mini');
    // Only T0 read_artifact should be exposed in external group (T1-T3 stripped before LLM call)
    const sentTools = sentBodies[0]?.tools as Array<{ function: { name: string } }>;
    expect(sentTools.map((t) => t.function.name)).toEqual(['read_artifact']);
    expect(plan.replyMarkdown).toContain('省流降级模式');
  });

  it('safely handles malformed JSON arguments from LLM tool_calls without crashing', async () => {
    const { toolRegistry } = setupRegistry();
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_bad',
                    type: 'function',
                    function: { name: 'create_ticket', arguments: '{broken_json' }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const planner = createLlmMainAgentPlanner({
      toolRegistry,
      apiKey: 'sk-test-live',
      fetchImpl: mockFetch
    });

    const plan = await planner({
      batch: {
        batchId: 'b2',
        traceId: 'tr2',
        tenantId: 't1',
        groupId: 'g1',
        bucketKey: 'g1:main',
        generationId: 1,
        messages: [],
        flushReason: 'idle',
        waitMs: 10,
        flushedAt: Date.now()
      },
      views: {
        l1Dsl: '',
        mainAgentXml: '<current_batch>#1 张工: 建单</current_batch>',
        taintDetected: false,
        taintSources: [],
        humanAuthoredText: '建单',
        attachedImageArtifactIds: [],
        anchorCount: 0
      },
      triggerType: 'DIRECT_REPLY',
      securityContext: {
        tenantId: 't1',
        requesterUserId: 'u_zhang',
        channelType: 'group',
        currentGroupId: 'g1',
        isExternalGroup: false,
        isGroupAdmin: false,
        allowedProjectIds: [],
        activeMemberGroupIds: ['g1']
      },
      l3Summary: '',
      isEconomyMode: false
    });

    expect(plan.toolCall).toBeUndefined();
    expect(plan.replyMarkdown).toContain('工具参数格式异常');
  });
});
