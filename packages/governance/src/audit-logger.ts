import crypto from 'node:crypto';

export type PolicyDecision =
  | 'ALLOW_AUTO'
  | 'ALLOW_AUTO_DLP_DOWNGRADED'
  | 'ALLOW_AFTER_HITL'
  | 'DENY_EXTERNAL_SANDBOX'
  | 'DENY_SCOPE_VIOLATION'
  | 'DENY_SQL_GUARD'
  | 'DENY_TAINT_BLOCK'
  | 'DENY_APPROVER_UNAUTHORIZED'
  | 'HITL_REJECTED'
  | 'HITL_EXPIRED'
  | 'HITL_SUPERSEDED'
  | 'ABORTED_IN_FLIGHT_RECALL';

export interface AuditEntryInput {
  traceId: string;
  tenantId: string;
  channel: {
    type: 'group' | 'dm';
    groupId?: string;
    isExternalGroup: boolean;
    sourceMsgIds: string[];
  };
  actors: {
    initiatorUserId: string;
    approverUserId?: string;
    executionOboIdentity?: string;
  };
  tool: {
    name: string;
    riskTier: 'T0' | 'T1' | 'T2' | 'T3';
    actionId?: string;
    idempotencyKey?: string;
    args: Record<string, unknown>;
  };
  security: {
    policyDecision: PolicyDecision;
    taintDetected: boolean;
    taintSources: string[];
    outputDlpTriggered: boolean;
  };
  result: {
    status: 'SUCCEEDED' | 'FAILED' | 'BLOCKED' | 'PENDING' | 'REJECTED' | 'EXPIRED';
    externalRef?: string;
    error?: string;
    durationMs: number;
  };
}

export interface ImmutableAuditEntry extends AuditEntryInput {
  auditId: string;
  timestamp: string;
  frozenArgsSha256: string;
  prevLogHash: string;
  entryHash: string;
}

export interface SecurityAlert {
  type: 'INJECTION_BURST' | 'CROSS_GROUP_PROBE' | 'UNAUTHORIZED_HITL_CLICK' | 'DLP_EXFILTRATION_SPIKE';
  tenantId: string;
  groupId?: string;
  actorUserId?: string;
  detail: string;
  timestamp: number;
}

export const GENESIS_HASH = '0'.repeat(64);

export function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

export function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const entries = Object.entries(val as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/**
 * Append-Only SHA-256 Hash-Chained Immutable Audit Logger with Real-Time Security Alerting.
 */
export type AuditMaybePromise<T> = T | Promise<T>;

export interface IAuditLogger {
  onAlert(listener: (alert: SecurityAlert) => void): void;
  append(input: AuditEntryInput): AuditMaybePromise<ImmutableAuditEntry>;
  getAll(): AuditMaybePromise<ImmutableAuditEntry[]>;
  getAlerts(): SecurityAlert[];
  verifyChain(): AuditMaybePromise<{ valid: boolean; brokenAtIndex?: number; checkedCount: number }>;
  close?(): Promise<void>;
}

export class ImmutableAuditLogger implements IAuditLogger {
  private readonly entries: ImmutableAuditEntry[] = [];
  private readonly alerts: SecurityAlert[] = [];
  private readonly alertListeners: Array<(alert: SecurityAlert) => void> = [];
  private readonly unauthorizedClickCounters = new Map<string, number>();

  onAlert(listener: (alert: SecurityAlert) => void): void {
    this.alertListeners.push(listener);
  }

  private emitAlert(alert: SecurityAlert): void {
    this.alerts.push(alert);
    for (const fn of this.alertListeners) fn(alert);
  }

  append(input: AuditEntryInput): ImmutableAuditEntry {
    const prevLogHash = this.entries.length > 0
      ? this.entries[this.entries.length - 1]!.entryHash
      : GENESIS_HASH;

    const auditId = `aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const timestamp = new Date().toISOString();
    const frozenArgsSha256 = sha256Hex(stableStringify(input.tool.args));

    const bodyForHash = stableStringify({
      auditId,
      timestamp,
      traceId: input.traceId,
      tenantId: input.tenantId,
      channel: input.channel,
      actors: input.actors,
      tool: {
        name: input.tool.name,
        riskTier: input.tool.riskTier,
        actionId: input.tool.actionId,
        frozenArgsSha256
      },
      security: input.security,
      result: input.result,
      prevLogHash
    });

    const entryHash = sha256Hex(bodyForHash);
    const entry: ImmutableAuditEntry = {
      ...input,
      auditId,
      timestamp,
      frozenArgsSha256,
      prevLogHash,
      entryHash
    };
    this.entries.push(entry);

    // Real-time security alert rules
    if (input.security.policyDecision === 'DENY_EXTERNAL_SANDBOX') {
      this.emitAlert({
        type: 'CROSS_GROUP_PROBE',
        tenantId: input.tenantId,
        groupId: input.channel.groupId,
        actorUserId: input.actors.initiatorUserId,
        detail: `External group attempted to invoke internal tool ${input.tool.name}`,
        timestamp: Date.now()
      });
    }

    if (input.security.policyDecision === 'DENY_APPROVER_UNAUTHORIZED' && input.tool.actionId) {
      const count = (this.unauthorizedClickCounters.get(input.tool.actionId) ?? 0) + 1;
      this.unauthorizedClickCounters.set(input.tool.actionId, count);
      if (count >= 3) {
        this.emitAlert({
          type: 'UNAUTHORIZED_HITL_CLICK',
          tenantId: input.tenantId,
          groupId: input.channel.groupId,
          actorUserId: input.actors.approverUserId,
          detail: `Action ${input.tool.actionId} received ${count} unauthorized approval attempts`,
          timestamp: Date.now()
        });
      }
    }

    return entry;
  }

  getAll(): ImmutableAuditEntry[] {
    return [...this.entries];
  }

  getAlerts(): SecurityAlert[] {
    return [...this.alerts];
  }

  /**
   * Cryptographically verifies the entire append-only audit chain for tampering.
   */
  verifyChain(): { valid: boolean; brokenAtIndex?: number; checkedCount: number } {
    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.prevLogHash !== expectedPrev) {
        return { valid: false, brokenAtIndex: i, checkedCount: i + 1 };
      }
      const recomputed = sha256Hex(
        stableStringify({
          auditId: e.auditId,
          timestamp: e.timestamp,
          traceId: e.traceId,
          tenantId: e.tenantId,
          channel: e.channel,
          actors: e.actors,
          tool: {
            name: e.tool.name,
            riskTier: e.tool.riskTier,
            actionId: e.tool.actionId,
            frozenArgsSha256: e.frozenArgsSha256
          },
          security: e.security,
          result: e.result,
          prevLogHash: e.prevLogHash
        })
      );
      if (recomputed !== e.entryHash) {
        return { valid: false, brokenAtIndex: i, checkedCount: i + 1 };
      }
      expectedPrev = e.entryHash;
    }
    return { valid: true, checkedCount: this.entries.length };
  }
}
