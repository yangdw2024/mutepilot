import crypto from 'node:crypto';
import type { HitlCardIR, HitlCardStatus } from '@group-agent/core';
import type { IAuditLogger } from './audit-logger.js';
import type { IHitlActionStore } from './pg-hitl-store.js';

export interface PendingAction {
  actionId: string;
  shortCode: string;
  idempotencyKey: string;
  traceId: string;
  tenantId: string;
  groupId: string;
  threadId?: string;
  replyToMsgId?: string;
  cardMessageId?: string;
  updatableHandle?: string;
  initiatorUserId: string;
  initiatorDisplay: string;
  riskTier: 'T2' | 'T3';
  allowedApprovers: string[];
  allowedApproverDisplays: string[];
  taintDetected: boolean;
  taintSources: string[];
  taintWarning?: string;
  title: string;
  toolName: string;
  frozenArgs: Record<string, unknown>;
  summaryFields: Array<{ label: string; value: string }>;
  resourcePrecondition?: {
    resourceId: string;
    expectedRevision: string;
  };
  status: HitlCardStatus;
  decidedBy?: string;
  decidedAt?: number;
  expiresAt: number;
  executionResultRef?: string;
  errorMessage?: string;
}

export interface CreateDraftInput {
  traceId: string;
  tenantId: string;
  groupId: string;
  threadId?: string;
  replyToMsgId?: string;
  initiatorUserId: string;
  initiatorDisplay: string;
  riskTier: 'T2' | 'T3';
  allowedApprovers: string[];
  allowedApproverDisplays: string[];
  taintDetected: boolean;
  taintSources: string[];
  taintWarning?: string;
  title: string;
  toolName: string;
  frozenArgs: Record<string, unknown>;
  summaryFields: Array<{ label: string; value: string }>;
  resourcePrecondition?: { resourceId: string; expectedRevision: string };
  ttlMs?: number;
}

export interface SubmitDecisionInput {
  actionId: string;
  clickerUserId: string;
  operation: 'approve' | 'reject' | 'edit_submit';
  editedFields?: Record<string, unknown>;
  sourceMsgIds?: string[];
  now?: number;
}

export interface SubmitDecisionResult {
  accepted: boolean;
  toastType: 'info' | 'warning' | 'error' | 'success';
  toastMessage: string;
  action?: PendingAction;
  cardIR?: HitlCardIR;
  shouldExecuteNow?: boolean;
}

export class HitlStateMachine {
  private readonly actions = new Map<string, PendingAction>();
  private readonly shortCodeToActionId = new Map<string, string>();
  private readonly hmacSecret: string;
  private readonly publicBaseUrl: string;
  private readonly auditLogger: IAuditLogger;
  private readonly persistence?: IHitlActionStore;
  private shortSeq = 10;

  constructor(opts: {
    hmacSecret: string;
    publicBaseUrl: string;
    auditLogger: IAuditLogger;
    persistence?: IHitlActionStore;
  }) {
    this.hmacSecret = opts.hmacSecret;
    this.publicBaseUrl = opts.publicBaseUrl.replace(/\/+$/, '');
    this.auditLogger = opts.auditLogger;
    this.persistence = opts.persistence;
  }

  private nextShortCode(): string {
    this.shortSeq += 1;
    return `A${this.shortSeq}`;
  }

  signActionUrl(actionId: string, shortCode: string, expiresAt: number): string {
    const sig = crypto
      .createHmac('sha256', this.hmacSecret)
      .update(`${actionId}:${shortCode}:${expiresAt}`)
      .digest('hex')
      .slice(0, 24);
    return `${this.publicBaseUrl}/hitl/${shortCode}?exp=${expiresAt}&sig=${sig}`;
  }

  verifyShortCodeSignature(shortCode: string, exp: number, sig: string, now = Date.now()): PendingAction | null {
    if (now > exp) return null;
    const actionId = this.shortCodeToActionId.get(shortCode.toUpperCase());
    if (!actionId) return null;
    const action = this.actions.get(actionId);
    if (!action || action.expiresAt !== exp) return null;

    const expected = crypto
      .createHmac('sha256', this.hmacSecret)
      .update(`${action.actionId}:${action.shortCode}:${action.expiresAt}`)
      .digest('hex')
      .slice(0, 24);

    if (sig.length !== expected.length) return null;
    const ok = crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    return ok ? action : null;
  }

  createDraft(input: CreateDraftInput, now = Date.now()): { action: PendingAction; cardIR: HitlCardIR } {
    const actionId = `act_${crypto.randomUUID().slice(0, 12)}`;
    const shortCode = this.nextShortCode();
    const expiresAt = now + (input.ttlMs ?? 15 * 60 * 1000);

    const action: PendingAction = {
      actionId,
      shortCode,
      idempotencyKey: `idem_${actionId}_v1`,
      traceId: input.traceId,
      tenantId: input.tenantId,
      groupId: input.groupId,
      threadId: input.threadId,
      replyToMsgId: input.replyToMsgId,
      initiatorUserId: input.initiatorUserId,
      initiatorDisplay: input.initiatorDisplay,
      riskTier: input.riskTier,
      allowedApprovers: [...input.allowedApprovers],
      allowedApproverDisplays: [...input.allowedApproverDisplays],
      taintDetected: input.taintDetected,
      taintSources: [...input.taintSources],
      taintWarning: input.taintWarning,
      title: input.title,
      toolName: input.toolName,
      frozenArgs: structuredClone(input.frozenArgs),
      summaryFields: [...input.summaryFields],
      resourcePrecondition: input.resourcePrecondition,
      status: 'PENDING_APPROVAL',
      expiresAt
    };

    this.actions.set(actionId, action);
    this.shortCodeToActionId.set(shortCode.toUpperCase(), actionId);
    if (this.persistence) void this.persistence.insertDraft(action);
    return { action, cardIR: this.toCardIR(action) };
  }

  attachCardReceipt(actionId: string, cardMessageId: string, updatableHandle?: string): void {
    const action = this.actions.get(actionId);
    if (!action) return;
    action.cardMessageId = cardMessageId;
    action.updatableHandle = updatableHandle;
    if (this.persistence) void this.persistence.updateCardReceipt(actionId, cardMessageId, updatableHandle);
  }

  getByActionId(actionId: string): PendingAction | undefined {
    return this.actions.get(actionId);
  }

  getByShortCode(shortCode: string): PendingAction | undefined {
    const id = this.shortCodeToActionId.get(shortCode.toUpperCase());
    return id ? this.actions.get(id) : undefined;
  }

  /**
   * Atomic transition on click / H5 submit / text command.
   * Enforces approver allowlist, expiry check, and single-execution idempotency lock.
   */
  submitDecision(input: SubmitDecisionInput): SubmitDecisionResult {
    const now = input.now ?? Date.now();
    const action = this.actions.get(input.actionId);
    if (!action) {
      return { accepted: false, toastType: 'error', toastMessage: '未找到对应的审批草案。' };
    }

    // 1. Approver authorization check (NEVER trust any group member)
    if (!action.allowedApprovers.includes(input.clickerUserId)) {
      void this.auditLogger.append({
        traceId: action.traceId,
        tenantId: action.tenantId,
        channel: {
          type: 'group',
          groupId: action.groupId,
          isExternalGroup: false,
          sourceMsgIds: input.sourceMsgIds ?? []
        },
        actors: {
          initiatorUserId: action.initiatorUserId,
          approverUserId: input.clickerUserId
        },
        tool: {
          name: action.toolName,
          riskTier: action.riskTier,
          actionId: action.actionId,
          idempotencyKey: action.idempotencyKey,
          args: action.frozenArgs
        },
        security: {
          policyDecision: 'DENY_APPROVER_UNAUTHORIZED',
          taintDetected: action.taintDetected,
          taintSources: action.taintSources,
          outputDlpTriggered: false
        },
        result: { status: 'BLOCKED', error: 'Unauthorized approver click', durationMs: 1 }
      });
      return {
        accepted: false,
        toastType: 'warning',
        toastMessage: `无权操作：仅限 ${action.allowedApproverDisplays.join(' / ')} 点击确认。`
      };
    }

    // 2. Expiry guard
    if (action.status === 'PENDING_APPROVAL' && now > action.expiresAt) {
      action.status = 'EXPIRED';
      void this.auditLogger.append({
        traceId: action.traceId,
        tenantId: action.tenantId,
        channel: { type: 'group', groupId: action.groupId, isExternalGroup: false, sourceMsgIds: [] },
        actors: { initiatorUserId: action.initiatorUserId, approverUserId: input.clickerUserId },
        tool: {
          name: action.toolName,
          riskTier: action.riskTier,
          actionId: action.actionId,
          args: action.frozenArgs
        },
        security: {
          policyDecision: 'HITL_EXPIRED',
          taintDetected: action.taintDetected,
          taintSources: action.taintSources,
          outputDlpTriggered: false
        },
        result: { status: 'EXPIRED', durationMs: 1 }
      });
      return {
        accepted: false,
        toastType: 'warning',
        toastMessage: '该审批卡片已超过 15 分钟自动失效，请重新触发。',
        action,
        cardIR: this.toCardIR(action)
      };
    }

    // 3. Atomic state lock check (prevents concurrent double-click execution)
    if (action.status !== 'PENDING_APPROVAL') {
      return {
        accepted: false,
        toastType: 'info',
        toastMessage: `该草案已处于 ${action.status} 状态，无需重复操作。`,
        action,
        cardIR: this.toCardIR(action)
      };
    }

    if (input.operation === 'reject') {
      action.status = 'REJECTED';
      action.decidedBy = input.clickerUserId;
      action.decidedAt = now;
      void this.auditLogger.append({
        traceId: action.traceId,
        tenantId: action.tenantId,
        channel: { type: 'group', groupId: action.groupId, isExternalGroup: false, sourceMsgIds: [] },
        actors: { initiatorUserId: action.initiatorUserId, approverUserId: input.clickerUserId },
        tool: {
          name: action.toolName,
          riskTier: action.riskTier,
          actionId: action.actionId,
          args: action.frozenArgs
        },
        security: {
          policyDecision: 'HITL_REJECTED',
          taintDetected: action.taintDetected,
          taintSources: action.taintSources,
          outputDlpTriggered: false
        },
        result: { status: 'REJECTED', durationMs: 1 }
      });
      return {
        accepted: true,
        toastType: 'info',
        toastMessage: '已取消该操作。',
        action,
        cardIR: this.toCardIR(action),
        shouldExecuteNow: false
      };
    }

    // Apply optional safe edited fields from Modal / H5 form before locking
    if (input.operation === 'edit_submit' && input.editedFields) {
      action.frozenArgs = { ...action.frozenArgs, ...input.editedFields };
      action.summaryFields = action.summaryFields.map((f) => {
        const nextVal = input.editedFields?.[f.label];
        return nextVal !== undefined ? { ...f, value: String(nextVal) } : f;
      });
    }

    // Acquire execution lock synchronously (guarantees exactly-once execution under concurrency)
    action.status = 'EXECUTING';
    action.decidedBy = input.clickerUserId;
    action.decidedAt = now;
    if (this.persistence) void this.persistence.tryAcquireExecutionLock(action.actionId, input.clickerUserId, input.operation === 'edit_submit' ? action.frozenArgs : undefined);
    return {
      accepted: true,
      toastType: 'info',
      toastMessage: '已确认，正在后台执行...',
      action,
      cardIR: this.toCardIR(action),
      shouldExecuteNow: true
    };
  }

  /**
   * Executes a locked action with optional resource revision drift check & immutable audit logging.
   */
  async finalizeExecution(
    actionId: string,
    executor: (action: PendingAction) => Promise<{ externalRef?: string; summary: string }>,
    checkCurrentRevision?: (resourceId: string) => Promise<string | undefined>
  ): Promise<{ ok: boolean; cardIR: HitlCardIR }> {
    const action = this.actions.get(actionId);
    if (!action) throw new Error(`Unknown actionId: ${actionId}`);
    const started = Date.now();

    try {
      // Optimistic revision drift check (e.g. doc modified while card was pending)
      if (action.resourcePrecondition && checkCurrentRevision) {
        const currentRev = await checkCurrentRevision(action.resourcePrecondition.resourceId);
        if (currentRev && currentRev !== action.resourcePrecondition.expectedRevision) {
          throw new Error(
            `资源版本漂移冲突：草案基于版本 ${action.resourcePrecondition.expectedRevision}，当前最新为 ${currentRev}，已中止写入。`
          );
        }
      }

      const res = await executor(action);
      action.status = 'SUCCEEDED';
      action.executionResultRef = res.externalRef;
      if (this.persistence) await this.persistence.updateFinalStatus(action.actionId, 'SUCCEEDED', { decidedBy: action.decidedBy, executionResultRef: res.externalRef });

      await this.auditLogger.append({
        traceId: action.traceId,
        tenantId: action.tenantId,
        channel: { type: 'group', groupId: action.groupId, isExternalGroup: false, sourceMsgIds: [] },
        actors: {
          initiatorUserId: action.initiatorUserId,
          approverUserId: action.decidedBy,
          executionOboIdentity: action.decidedBy ? `${action.decidedBy}@acme.internal` : undefined
        },
        tool: {
          name: action.toolName,
          riskTier: action.riskTier,
          actionId: action.actionId,
          idempotencyKey: action.idempotencyKey,
          args: action.frozenArgs
        },
        security: {
          policyDecision: 'ALLOW_AFTER_HITL',
          taintDetected: action.taintDetected,
          taintSources: action.taintSources,
          outputDlpTriggered: false
        },
        result: {
          status: 'SUCCEEDED',
          externalRef: res.externalRef,
          durationMs: Date.now() - started
        }
      });

      return { ok: true, cardIR: this.toCardIR(action) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      action.status = 'FAILED';
      action.errorMessage = msg;
      if (this.persistence) await this.persistence.updateFinalStatus(action.actionId, 'FAILED', { decidedBy: action.decidedBy });

      await this.auditLogger.append({
        traceId: action.traceId,
        tenantId: action.tenantId,
        channel: { type: 'group', groupId: action.groupId, isExternalGroup: false, sourceMsgIds: [] },
        actors: {
          initiatorUserId: action.initiatorUserId,
          approverUserId: action.decidedBy
        },
        tool: {
          name: action.toolName,
          riskTier: action.riskTier,
          actionId: action.actionId,
          idempotencyKey: action.idempotencyKey,
          args: action.frozenArgs
        },
        security: {
          policyDecision: 'ALLOW_AFTER_HITL',
          taintDetected: action.taintDetected,
          taintSources: action.taintSources,
          outputDlpTriggered: false
        },
        result: {
          status: 'FAILED',
          error: msg,
          durationMs: Date.now() - started
        }
      });
      return { ok: false, cardIR: this.toCardIR(action) };
    }
  }

  /**
   * Natural-language quote-reply modification: marks old draft SUPERSEDED so a new draft replaces it.
   */
  supersedeDraft(actionId: string): HitlCardIR | null {
    const action = this.actions.get(actionId);
    if (!action || action.status !== 'PENDING_APPROVAL') return null;
    action.status = 'SUPERSEDED';
    this.auditLogger.append({
      traceId: action.traceId,
      tenantId: action.tenantId,
      channel: { type: 'group', groupId: action.groupId, isExternalGroup: false, sourceMsgIds: [] },
      actors: { initiatorUserId: action.initiatorUserId },
      tool: { name: action.toolName, riskTier: action.riskTier, actionId: action.actionId, args: action.frozenArgs },
      security: {
        policyDecision: 'HITL_SUPERSEDED',
        taintDetected: action.taintDetected,
        taintSources: action.taintSources,
        outputDlpTriggered: false
      },
      result: { status: 'REJECTED', durationMs: 1 }
    });
    return this.toCardIR(action);
  }

  /**
   * Sweeper for zombie cards older than 15 minutes.
   */
  sweepExpired(now = Date.now()): Array<{ action: PendingAction; cardIR: HitlCardIR }> {
    const expired: Array<{ action: PendingAction; cardIR: HitlCardIR }> = [];
    for (const action of this.actions.values()) {
      if (action.status === 'PENDING_APPROVAL' && now > action.expiresAt) {
        action.status = 'EXPIRED';
        void this.auditLogger.append({
          traceId: action.traceId,
          tenantId: action.tenantId,
          channel: { type: 'group', groupId: action.groupId, isExternalGroup: false, sourceMsgIds: [] },
          actors: { initiatorUserId: action.initiatorUserId },
          tool: { name: action.toolName, riskTier: action.riskTier, actionId: action.actionId, args: action.frozenArgs },
          security: {
            policyDecision: 'HITL_EXPIRED',
            taintDetected: action.taintDetected,
            taintSources: action.taintSources,
            outputDlpTriggered: false
          },
          result: { status: 'EXPIRED', durationMs: 1 }
        });
        expired.push({ action, cardIR: this.toCardIR(action) });
      }
    }
    return expired;
  }

  toCardIR(action: PendingAction): HitlCardIR {
    let resultBanner: HitlCardIR['resultBanner'];
    if (action.status === 'SUCCEEDED') {
      resultBanner = {
        ok: true,
        text: `已由 ${action.decidedBy ?? '审批人'} 确认并执行成功`,
        externalUrl: action.executionResultRef
      };
    } else if (action.status === 'FAILED') {
      resultBanner = { ok: false, text: `执行失败：${action.errorMessage ?? '未知错误'}` };
    } else if (action.status === 'REJECTED') {
      resultBanner = { ok: false, text: `已由 ${action.decidedBy ?? '审批人'} 取消` };
    } else if (action.status === 'EXPIRED') {
      resultBanner = { ok: false, text: '已超时（15 分钟）自动取消' };
    } else if (action.status === 'SUPERSEDED') {
      resultBanner = { ok: false, text: '已被新修改的草案替代' };
    }

    return {
      actionId: action.actionId,
      shortCode: action.shortCode,
      groupId: action.groupId,
      threadId: action.threadId,
      replyToMsgId: action.replyToMsgId,
      riskTier: action.riskTier,
      status: action.status,
      title: action.title,
      initiatorDisplay: action.initiatorDisplay,
      allowedApproverDisplays: action.allowedApproverDisplays,
      summaryFields: action.summaryFields,
      taintWarning: action.taintWarning,
      expiresAt: action.expiresAt,
      h5ApprovalUrl: this.signActionUrl(action.actionId, action.shortCode, action.expiresAt),
      resultBanner
    };
  }
}
