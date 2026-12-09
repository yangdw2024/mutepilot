import pg from 'pg';
import type { HitlCardStatus } from '@group-agent/core';
import type { PendingAction } from './hitl-state-machine.js';

export interface HitlPgPoolLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount?: number | null }>;
  end?(): Promise<void>;
}

export interface IHitlActionStore {
  insertDraft(action: PendingAction): Promise<void>;
  updateCardReceipt(actionId: string, cardMessageId: string, updatableHandle?: string): Promise<void>;
  tryAcquireExecutionLock(
    actionId: string,
    decidedBy: string,
    editedArgs?: Record<string, unknown>
  ): Promise<boolean>;
  updateFinalStatus(
    actionId: string,
    status: HitlCardStatus,
    opts?: { decidedBy?: string; executionResultRef?: string }
  ): Promise<void>;
  sweepExpiredInDb(nowMs: number): Promise<string[]>;
  close?(): Promise<void>;
}

/**
 * PostgreSQL persistence backing pending_actions table for HitlStateMachine.
 * Enforces cross-instance atomic single-execution lock via conditional UPDATE ... WHERE status='PENDING_APPROVAL'.
 */
export class PostgresHitlActionStore implements IHitlActionStore {
  private readonly pool: HitlPgPoolLike;
  private readonly ownsPool: boolean;

  constructor(opts: { pool: HitlPgPoolLike; ownsPool?: boolean }) {
    this.pool = opts.pool;
    this.ownsPool = opts.ownsPool ?? false;
  }

  async insertDraft(action: PendingAction): Promise<void> {
    await this.pool.query(
      `INSERT INTO pending_actions
        (action_id, short_code, idempotency_key, tenant_id, group_id, thread_id,
         initiator_user_id, risk_tier, allowed_approvers, taint_warning, tool_name,
         frozen_args, resource_precondition, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, $12::jsonb, $13::jsonb, $14, $15)`,
      [
        action.actionId,
        action.shortCode,
        action.idempotencyKey,
        action.tenantId,
        action.groupId,
        action.threadId ?? null,
        action.initiatorUserId,
        action.riskTier,
        action.allowedApprovers,
        action.taintWarning ?? null,
        action.toolName,
        JSON.stringify(action.frozenArgs),
        action.resourcePrecondition ? JSON.stringify(action.resourcePrecondition) : null,
        action.status,
        new Date(action.expiresAt)
      ]
    );
  }

  async updateCardReceipt(actionId: string, cardMessageId: string, updatableHandle?: string): Promise<void> {
    await this.pool.query(
      `UPDATE pending_actions SET card_message_id = $2, updatable_handle = $3 WHERE action_id = $1`,
      [actionId, cardMessageId, updatableHandle ?? null]
    );
  }

  async tryAcquireExecutionLock(
    actionId: string,
    decidedBy: string,
    editedArgs?: Record<string, unknown>
  ): Promise<boolean> {
    const res = await this.pool.query<{ action_id: string }>(
      `UPDATE pending_actions
       SET status = 'EXECUTING',
           decided_by = $2,
           decided_at = now(),
           frozen_args = COALESCE($3::jsonb, frozen_args)
       WHERE action_id = $1
         AND status = 'PENDING_APPROVAL'
         AND expires_at > now()
       RETURNING action_id`,
      [actionId, decidedBy, editedArgs ? JSON.stringify(editedArgs) : null]
    );
    return res.rows.length > 0;
  }

  async updateFinalStatus(
    actionId: string,
    status: HitlCardStatus,
    opts?: { decidedBy?: string; executionResultRef?: string }
  ): Promise<void> {
    await this.pool.query(
      `UPDATE pending_actions
       SET status = $2,
           decided_by = COALESCE($3, decided_by),
           decided_at = COALESCE(decided_at, now()),
           execution_result_ref = COALESCE($4, execution_result_ref)
       WHERE action_id = $1`,
      [actionId, status, opts?.decidedBy ?? null, opts?.executionResultRef ?? null]
    );
  }

  async sweepExpiredInDb(nowMs: number): Promise<string[]> {
    const res = await this.pool.query<{ action_id: string }>(
      `UPDATE pending_actions
       SET status = 'EXPIRED'
       WHERE status = 'PENDING_APPROVAL' AND expires_at <= $1
       RETURNING action_id`,
      [new Date(nowMs)]
    );
    return res.rows.map((r) => r.action_id);
  }

  async close(): Promise<void> {
    if (this.ownsPool && this.pool.end) {
      await this.pool.end();
    }
  }
}

export function createHitlActionStoreFromEnv(opts?: {
  databaseUrl?: string;
  pool?: HitlPgPoolLike;
}): { mode: 'postgres' | 'memory'; store?: IHitlActionStore } {
  const url = (opts?.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (opts?.pool) {
    return { mode: 'postgres', store: new PostgresHitlActionStore({ pool: opts.pool, ownsPool: false }) };
  }
  if (url) {
    const { Pool } = pg;
    return {
      mode: 'postgres',
      store: new PostgresHitlActionStore({ pool: new Pool({ connectionString: url }), ownsPool: true })
    };
  }
  return { mode: 'memory', store: undefined };
}
