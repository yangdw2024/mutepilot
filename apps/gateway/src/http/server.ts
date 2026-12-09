import { Hono } from 'hono';
import type { PlatformId } from '@group-agent/core';
import type {
  HitlStateMachine,
  IAuditLogger,
  IBudgetLedger
} from '@group-agent/governance';
import type { GroupAgentOrchestrator, TelemetryCollector } from '@group-agent/engine';
import type { PlaygroundSandbox } from '../playground/session.js';
import { mountPlaygroundRoutes } from '../playground/routes.js';
import { mountWebhookRoutes, type WebhookRoutesConfig } from './webhooks.js';

export interface GatewayHttpDeps {
  orchestrator: GroupAgentOrchestrator;
  hitl: HitlStateMachine;
  budgetLedger: IBudgetLedger;
  auditLogger: IAuditLogger;
  storageModes?: { memory: string; budget: string; audit: string; hitl: string };
  telemetry: TelemetryCollector;
  platform: PlatformId;
  playground?: PlaygroundSandbox;
  webhooks?: WebhookRoutesConfig;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createGatewayHttpApp(deps: GatewayHttpDeps): Hono {
  const app = new Hono();

  app.get('/healthz', (c) => {
    return c.json({
      ok: true,
      service: 'group-agent-gateway',
      platform: deps.platform,
      storage: deps.storageModes ?? { memory: 'memory', budget: 'memory', audit: 'memory', hitl: 'memory' },
      webhooks: {
        wecom: Boolean(deps.webhooks?.wecom),
        dingtalk: Boolean(deps.webhooks?.dingtalk)
      }
    });
  });

  app.get('/hitl/:shortCode', (c) => {
    const shortCode = c.req.param('shortCode');
    const exp = Number(c.req.query('exp') ?? '0');
    const sig = c.req.query('sig') ?? '';
    const action = deps.hitl.verifyShortCodeSignature(shortCode, exp, sig);

    if (!action) {
      return c.html(
        '<h1>链接无效或已超时失效</h1><p>该审批短链已过期或签名校验失败，请返回群聊重新触发。</p>',
        403
      );
    }

    const fieldsHtml = action.summaryFields
      .map((f) => `<li><strong>${escapeHtml(f.label)}：</strong>${escapeHtml(f.value)}</li>`)
      .join('');
    const taintHtml = action.taintWarning
      ? `<div style="background:#fee2e2;color:#991b1b;padding:12px;border-radius:8px;margin:12px 0;">⚠️ ${escapeHtml(action.taintWarning)}</div>`
      : '';

    return c.html(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HITL 审批确认 #${escapeHtml(action.shortCode)}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;color:#111;">
  <h2>[${escapeHtml(action.riskTier)}] ${escapeHtml(action.title)}</h2>
  <p>状态：<strong>${escapeHtml(action.status)}</strong>｜发起人：${escapeHtml(action.initiatorDisplay)}</p>
  <p>可审批人：${escapeHtml(action.allowedApproverDisplays.join(' / '))}</p>
  ${taintHtml}
  <ul>${fieldsHtml}</ul>
  <p style="font-size:12px;color:#666;">操作提交接口：POST /hitl/${escapeHtml(action.shortCode)}/decision?exp=${exp}&sig=${escapeHtml(sig)}</p>
</body>
</html>`);
  });

  app.post('/hitl/:shortCode/decision', async (c) => {
    const shortCode = c.req.param('shortCode');
    const exp = Number(c.req.query('exp') ?? '0');
    const sig = c.req.query('sig') ?? '';
    const action = deps.hitl.verifyShortCodeSignature(shortCode, exp, sig);

    if (!action) {
      return c.json({ ok: false, error: 'INVALID_OR_EXPIRED_SIGNATURE' }, 403);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      userId?: string;
      operation?: 'approve' | 'reject' | 'edit_submit';
      editedFields?: Record<string, unknown>;
    };
    if (!body.userId || !body.operation) {
      return c.json({ ok: false, error: 'MISSING_USER_OR_OPERATION' }, 400);
    }

    await deps.orchestrator.handleEvent({
      eventId: `h5_${action.actionId}_${Date.now()}`,
      platform: deps.platform,
      tenantId: action.tenantId,
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      ingestChannel: 'h5_bridge',
      type: 'hitl.action_submitted',
      groupId: action.groupId,
      threadId: action.threadId,
      actionId: action.actionId,
      shortCode: action.shortCode,
      operation: body.operation,
      clickerUserId: body.userId,
      editedFields: body.editedFields
    });

    const latest = deps.hitl.getByActionId(action.actionId);
    return c.json({
      ok: latest?.status === 'SUCCEEDED' || latest?.status === 'REJECTED',
      status: latest?.status,
      externalRef: latest?.executionResultRef,
      error: latest?.errorMessage
    });
  });

  app.get('/admin/groups/:tenantId/:groupId/budget', async (c) => {
    const { tenantId, groupId } = c.req.param();
    return c.json(await deps.budgetLedger.getSnapshot(tenantId, groupId));
  });

  app.post('/admin/groups/:groupId/shadow-mode', async (c) => {
    const { groupId } = c.req.param();
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
    deps.orchestrator.setShadowMode(groupId, Boolean(body.enabled));
    return c.json({ groupId, shadowMode: deps.orchestrator.isShadowMode(groupId) });
  });

  app.get('/admin/telemetry/metrics', (c) => {
    return c.json({
      implicitMetrics: deps.telemetry.getImplicitMetrics(),
      recentSpansCount: deps.telemetry.getSpans().length
    });
  });

  app.get('/admin/audit/verify', async (c) => {
    const [chain, entries] = await Promise.all([
      deps.auditLogger.verifyChain(),
      deps.auditLogger.getAll()
    ]);
    return c.json({
      chain,
      totalEntries: entries.length,
      alerts: deps.auditLogger.getAlerts()
    });
  });

  if (deps.webhooks) {
    mountWebhookRoutes(app, deps.webhooks);
  }

  if (deps.playground) {
    app.get('/', (c) => c.redirect('/playground'));
    mountPlaygroundRoutes(app, deps.playground);
  }

  return app;
}
