import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { PlaygroundSandbox } from '../apps/gateway/src/playground/session.js';
import { mountPlaygroundRoutes } from '../apps/gateway/src/playground/routes.js';

function createTestPlaygroundApp() {
  const sandbox = new PlaygroundSandbox({ publicBaseUrl: 'http://localhost:8787' });
  const app = new Hono();
  mountPlaygroundRoutes(app, sandbox);
  return { app, sandbox };
}

describe('Web Playground Simulator HTTP API & Full Interactive Workflows', () => {
  it('serves the interactive HTML console at GET /playground and initial state with cross-group isolation', async () => {
    const { app } = createTestPlaygroundApp();

    const htmlRes = await app.request('/playground');
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('Group Agent Hub');
    expect(html).toContain('一键演练场景');

    const stateRes = await app.request('/api/playground/state?groupId=grp_dev');
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      activeGroupId: string;
      hiddenExecMemoryCount: number;
      l3Memories: Array<{ scopeId: string }>;
      audit: { chain: { valid: boolean } };
    };
    expect(state.activeGroupId).toBe('grp_dev');
    // Exec group secret memory is strictly hidden from grp_dev
    expect(state.hiddenExecMemoryCount).toBe(1);
    expect(state.l3Memories.some((m) => m.scopeId === 'grp_exec')).toBe(false);
    expect(state.audit.chain.valid).toBe(true);
  });

  it('handles multi-role messaging, recall cascading revocation, OCR injection block & budget simulation', async () => {
    const { app } = createTestPlaygroundApp();

    // 1. Send schedule decision -> recorded silently in L3
    const send1 = await app.request('/api/playground/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        groupId: 'grp_dev',
        senderUserId: 'u_wang',
        text: '同步下，V2.3 灰度定在本周三晚上 8 点，由老王负责盯盘。',
        flushNow: true
      })
    });
    const send1Json = (await send1.json()) as { ok: boolean; msgId: string };
    expect(send1Json.ok).toBe(true);

    // 2. Recall that message -> tombstones L1 & revokes L3 item
    await app.request('/api/playground/recall', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupId: 'grp_dev', msgId: send1Json.msgId, operatorUserId: 'u_wang' })
    });

    // 3. Run OCR indirect injection preset -> flagged INDIRECT_INJECTION, 0 bot replies
    await app.request('/api/playground/preset/ocr_injection', { method: 'POST' });

    // 4. Inject budget spend -> pushes circuit level from GREEN to YELLOW/ORANGE
    await app.request('/api/playground/budget-policy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupId: 'grp_dev', injectSpendMicroUsd: 38000 })
    });

    const stateRes = await app.request('/api/playground/state?groupId=grp_dev');
    const state = (await stateRes.json()) as {
      timeline: Array<{ kind: string; msgId?: string; status?: string }>;
      l1Decisions: Array<{ attributes: Record<string, unknown> }>;
      l3Memories: Array<{ status: string; sourceMsgIds: string[] }>;
      budget: { circuitLevel: string };
    };

    const recalledMsg = state.timeline.find((t) => t.msgId === send1Json.msgId);
    expect(recalledMsg?.status).toBe('recalled');
    expect(state.l3Memories.some((m) => m.status === 'revoked')).toBe(true);
    expect(state.timeline.filter((t) => t.kind === 'bot_reply')).toHaveLength(0);
    expect(state.l1Decisions.some((d) => d.attributes.securityFlag === 'INDIRECT_INJECTION')).toBe(true);
    expect(['YELLOW', 'ORANGE', 'RED']).toContain(state.budget.circuitLevel);
  });

  it('executes HITL Jira approval preset (rejects unauthorized persona, accepts admin) and T3 taint escalation preset', async () => {
    const { app } = createTestPlaygroundApp();

    // 1. Trigger HITL Jira Ticket preset
    await app.request('/api/playground/preset/hitl_jira_ticket', { method: 'POST' });
    let state = (await (await app.request('/api/playground/state?groupId=grp_dev')).json()) as {
      timeline: Array<{ kind: string; card?: { actionId: string; status: string; riskTier: string; taintWarning?: string } }>;
      sideEffects: { tickets: Array<{ ticketId: string }> };
      audit: { chain: { valid: boolean } };
    };
    const jiraCard = state.timeline.find((t) => t.kind === 'hitl_card')?.card;
    expect(jiraCard?.status).toBe('PENDING_APPROVAL');

    // 2. Unauthorized persona (u_wang) clicks approve -> rejected with toast
    const unauthRes = (await (
      await app.request('/api/playground/hitl/' + jiraCard!.actionId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clickerUserId: 'u_wang', operation: 'approve' })
      })
    ).json()) as { status: string; toast: string };
    expect(unauthRes.status).toBe('PENDING_APPROVAL');
    expect(unauthRes.toast).toContain('无权操作');

    // 3. Authorized admin (u_zhao) approves -> Jira ticket created
    const authRes = (await (
      await app.request('/api/playground/hitl/' + jiraCard!.actionId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clickerUserId: 'u_zhao', operation: 'approve' })
      })
    ).json()) as { status: string };
    expect(authRes.status).toBe('SUCCEEDED');

    // 4. Trigger T3 Taint Escalation preset -> red T3 card with taintWarning
    await app.request('/api/playground/preset/taint_t3_escalation', { method: 'POST' });
    state = (await (await app.request('/api/playground/state?groupId=grp_dev')).json()) as typeof state;
    const t3Card = state.timeline.filter((t) => t.kind === 'hitl_card').pop()?.card;
    expect(t3Card?.riskTier).toBe('T3');
    expect(t3Card?.taintWarning).toContain('attacker@evil.com');
    expect(state.sideEffects.tickets).toHaveLength(1);
    expect(state.audit.chain.valid).toBe(true);

    // 5. Reset clears timeline cleanly
    await app.request('/api/playground/reset', { method: 'POST' });
    const resetState = (await (await app.request('/api/playground/state?groupId=grp_dev')).json()) as {
      timeline: unknown[];
    };
    expect(resetState.timeline).toHaveLength(0);
  });
});
