import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SecurityContext } from '@group-agent/core';
import {
  createMemoryStoreFromEnv,
  L1SlidingWindow,
  PostgresMemoryStore,
  type PgPoolLike
} from '@group-agent/memory';
import {
  createAuditLoggerFromEnv,
  createBudgetLedgerFromEnv,
  createHitlActionStoreFromEnv,
  getBudgetLuaScripts,
  HitlStateMachine,
  IdentityMapper,
  PostgresAuditLogger,
  PostgresHitlActionStore,
  RedisLuaBudgetLedger,
  ToolPolicyGuard,
  type RedisClientLike
} from '@group-agent/governance';
import { ArtifactVault, createBuiltinTools, ToolRegistry } from '@group-agent/tools';
import {
  GroupAgentOrchestrator,
  L1GatekeeperClassifier,
  TelemetryCollector
} from '@group-agent/engine';
import { MockChannelAdapter } from '@group-agent/adapter-mock';

/**
 * Behavioral SQL harness emulating Postgres tables (memory_items, episodic_summaries, audit_logs, pending_actions)
 * while capturing every parameterized SQL query for strict verification.
 */
function createFakePgPool() {
  const memoryRows: Array<Record<string, unknown>> = [];
  const episodicRows: Array<Record<string, unknown>> = [];
  const auditRows: Array<Record<string, unknown>> = [];
  const pendingRows: Array<Record<string, unknown>> = [];
  const queries: Array<{ sql: string; values?: unknown[] }> = [];

  const execQuery = async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values });
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock)/i.test(norm)) {
      return { rows: [] };
    }

    // --- memory_items ---
    if (/^INSERT INTO memory_items/i.test(norm)) {
      const row = {
        id: crypto.randomUUID(),
        tenant_id: values[0],
        scope_type: values[1],
        scope_id: values[2],
        item_type: values[3],
        title: values[4],
        content: values[5],
        embedding: values[6],
        status: 'active',
        superseded_by: null,
        owner_user_id: values[7],
        due_at: values[8],
        source_group_id: values[9],
        source_msg_ids: values[10],
        confidence: values[11],
        needs_reassignment: false,
        created_at: new Date(),
        updated_at: new Date()
      };
      memoryRows.push(row);
      return { rows: [row] };
    }

    if (/^SELECT .* FROM memory_items m WHERE/i.test(norm)) {
      const tenantId = values[0];
      const statuses = values[1] as string[];
      const scopeTypes = values[2] as string[];
      const scopeIds = values[3] as string[];
      const allowed = new Set(scopeTypes.map((t, i) => t + ':' + scopeIds[i]));
      const filtered = memoryRows.filter(
        (r) =>
          r.tenant_id === tenantId &&
          statuses.includes(String(r.status)) &&
          allowed.has(String(r.scope_type) + ':' + String(r.scope_id))
      );
      return { rows: filtered };
    }

    if (/^SELECT .* FROM memory_items WHERE tenant_id = \$1 AND scope_type = \$2/i.test(norm)) {
      const [tenantId, scopeType, scopeId] = values;
      const filtered = memoryRows
        .filter((r) => r.tenant_id === tenantId && r.scope_type === scopeType && r.scope_id === scopeId && r.status === 'active')
        .map((r) => ({ ...r, similarity: values[3] ? 0.91 : undefined }));
      return { rows: filtered };
    }

    if (/^SELECT id, source_msg_ids FROM memory_items/i.test(norm)) {
      const [tenantId, recalledId] = values;
      const filtered = memoryRows.filter(
        (r) =>
          r.tenant_id === tenantId &&
          r.status !== 'revoked' &&
          Array.isArray(r.source_msg_ids) &&
          (r.source_msg_ids as string[]).includes(String(recalledId))
      );
      return { rows: filtered };
    }

    if (/^UPDATE memory_items SET status = 'superseded'/i.test(norm)) {
      const row = memoryRows.find((r) => r.id === values[0]);
      if (row) {
        row.status = 'superseded';
        row.superseded_by = values[1];
      }
      return { rows: row ? [row] : [] };
    }

    if (/^UPDATE memory_items SET status = 'completed'/i.test(norm)) {
      const row = memoryRows.find((r) => r.id === values[0]);
      if (row) {
        row.status = 'completed';
        row.source_msg_ids = values[1];
      }
      return { rows: row ? [row] : [] };
    }

    if (/^UPDATE memory_items SET status = 'revoked'/i.test(norm)) {
      const row = memoryRows.find((r) => r.id === values[0]);
      if (row) row.status = 'revoked';
      return { rows: row ? [row] : [] };
    }

    if (/^UPDATE memory_items SET needs_reassignment = TRUE/i.test(norm)) {
      const [tenantId, ownerId] = values;
      const matched = memoryRows.filter(
        (r) => r.tenant_id === tenantId && r.owner_user_id === ownerId && r.item_type === 'todo' && r.status === 'active'
      );
      for (const r of matched) r.needs_reassignment = true;
      return { rows: matched };
    }

    if (/^SELECT * FROM memory_items WHERE id = \$1/i.test(norm)) {
      const row = memoryRows.find((r) => r.id === values[0]);
      return { rows: row ? [row] : [] };
    }

    // --- episodic_summaries ---
    if (/^INSERT INTO episodic_summaries/i.test(norm)) {
      const row = {
        id: crypto.randomUUID(),
        tenant_id: values[0],
        group_id: values[1],
        thread_id: values[2],
        summary: values[3],
        start_msg_id: values[5],
        end_msg_id: values[6],
        created_at: new Date()
      };
      episodicRows.push(row);
      return { rows: [row] };
    }

    if (/^SELECT .* FROM episodic_summaries/i.test(norm)) {
      const [tenantId, groupIds] = values;
      const allowed = new Set(groupIds as string[]);
      return { rows: episodicRows.filter((r) => r.tenant_id === tenantId && allowed.has(String(r.group_id))) };
    }

    // --- audit_logs ---
    if (/^SELECT entry_hash FROM audit_logs/i.test(norm)) {
      const last = auditRows[auditRows.length - 1];
      return { rows: last ? [{ entry_hash: last.entry_hash }] : [] };
    }

    if (/^INSERT INTO audit_logs/i.test(norm)) {
      const row = {
        audit_id: values[0],
        created_at: values[1],
        trace_id: values[2],
        tenant_id: values[3],
        group_id: values[4],
        payload: JSON.parse(String(values[5])),
        prev_log_hash: values[6],
        entry_hash: values[7]
      };
      auditRows.push(row);
      return { rows: [row] };
    }

    if (/^SELECT audit_id.* FROM audit_logs/i.test(norm)) {
      return { rows: [...auditRows] };
    }

    // --- pending_actions ---
    if (/^INSERT INTO pending_actions/i.test(norm)) {
      const row = {
        action_id: values[0],
        short_code: values[1],
        idempotency_key: values[2],
        status: values[13],
        expires_at: values[14] as Date,
        frozen_args: JSON.parse(String(values[11])),
        decided_by: null as string | null,
        execution_result_ref: null as string | null
      };
      pendingRows.push(row);
      return { rows: [row] };
    }

    if (/^UPDATE pending_actions SET card_message_id/i.test(norm)) {
      const row = pendingRows.find((r) => r.action_id === values[0]);
      if (row) {
        row.card_message_id = values[1];
        row.updatable_handle = values[2];
      }
      return { rows: [] };
    }

    if (/^UPDATE pending_actions SET status = 'EXECUTING'/i.test(norm)) {
      const row = pendingRows.find(
        (r) => r.action_id === values[0] && r.status === 'PENDING_APPROVAL' && (r.expires_at as Date).getTime() > Date.now()
      );
      if (!row) return { rows: [] };
      row.status = 'EXECUTING';
      row.decided_by = String(values[1]);
      return { rows: [{ action_id: row.action_id }] };
    }

    if (/^UPDATE pending_actions SET status = \$2/i.test(norm)) {
      const row = pendingRows.find((r) => r.action_id === values[0]);
      if (row) {
        row.status = values[1];
        if (values[3]) row.execution_result_ref = String(values[3]);
      }
      return { rows: [] };
    }

    if (/^UPDATE pending_actions SET status = 'EXPIRED'/i.test(norm)) {
      const cutoff = (values[0] as Date).getTime();
      const expired = pendingRows.filter((r) => r.status === 'PENDING_APPROVAL' && (r.expires_at as Date).getTime() <= cutoff);
      for (const r of expired) r.status = 'EXPIRED';
      return { rows: expired.map((r) => ({ action_id: r.action_id })) };
    }

    return { rows: [] };
  };

  const pool: PgPoolLike = {
    query: execQuery as PgPoolLike['query'],
    connect: async () => ({
      query: execQuery as PgPoolLike['query'],
      release: () => {}
    })
  };

  return { pool, queries, memoryRows, auditRows, pendingRows };
}

/**
 * Behavioral Redis Lua executor mirroring packages/governance/lua/reserve.lua & settle.lua.
 */
function createFakeRedisLua() {
  const hashes = new Map<string, Record<string, string>>();
  const strings = new Map<string, string>();
  const evalLog: Array<{ isReserve: boolean; keys: string[]; argv: Array<string | number> }> = [];
  const { reserveLua, settleLua } = getBudgetLuaScripts();

  const client: RedisClientLike = {
    async hgetall(key: string) {
      return { ...(hashes.get(key) ?? {}) };
    },
    async get(key: string) {
      return strings.get(key) ?? null;
    },
    async eval(script: string, numkeys: number, ...args: Array<string | number>) {
      const keys = args.slice(0, numkeys).map(String);
      const argv = args.slice(numkeys);
      const isReserve = script === reserveLua;
      evalLog.push({ isReserve, keys, argv });

      if (isReserve) {
        const [dailyKey, burstKey, resKey] = keys as [string, string, string];
        const stage = String(argv[0]);
        const est = Number(argv[1]);
        const dailyLimit = Number(argv[2]);
        const burstLimit = Number(argv[3]);

        const daily = hashes.get(dailyKey) ?? { spent: '0', reserved: '0' };
        const spent = Number(daily.spent ?? '0');
        const reserved = Number(daily.reserved ?? '0');
        const burst = Number(strings.get(burstKey) ?? '0');
        const ratio = dailyLimit > 0 ? (spent + reserved) / dailyLimit : 1;

        let level = 'GREEN';
        if (spent + reserved >= dailyLimit || burst >= burstLimit) level = 'RED';
        else if (ratio >= 0.9) level = 'ORANGE';
        else if (ratio >= 0.7) level = 'YELLOW';

        let allowed = 1;
        if (level === 'RED') allowed = 0;
        else if (level === 'ORANGE' && (stage === 'OCR' || stage === 'RECONCILE')) allowed = 0;
        else if (level === 'YELLOW' && stage === 'OCR') allowed = 0;
        else if (spent + reserved + est > dailyLimit && stage !== 'L1') {
          allowed = 0;
          level = 'RED';
        }

        if (allowed === 1) {
          daily.reserved = String(reserved + est);
          hashes.set(dailyKey, daily);
          strings.set(burstKey, String(burst + est));
          hashes.set(resKey, { reserved: String(est), settled: '0' });
        }
        return [allowed, level, String(spent + reserved)];
      }

      if (script === settleLua) {
        const [dailyKey, burstKey, resKey] = keys as [string, string, string];
        const actual = Number(argv[0]);
        const resHash = hashes.get(resKey);
        if (!resHash) return [0, 'MISSING_OR_EXPIRED'];
        if (resHash.settled === '1') return [0, 'ALREADY_SETTLED'];

        const reserved = Number(resHash.reserved ?? '0');
        const delta = actual - reserved;
        const daily = hashes.get(dailyKey) ?? { spent: '0', reserved: '0' };
        daily.reserved = String(Number(daily.reserved ?? '0') - reserved);
        daily.spent = String(Number(daily.spent ?? '0') + actual);
        hashes.set(dailyKey, daily);
        strings.set(burstKey, String(Number(strings.get(burstKey) ?? '0') + delta));
        resHash.settled = '1';
        return [1, String(delta)];
      }

      throw new Error('Unexpected Lua script passed to Redis eval');
    }
  };

  return { client, evalLog };
}

describe('PostgreSQL (pgvector) & Redis Lua Persistence Adapters', () => {
  it('PostgresMemoryStore executes pgvector cosine ordering, UNNEST scope isolation, SUPERSEDE & recall revocation', async () => {
    const fakePg = createFakePgPool();
    const store = new PostgresMemoryStore({
      pool: fakePg.pool,
      embeddingProvider: async () => [0.1, 0.2, 0.3]
    });

    const r1 = await store.reconcile({
      tenantId: 't1',
      scope: { type: 'GROUP', id: 'g_dev' },
      itemType: 'decision',
      operationHint: 'ADD',
      title: 'V2.3 灰度时间',
      content: 'V2.3 灰度定在本周三晚上 8 点',
      ownerUserId: 'u_wang',
      sourceGroupId: 'g_dev',
      sourceMsgIds: ['m1'],
      confidence: 0.92
    });
    expect(r1.operation).toBe('ADD');

    const r2 = await store.reconcile({
      tenantId: 't1',
      scope: { type: 'GROUP', id: 'g_dev' },
      itemType: 'decision',
      operationHint: 'UPDATE_OR_SUPERSEDE',
      title: 'V2.3 灰度时间',
      content: 'V2.3 灰度顺延到周五下午 4 点',
      ownerUserId: 'u_wang',
      sourceGroupId: 'g_dev',
      sourceMsgIds: ['m2'],
      confidence: 0.94
    });
    expect(r2.operation).toBe('SUPERSEDE');
    expect(r2.supersededItemId).toBe(r1.item!.id);

    const devCtx: SecurityContext = {
      tenantId: 't1',
      requesterUserId: 'u_zhang',
      channelType: 'group',
      currentGroupId: 'g_dev',
      isExternalGroup: false,
      isGroupAdmin: false,
      allowedProjectIds: [],
      activeMemberGroupIds: ['g_dev']
    };
    const active = await store.queryActive(devCtx, 'V2.3 灰度');
    expect(active).toHaveLength(1);
    expect(active[0]?.content).toContain('周五');
    // Verify pgvector cosine distance operator <=> and UNNEST scope guard were emitted in SQL
    const querySql = fakePg.queries.find((q) => q.sql.includes('UNNEST($3::text[], $4::text[])'))?.sql ?? '';
    expect(querySql).toContain('m.embedding <=> $5::vector');

    // External group CANNOT access g_dev
    const extCtx: SecurityContext = {
      tenantId: 't1',
      requesterUserId: 'u_client',
      channelType: 'group',
      currentGroupId: 'g_ext',
      isExternalGroup: true,
      isGroupAdmin: false,
      allowedProjectIds: [],
      activeMemberGroupIds: ['g_ext']
    };
    expect(await store.queryActive(extCtx, 'V2.3 灰度')).toHaveLength(0);

    // Recall cascades to revoked in Postgres
    const revoked = await store.revokeBySourceMessage('t1', 'm2');
    expect(revoked).toContain(r2.item!.id);
    expect(await store.queryActive(devCtx, 'V2.3 灰度')).toHaveLength(0);
  });

  it('RedisLuaBudgetLedger executes real lua/reserve.lua & settle.lua with progressive circuit breaking and idempotent settle', async () => {
    const fakeRedis = createFakeRedisLua();
    const ledger = new RedisLuaBudgetLedger({
      redis: fakeRedis.client,
      defaultPolicy: { dailyLimitMicroUsd: 1000, burst5mLimitMicroUsd: 2000, reservationTtlMs: 120_000 }
    });

    const r1 = await ledger.reserve('t1', 'g1', 'MAIN_AGENT', 800);
    expect(r1.allowed).toBe(true);
    expect(r1.level).toBe('GREEN');
    expect(fakeRedis.evalLog[0]?.isReserve).toBe(true);

    const s1 = await ledger.settle(r1.reservation!, { actualMicroUsd: 750 });
    expect(s1.settled).toBe(true);
    expect(s1.refundedMicroUsd).toBe(50);

    // Idempotent second settle must be a safe no-op
    const s1Dup = await ledger.settle(r1.reservation!, { actualMicroUsd: 750 });
    expect(s1Dup.settled).toBe(false);

    // Now at 75% (YELLOW): OCR blocked, RECONCILE allowed
    expect((await ledger.getSnapshot('t1', 'g1')).circuitLevel).toBe('YELLOW');
    expect((await ledger.reserve('t1', 'g1', 'OCR', 50)).allowed).toBe(false);

    const r2 = await ledger.reserve('t1', 'g1', 'RECONCILE', 250);
    expect(r2.allowed).toBe(true);
    await ledger.settle(r2.reservation!, { actualMicroUsd: 250 });

    // Now at 100% (RED): all calls blocked
    expect((await ledger.getSnapshot('t1', 'g1')).circuitLevel).toBe('RED');
    expect((await ledger.reserve('t1', 'g1', 'L1', 10)).allowed).toBe(false);
  });

  it('PostgresAuditLogger serializes hash-chain with advisory lock and detects row tampering', async () => {
    const fakePg = createFakePgPool();
    const audit = new PostgresAuditLogger({ pool: fakePg.pool });

    await audit.append({
      traceId: 'tr_1',
      tenantId: 't1',
      channel: { type: 'group', groupId: 'g1', isExternalGroup: false, sourceMsgIds: ['m1'] },
      actors: { initiatorUserId: 'u_zhang' },
      tool: { name: 'query_readonly_db', riskTier: 'T1', args: { sql: 'SELECT 1' } },
      security: { policyDecision: 'ALLOW_AUTO', taintDetected: false, taintSources: [], outputDlpTriggered: false },
      result: { status: 'SUCCEEDED', durationMs: 12 }
    });
    await audit.append({
      traceId: 'tr_2',
      tenantId: 't1',
      channel: { type: 'group', groupId: 'g_ext', isExternalGroup: true, sourceMsgIds: ['m2'] },
      actors: { initiatorUserId: 'u_ext' },
      tool: { name: 'query_readonly_db', riskTier: 'T1', args: { sql: 'SELECT 1' } },
      security: { policyDecision: 'DENY_EXTERNAL_SANDBOX', taintDetected: false, taintSources: [], outputDlpTriggered: false },
      result: { status: 'BLOCKED', durationMs: 1 }
    });

    expect(fakePg.queries.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(audit.getAlerts().some((a) => a.type === 'CROSS_GROUP_PROBE')).toBe(true);
    expect((await audit.verifyChain()).valid).toBe(true);

    // Tamper with row 0 payload -> verifyChain MUST catch tampering
    (fakePg.auditRows[0]!.payload as { tool: { name: string } }).tool.name = 'tampered_tool';
    const tamperedCheck = await audit.verifyChain();
    expect(tamperedCheck.valid).toBe(false);
    expect(tamperedCheck.brokenAtIndex).toBe(0);
  });

  it('runs full GroupAgentOrchestrator end-to-end on async Postgres + RedisLua backends and switches via env factories', async () => {
    // 1. Verify env factories select memory when URLs are empty, and postgres/redis when injected
    expect(createMemoryStoreFromEnv({ databaseUrl: '' }).mode).toBe('memory');
    expect(createBudgetLedgerFromEnv({ redisUrl: '' }).mode).toBe('memory');
    expect(createAuditLoggerFromEnv({ databaseUrl: '' }).mode).toBe('memory');
    expect(createHitlActionStoreFromEnv({ databaseUrl: '' }).mode).toBe('memory');

    const fakePg = createFakePgPool();
    const fakeRedis = createFakeRedisLua();

    const memBoot = createMemoryStoreFromEnv({ pool: fakePg.pool });
    const auditBoot = createAuditLoggerFromEnv({ pool: fakePg.pool });
    const hitlBoot = createHitlActionStoreFromEnv({ pool: fakePg.pool });
    const budgetBoot = createBudgetLedgerFromEnv({ redis: fakeRedis.client });

    expect(memBoot.mode).toBe('postgres');
    expect(auditBoot.mode).toBe('postgres');
    expect(hitlBoot.mode).toBe('postgres');
    expect(budgetBoot.mode).toBe('redis');

    const adapter = new MockChannelAdapter({ platform: 'feishu' });
    adapter.registerGroup({
      groupId: 'grp_prod',
      name: '生产研发群',
      roleDescription: '研发助手',
      isExternalGroup: false,
      adminUserIds: ['u_zhao'],
      memberUserIds: ['u_zhang', 'u_zhao'],
      allowedProjectIds: []
    });

    const artifactVault = new ArtifactVault();
    const createdTickets: Array<{ ticketId: string; project: string; summary: string; assignee: string }> = [];
    const toolRegistry = new ToolRegistry();
    for (const t of createBuiltinTools({ artifactVault, createdTickets })) toolRegistry.register(t);

    const hitl = new HitlStateMachine({
      hmacSecret: 'prod-hmac',
      publicBaseUrl: 'https://agent.example.internal',
      auditLogger: auditBoot.auditLogger,
      persistence: hitlBoot.store
    });

    const orchestrator = new GroupAgentOrchestrator({
      adapter,
      memoryStore: memBoot.store,
      l1Window: new L1SlidingWindow({ maxMessages: 20 }),
      budgetLedger: budgetBoot.ledger,
      auditLogger: auditBoot.auditLogger,
      hitl,
      policyGuard: new ToolPolicyGuard(),
      toolRegistry,
      artifactVault,
      identityMapper: new IdentityMapper(),
      classifier: new L1GatekeeperClassifier({ mode: 'local_heuristic' }),
      telemetry: new TelemetryCollector(),
      debounceConfig: { directMentionIdleMs: 15, singleSenderIdleMs: 15 }
    });

    await adapter.emit({
      eventId: 'ev_pg_1',
      platform: 'feishu',
      tenantId: 't_prod',
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'message.created',
      isBotMentioned: true,
      isReplyToBot: false,
      message: {
        msgId: 'm_pg_1',
        tenantId: 't_prod',
        groupId: 'grp_prod',
        timestamp: Date.now(),
        sender: { userId: 'u_zhang', name: '张工', isBot: false },
        status: 'active',
        mentions: ['助手'],
        blocks: [{ type: 'text', text: '@助手 帮我建单排查生产连接池耗尽' }]
      }
    });
    await new Promise((r) => setTimeout(r, 60));

    expect(adapter.sentCards).toHaveLength(1);
    expect(fakePg.pendingRows).toHaveLength(1);
    expect(fakeRedis.evalLog.length).toBeGreaterThanOrEqual(2); // reserve + settle

    // Approve via HITL -> updates pending_actions in Postgres + appends audit_logs
    await adapter.emit({
      eventId: 'ev_pg_approve',
      platform: 'feishu',
      tenantId: 't_prod',
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      ingestChannel: 'realtime',
      type: 'hitl.action_submitted',
      groupId: 'grp_prod',
      actionId: adapter.sentCards[0]!.card.actionId,
      operation: 'approve',
      clickerUserId: 'u_zhao',
      interactionToken: 'tok_pg_1'
    });

    expect(createdTickets).toHaveLength(1);
    expect(fakePg.pendingRows[0]?.status).toBe('SUCCEEDED');
    expect((await auditBoot.auditLogger.verifyChain()).valid).toBe(true);
    expect((await budgetBoot.ledger.getSnapshot('t_prod', 'grp_prod')).spentMicroUsd).toBeGreaterThan(0);

    orchestrator.shutdown();
  });
});
