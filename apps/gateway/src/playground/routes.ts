import { Hono } from 'hono';
import type { PlaygroundSandbox, SendMessagePayload } from './session.js';
import { renderPlaygroundHtml } from './ui.js';

export function mountPlaygroundRoutes(app: Hono, sandbox: PlaygroundSandbox): void {
  app.get('/playground', (c) => c.html(renderPlaygroundHtml()));

  app.get('/api/playground/state', (c) => {
    const groupId = c.req.query('groupId') ?? 'grp_dev';
    return c.json(sandbox.getState(groupId));
  });

  app.post('/api/playground/messages', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<SendMessagePayload>;
    if (!body.groupId || !body.senderUserId) {
      return c.json({ ok: false, error: 'MISSING_GROUP_OR_SENDER' }, 400);
    }
    const res = await sandbox.sendMessage({
      groupId: body.groupId,
      senderUserId: body.senderUserId,
      text: String(body.text ?? ''),
      mentionBot: Boolean(body.mentionBot),
      replyToMsgId: body.replyToMsgId,
      replyToCardActionId: body.replyToCardActionId,
      imageOcr: body.imageOcr,
      forwardBundle: body.forwardBundle,
      flushNow: body.flushNow
    });
    return c.json({ ok: true, ...res });
  });

  app.post('/api/playground/recall', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      groupId?: string;
      msgId?: string;
      operatorUserId?: string;
    };
    if (!body.groupId || !body.msgId) {
      return c.json({ ok: false, error: 'MISSING_GROUP_OR_MSG' }, 400);
    }
    await sandbox.recallMessage(body.groupId, body.msgId, body.operatorUserId);
    return c.json({ ok: true });
  });

  app.post('/api/playground/hitl/:actionId', async (c) => {
    const actionId = c.req.param('actionId');
    const body = (await c.req.json().catch(() => ({}))) as {
      clickerUserId?: string;
      operation?: 'approve' | 'reject';
    };
    if (!body.clickerUserId || !body.operation) {
      return c.json({ ok: false, error: 'MISSING_CLICKER_OR_OP' }, 400);
    }
    const res = await sandbox.submitHitlAction({
      actionId,
      clickerUserId: body.clickerUserId,
      operation: body.operation
    });
    return c.json({ ok: true, ...res });
  });

  app.post('/api/playground/shadow-mode', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { groupId?: string; enabled?: boolean };
    const groupId = body.groupId ?? 'grp_dev';
    const shadowMode = sandbox.setShadowMode(groupId, Boolean(body.enabled));
    return c.json({ ok: true, groupId, shadowMode });
  });

  app.post('/api/playground/budget-policy', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      groupId?: string;
      dailyLimitMicroUsd?: number;
      injectSpendMicroUsd?: number;
    };
    sandbox.adjustBudget({
      groupId: body.groupId ?? 'grp_dev',
      dailyLimitMicroUsd: body.dailyLimitMicroUsd,
      injectSpendMicroUsd: body.injectSpendMicroUsd
    });
    return c.json({ ok: true });
  });

  app.post('/api/playground/preset/:presetId', async (c) => {
    const presetId = c.req.param('presetId');
    const res = await sandbox.runPreset(presetId);
    return c.json({ ok: true, ...res });
  });

  app.post('/api/playground/reset', (c) => {
    sandbox.reset();
    return c.json({ ok: true });
  });
}
