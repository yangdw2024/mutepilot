import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { PlaygroundSandbox } from './session.js';
import { mountPlaygroundRoutes } from './routes.js';

const port = Number(process.env.PLAYGROUND_PORT ?? process.env.PORT ?? 8787);
const publicBaseUrl = `http://localhost:${port}`;
const sandbox = new PlaygroundSandbox({ publicBaseUrl });

const app = new Hono();
app.get('/', (c) => c.redirect('/playground'));
app.get('/healthz', (c) => c.json({ ok: true, mode: 'playground' }));

// Also mount the H5 signed HITL page directly against the playground sandbox HITL state machine
app.get('/hitl/:shortCode', (c) => {
  const shortCode = c.req.param('shortCode');
  const exp = Number(c.req.query('exp') ?? '0');
  const sig = c.req.query('sig') ?? '';
  const action = sandbox.getHitl().verifyShortCodeSignature(shortCode, exp, sig);
  if (!action) {
    return c.html('<h1>链接无效或已超时失效</h1>', 403);
  }
  const fields = action.summaryFields.map((f) => `<li><strong>${f.label}：</strong>${f.value}</li>`).join('');
  return c.html(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>H5 审批 #${action.shortCode}</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:32px auto;padding:0 16px;"><h2>[${action.riskTier}] ${action.title}</h2><p>状态：<strong>${action.status}</strong>｜可审批人：${action.allowedApproverDisplays.join(' / ')}</p><ul>${fields}</ul><p><a href="/playground">← 返回 Playground 联调台</a></p></body></html>`);
});

mountPlaygroundRoutes(app, sandbox);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[group-agent-playground] Web 群聊模拟器已启动: http://localhost:${info.port}/playground`);
});
