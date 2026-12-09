import crypto from 'node:crypto';
import pg from 'pg';
import {
  GENESIS_HASH,
  ImmutableAuditLogger,
  sha256Hex,
  stableStringify,
  type AuditEntryInput,
  type IAuditLogger,
  type ImmutableAuditEntry,
  type SecurityAlert
} from './audit-logger.js';

export interface AuditPgClientLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
  release?(): void;
}

export interface AuditPgPoolLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
  connect?(): Promise<AuditPgClientLike>;
  end?(): Promise<void>;
}

interface AuditDbRow {
  audit_id: string;
  created_at: string | Date;
  trace_id: string;
  tenant_id: string;
  group_id: string | null;
  payload: AuditEntryInput & { frozenArgsSha256: string; timestamp: string };
  prev_log_hash: string;
  entry_hash: string;
}

const AUDIT_CHAIN_ADVISORY_LOCK_KEY = 48291044;

/**
 * Production PostgreSQL Append-Only SHA-256 Hash-Chained Audit Logger.
 * Uses pg_advisory_xact_lock inside transactions to guarantee linear hash-chain integrity under concurrency.
 */
export class PostgresAuditLogger implements IAuditLogger {
  private readonly pool: AuditPgPoolLike;
  private readonly ownsPool: boolean;
  private readonly alerts: SecurityAlert[] = [];
  private readonly alertListeners: Array<(alert: SecurityAlert) => void> = [];
  private readonly unauthorizedClickCounters = new Map<string, number>();

  constructor(opts: { pool: AuditPgPoolLike; ownsPool?: boolean }) {
    this.pool = opts.pool;
    this.ownsPool = opts.ownsPool ?? false;
  }

  onAlert(listener: (alert: SecurityAlert) => void): void {
    this.alertListeners.push(listener);
  }

  private emitAlert(alert: SecurityAlert): void {
    this.alerts.push(alert);
    for (const fn of this.alertListeners) fn(alert);
  }

  private async withTx<T>(fn: (client: AuditPgClientLike) => Promise<T>): Promise<T> {
    if (!this.pool.connect) return fn(this.pool);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_CHAIN_ADVISORY_LOCK_KEY]);
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  async append(input: AuditEntryInput): Promise<ImmutableAuditEntry> {
    const entry = await this.withTx(async (client) => {
      const prevRes = await client.query<{ entry_hash: string }>(
        'SELECT entry_hash FROM audit_logs ORDER BY created_at DESC, audit_id DESC LIMIT 1'
      );
      const prevLogHash = prevRes.rows[0]?.entry_hash ?? GENESIS_HASH;
      const auditId = 'aud_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      const timestamp = new Date().toISOString();
      const frozenArgsSha256 = sha256Hex(stableStringify(input.tool.args));

      const entryHash = sha256Hex(
        stableStringify({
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
        })
      );

      const storedPayload = { ...input, timestamp, frozenArgsSha256 };
      await client.query(
        `INSERT INTO audit_logs (audit_id, created_at, trace_id, tenant_id, group_id, payload, prev_log_hash, entry_hash)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [
          auditId,
          timestamp,
          input.traceId,
          input.tenantId,
          input.channel.groupId ?? null,
          JSON.stringify(storedPayload),
          prevLogHash,
          entryHash
        ]
      );

      return {
        ...input,
        auditId,
        timestamp,
        frozenArgsSha256,
        prevLogHash,
        entryHash
      };
    });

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

  async getAll(): Promise<ImmutableAuditEntry[]> {
    const res = await this.pool.query<AuditDbRow>(
      'SELECT audit_id, created_at, trace_id, tenant_id, group_id, payload, prev_log_hash, entry_hash FROM audit_logs ORDER BY created_at ASC, audit_id ASC'
    );
    return res.rows.map((r) => ({
      ...r.payload,
      auditId: r.audit_id,
      timestamp: r.payload.timestamp ?? (r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)),
      frozenArgsSha256: r.payload.frozenArgsSha256,
      prevLogHash: r.prev_log_hash,
      entryHash: r.entry_hash
    }));
  }

  getAlerts(): SecurityAlert[] {
    return [...this.alerts];
  }

  async verifyChain(): Promise<{ valid: boolean; brokenAtIndex?: number; checkedCount: number }> {
    const entries = await this.getAll();
    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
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
    return { valid: true, checkedCount: entries.length };
  }

  async close(): Promise<void> {
    if (this.ownsPool && this.pool.end) {
      await this.pool.end();
    }
  }
}

export function createAuditLoggerFromEnv(opts?: {
  databaseUrl?: string;
  pool?: AuditPgPoolLike;
}): { mode: 'postgres' | 'memory'; auditLogger: IAuditLogger } {
  const url = (opts?.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (opts?.pool) {
    return { mode: 'postgres', auditLogger: new PostgresAuditLogger({ pool: opts.pool, ownsPool: false }) };
  }
  if (url) {
    const { Pool } = pg;
    return {
      mode: 'postgres',
      auditLogger: new PostgresAuditLogger({ pool: new Pool({ connectionString: url }), ownsPool: true })
    };
  }
  return { mode: 'memory', auditLogger: new ImmutableAuditLogger() };
}
