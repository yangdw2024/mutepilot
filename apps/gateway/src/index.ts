import pg from 'pg';
import { serve } from '@hono/node-server';
import {
  createAuditLoggerFromEnv,
  createBudgetLedgerFromEnv,
  createHitlActionStoreFromEnv,
  HitlStateMachine,
  IdentityMapper,
  ToolPolicyGuard
} from '@group-agent/governance';
import { createMemoryStoreFromEnv, L1SlidingWindow } from '@group-agent/memory';
import { ArtifactVault, createBuiltinTools, ToolRegistry } from '@group-agent/tools';
import {
  createLlmMainAgentPlanner,
  GroupAgentOrchestrator,
  L1GatekeeperClassifier,
  TelemetryCollector
} from '@group-agent/engine';
import { FeishuAdapter } from '@group-agent/adapter-feishu';
import { WeComAdapter } from '@group-agent/adapter-wecom';
import { DingTalkAdapter } from '@group-agent/adapter-dingtalk';
import { createGatewayHttpApp } from './http/server.js';
import type { WebhookRoutesConfig } from './http/webhooks.js';
import { PlaygroundSandbox } from './playground/session.js';

const port = Number(process.env.PORT ?? 8787);
const publicBaseUrl = process.env.PUBLIC_BASE_URL ?? 'https://agent.example.internal';
const hmacSecret = process.env.HITL_HMAC_SECRET ?? 'dev-only-hitl-secret-change-in-prod';

// Share a single PostgreSQL pool across Memory, Audit, and HITL when DATABASE_URL is configured
const databaseUrl = (process.env.DATABASE_URL ?? '').trim();
const sharedPgPool = databaseUrl ? new pg.Pool({ connectionString: databaseUrl }) : undefined;

const memoryBoot = createMemoryStoreFromEnv({ pool: sharedPgPool });
const auditBoot = createAuditLoggerFromEnv({ pool: sharedPgPool });
const hitlStoreBoot = createHitlActionStoreFromEnv({ pool: sharedPgPool });
const budgetBoot = createBudgetLedgerFromEnv({ redisUrl: process.env.REDIS_URL });

const l1Window = new L1SlidingWindow({ maxMessages: 20 });
const artifactVault = new ArtifactVault();
const toolRegistry = new ToolRegistry();
for (const tool of createBuiltinTools({ artifactVault })) {
  toolRegistry.register(tool);
}

const hitl = new HitlStateMachine({
  hmacSecret,
  publicBaseUrl,
  auditLogger: auditBoot.auditLogger,
  persistence: hitlStoreBoot.store
});

const policyGuard = new ToolPolicyGuard();
const identityMapper = new IdentityMapper();
const classifier = new L1GatekeeperClassifier();
const telemetry = new TelemetryCollector();

const mainAgentPlanner = createLlmMainAgentPlanner({
  toolRegistry,
  apiKey: process.env.LLM_API_KEY,
  baseUrl: process.env.LLM_BASE_URL,
  primaryModel: process.env.MAIN_MODEL ?? 'gpt-4o',
  economyModel: process.env.L1_MODEL ?? 'gpt-4o-mini',
  fallbackWhenNoKey: true
});

const adapter = new FeishuAdapter({
  tenantId: process.env.FEISHU_TENANT_ID ?? 'tnt_default',
  appId: process.env.FEISHU_APP_ID ?? 'cli_dev',
  appSecret: process.env.FEISHU_APP_SECRET ?? '',
  botOpenId: process.env.FEISHU_BOT_OPEN_ID ?? 'ou_bot',
  verificationToken: process.env.FEISHU_VERIFICATION_TOKEN,
  encryptKey: process.env.FEISHU_ENCRYPT_KEY,
  domain: process.env.FEISHU_DOMAIN ?? 'feishu'
});

const orchestrator = new GroupAgentOrchestrator({
  adapter,
  memoryStore: memoryBoot.store,
  l1Window,
  budgetLedger: budgetBoot.ledger,
  auditLogger: auditBoot.auditLogger,
  hitl,
  policyGuard,
  toolRegistry,
  artifactVault,
  identityMapper,
  classifier,
  telemetry,
  mainAgentPlanner,
  botUserId: process.env.FEISHU_BOT_OPEN_ID ?? 'ou_bot'
});

// Mount optional multi-platform HTTP Webhooks (WeCom WXBizMsgCrypt + DingTalk HMAC-SHA256)
const extraOrchestrators: GroupAgentOrchestrator[] = [];
const webhooks: WebhookRoutesConfig = {};

const wecomToken = (process.env.WECOM_TOKEN ?? '').trim();
const wecomAesKey = (process.env.WECOM_ENCODING_AES_KEY ?? '').trim();
const wecomCorpId = (process.env.WECOM_CORP_ID ?? '').trim();
if (wecomToken && wecomAesKey.length === 43 && wecomCorpId) {
  const wecomAdapter = new WeComAdapter({
    tenantId: process.env.WECOM_TENANT_ID ?? 'tnt_default',
    hasArchiveChannel: process.env.WECOM_HAS_ARCHIVE_CHANNEL === 'true',
    crypt: { token: wecomToken, encodingAESKey: wecomAesKey, corpId: wecomCorpId }
  });
  extraOrchestrators.push(
    new GroupAgentOrchestrator({
      adapter: wecomAdapter,
      memoryStore: memoryBoot.store,
      l1Window,
      budgetLedger: budgetBoot.ledger,
      auditLogger: auditBoot.auditLogger,
      hitl,
      policyGuard,
      toolRegistry,
      artifactVault,
      identityMapper,
      classifier,
      telemetry,
      mainAgentPlanner
    })
  );
  webhooks.wecom = { adapter: wecomAdapter };
}

const dingtalkSecret = (process.env.DINGTALK_APP_SECRET ?? '').trim();
if (dingtalkSecret) {
  const dingtalkAdapter = new DingTalkAdapter({
    tenantId: process.env.DINGTALK_TENANT_ID ?? 'tnt_default',
    appSecret: dingtalkSecret,
    cardCallbackSecret: (process.env.DINGTALK_CARD_CALLBACK_SECRET ?? '').trim() || dingtalkSecret
  });
  extraOrchestrators.push(
    new GroupAgentOrchestrator({
      adapter: dingtalkAdapter,
      memoryStore: memoryBoot.store,
      l1Window,
      budgetLedger: budgetBoot.ledger,
      auditLogger: auditBoot.auditLogger,
      hitl,
      policyGuard,
      toolRegistry,
      artifactVault,
      identityMapper,
      classifier,
      telemetry,
      mainAgentPlanner
    })
  );
  webhooks.dingtalk = { adapter: dingtalkAdapter };
}

const storageModes = {
  memory: memoryBoot.mode,
  budget: budgetBoot.mode,
  audit: auditBoot.mode,
  hitl: hitlStoreBoot.mode
};

const playground = new PlaygroundSandbox({
  publicBaseUrl: `http://localhost:${port}`,
  hmacSecret
});

const app = createGatewayHttpApp({
  orchestrator,
  hitl,
  budgetLedger: budgetBoot.ledger,
  auditLogger: auditBoot.auditLogger,
  telemetry,
  platform: adapter.platform,
  storageModes,
  playground,
  webhooks
});

await adapter.start();

const sweepTimer = setInterval(() => {
  void orchestrator.sweepExpiredHitlCards();
  for (const orch of extraOrchestrators) void orch.sweepExpiredHitlCards();
  void hitlStoreBoot.store?.sweepExpiredInDb(Date.now());
  void budgetBoot.ledger.sweepExpiredReservations();
}, 60_000);

const server = serve({ fetch: app.fetch, port }, (info) => {
  const llmMode = process.env.LLM_API_KEY ? `live(${process.env.MAIN_MODEL ?? 'gpt-4o'})` : 'local-fallback';
  const feishuMode = process.env.FEISHU_APP_SECRET ? 'live-ws' : 'dry-run';
  console.log(
    `[group-agent-gateway] port=${info.port} feishu=${feishuMode} wecom=${Boolean(webhooks.wecom)} dingtalk=${Boolean(webhooks.dingtalk)} llm=${llmMode} memory=${storageModes.memory} budget=${storageModes.budget} audit=${storageModes.audit} hitl=${storageModes.hitl} playground=http://localhost:${info.port}/playground`
  );
});

async function gracefulShutdown() {
  clearInterval(sweepTimer);
  orchestrator.shutdown();
  for (const orch of extraOrchestrators) orch.shutdown();
  await adapter.stop();
  await budgetBoot.ledger.close?.();
  if (sharedPgPool) await sharedPgPool.end();
  server.close();
}

process.once('SIGINT', () => void gracefulShutdown());
process.once('SIGTERM', () => void gracefulShutdown());
