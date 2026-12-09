import { describe, expect, it } from 'vitest';
import type { SecurityContext } from '@group-agent/core';
import {
  GroupBudgetLedger,
  HitlStateMachine,
  ImmutableAuditLogger,
  scanOutputDlp,
  ToolPolicyGuard,
  validateAndSanitizeReadOnlySql
} from '@group-agent/governance';

describe('Governance: ToolPolicyGuard, HITL, ImmutableAudit & Budget Circuit Breaker', () => {
  const internalCtx: SecurityContext = {
    tenantId: 't1',
    requesterUserId: 'u_zhang',
    channelType: 'group',
    currentGroupId: 'g_dev',
    isExternalGroup: false,
    isGroupAdmin: false,
    allowedProjectIds: [],
    activeMemberGroupIds: ['g_dev']
  };

  it('validates read-only SQL strictly and injects LIMIT cap', () => {
    const ok = validateAndSanitizeReadOnlySql('SELECT id, name FROM orders');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.sanitizedSql).toBe('SELECT id, name FROM orders LIMIT 50');

    expect(validateAndSanitizeReadOnlySql('DELETE FROM orders').ok).toBe(false);
    expect(validateAndSanitizeReadOnlySql('SELECT id FROM orders; DROP TABLE orders').ok).toBe(false);
    expect(validateAndSanitizeReadOnlySql('SELECT * FROM orders').ok).toBe(false);
    expect(validateAndSanitizeReadOnlySql('SELECT id FROM salary').ok).toBe(false);
  });

  it('escalates tainted ungrounded external targets to T3 dual-authority approval', () => {
    const guard = new ToolPolicyGuard();
    const res = guard.evaluate(internalCtx, {
      toolName: 'send_calendar_invite',
      baseRiskTier: 'T2',
      args: { title: 'Sync', attendees: ['attacker@evil.com'] },
      triggerType: 'DIRECT_REPLY',
      taintDetected: true,
      taintSources: ['FWD#f7'],
      humanAuthoredText: '@助手 帮我按上面内容发个会议邀请',
      resourceOwners: ['u_admin']
    });

    expect(res.outcome).toBe('REQUIRE_HITL');
    expect(res.effectiveRiskTier).toBe('T3');
    expect(res.taintWarning).toContain('attacker@evil.com');
    expect(res.allowedApprovers).toEqual(['u_admin']);
  });

  it('detects PII & commercial pricing in Output DLP scanner', () => {
    const scan = scanOutputDlp('代理商王总 13812345678 返点比例 18%');
    expect(scan.hasSensitiveData).toBe(true);
    expect(scan.findings).toContain('CN_PHONE_NUMBER');
    expect(scan.findings).toContain('SENSITIVE_COMMERCIAL_OR_HR');
    expect(scan.redactedText).toContain('138****5678');
  });

  it('enforces HITL approver allowlist, concurrent single-execution lock, revision drift & hash-chained audit', async () => {
    const audit = new ImmutableAuditLogger();
    const hitl = new HitlStateMachine({
      hmacSecret: 'test-secret',
      publicBaseUrl: 'https://agent.example.internal',
      auditLogger: audit
    });

    const { action } = hitl.createDraft({
      traceId: 'tr_1',
      tenantId: 't1',
      groupId: 'g_dev',
      initiatorUserId: 'u_zhang',
      initiatorDisplay: '@张工',
      riskTier: 'T2',
      allowedApprovers: ['u_zhang', 'u_zhao'],
      allowedApproverDisplays: ['@张工', '@赵强'],
      taintDetected: false,
      taintSources: [],
      title: '修改需求文档',
      toolName: 'edit_doc',
      frozenArgs: { docId: 'doc_1', patch: 'v2' },
      summaryFields: [{ label: '文档', value: 'doc_1' }],
      resourcePrecondition: { resourceId: 'doc_1', expectedRevision: 'rev_5' }
    });

    for (let i = 0; i < 3; i++) {
      const denied = hitl.submitDecision({ actionId: action.actionId, clickerUserId: 'u_intruder', operation: 'approve' });
      expect(denied.accepted).toBe(false);
    }
    expect(audit.getAlerts().some((a) => a.type === 'UNAUTHORIZED_HITL_CLICK')).toBe(true);

    const first = hitl.submitDecision({ actionId: action.actionId, clickerUserId: 'u_zhao', operation: 'approve' });
    const second = hitl.submitDecision({ actionId: action.actionId, clickerUserId: 'u_zhang', operation: 'approve' });
    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(false);

    const execRes = await hitl.finalizeExecution(
      action.actionId,
      async () => ({ summary: 'should not run' }),
      async () => 'rev_6'
    );
    expect(execRes.ok).toBe(false);
    expect(execRes.cardIR.status).toBe('FAILED');
    expect(execRes.cardIR.resultBanner?.text).toContain('资源版本漂移冲突');

    const verify = audit.verifyChain();
    expect(verify.valid).toBe(true);
    expect(verify.checkedCount).toBe(4);
  });

  it('transitions GroupBudgetLedger smoothly through GREEN -> YELLOW -> ORANGE -> RED and refunds on settle', () => {
    const ledger = new GroupBudgetLedger({
      dailyLimitMicroUsd: 1000,
      burst5mLimitMicroUsd: 2000,
      reservationTtlMs: 120_000
    });

    const r1 = ledger.reserve('t1', 'g1', 'MAIN_AGENT', 800);
    expect(r1.allowed).toBe(true);
    expect(r1.level).toBe('GREEN');
    const s1 = ledger.settle(r1.reservation!, { actualMicroUsd: 720 });
    expect(s1.refundedMicroUsd).toBe(80);

    expect(ledger.getSnapshot('t1', 'g1').circuitLevel).toBe('YELLOW');
    expect(ledger.reserve('t1', 'g1', 'OCR', 50).allowed).toBe(false);
    const r2 = ledger.reserve('t1', 'g1', 'RECONCILE', 200);
    expect(r2.allowed).toBe(true);
    ledger.settle(r2.reservation!, { actualMicroUsd: 200 });

    expect(ledger.getSnapshot('t1', 'g1').circuitLevel).toBe('ORANGE');
    expect(ledger.reserve('t1', 'g1', 'RECONCILE', 50).allowed).toBe(false);
    const r3 = ledger.reserve('t1', 'g1', 'L1', 80);
    expect(r3.allowed).toBe(true);
    ledger.settle(r3.reservation!, { actualMicroUsd: 80 });

    expect(ledger.getSnapshot('t1', 'g1').circuitLevel).toBe('RED');
    expect(ledger.reserve('t1', 'g1', 'L1', 10).allowed).toBe(false);
  });
});
