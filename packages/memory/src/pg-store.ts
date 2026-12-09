import crypto from 'node:crypto';
import pg from 'pg';
import {
  buildAllowedScopes,
  type MemoryScopeType,
  type SecurityContext
} from '@group-agent/core';
import {
  PolicyEnforcedMemoryStore,
  type EpisodicSummary,
  type IMemoryStore,
  type MemoryCandidate,
  type MemoryItem,
  type MemoryItemType,
  type MemoryStatus,
  type ReconcileResult
} from './l3-store.js';

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount?: number | null;
}

export interface PgClientLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  release?(): void;
}

export interface PgPoolLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  connect?(): Promise<PgClientLike>;
  end?(): Promise<void>;
}

export type EmbeddingProvider = (text: string) => Promise<number[] | null>;

export function formatPgVector(vec: number[]): string {
  return '[' + vec.map((n) => (Number.isFinite(n) ? Number(n.toFixed(6)) : 0)).join(',') + ']';
}

export function createOpenAiEmbeddingProvider(opts?: {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}): EmbeddingProvider | undefined {
  const apiKey = opts?.apiKey ?? process.env.LLM_API_KEY;
  if (!apiKey) return undefined;
  const baseUrl = (opts?.baseUrl ?? process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = opts?.model ?? process.env.EMBEDDING_MODEL ?? 'text-embedding-3-small';
  const fetchFn = opts?.fetchImpl ?? fetch;

  return async (text: string): Promise<number[] | null> => {
    const cleaned = text.trim();
    if (!cleaned) return null;
    try {
      const res = await fetchFn(baseUrl + '/embeddings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify({ model, input: cleaned.slice(0, 4000) })
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
      return json.data?.[0]?.embedding ?? null;
    } catch {
      return null;
    }
  };
}

interface MemoryRow {
  id: string;
  tenant_id: string;
  scope_type: MemoryScopeType;
  scope_id: string;
  item_type: MemoryItemType;
  title: string;
  content: string;
  status: MemoryStatus;
  superseded_by: string | null;
  owner_user_id: string | null;
  due_at: string | Date | null;
  source_group_id: string;
  source_msg_ids: string[];
  confidence: number;
  needs_reassignment?: boolean;
  created_at: string | Date;
  updated_at: string | Date;
  similarity?: number;
}

interface EpisodicRow {
  id: string;
  tenant_id: string;
  group_id: string;
  thread_id: string | null;
  summary: string;
  start_msg_id: string;
  end_msg_id: string;
  created_at: string | Date;
}

function toTimestamp(val: string | Date | null | undefined): number | undefined {
  if (!val) return undefined;
  return val instanceof Date ? val.getTime() : new Date(val).getTime();
}

function mapMemoryRow(row: MemoryRow): MemoryItem {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    itemType: row.item_type,
    title: row.title,
    content: row.content,
    status: row.status,
    supersededBy: row.superseded_by ?? undefined,
    ownerUserId: row.owner_user_id ?? undefined,
    dueAt: toTimestamp(row.due_at),
    sourceGroupId: row.source_group_id,
    sourceMsgIds: Array.isArray(row.source_msg_ids) ? row.source_msg_ids : [],
    confidence: Number(row.confidence),
    needsReassignment: Boolean(row.needs_reassignment),
    createdAt: toTimestamp(row.created_at) ?? Date.now(),
    updatedAt: toTimestamp(row.updated_at) ?? Date.now()
  };
}

function mapEpisodicRow(row: EpisodicRow): EpisodicSummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    groupId: row.group_id,
    threadId: row.thread_id ?? undefined,
    summary: row.summary,
    startMsgId: row.start_msg_id,
    endMsgId: row.end_msg_id,
    createdAt: toTimestamp(row.created_at) ?? Date.now()
  };
}

/**
 * Production PostgreSQL + pgvector Policy-Enforced L2/L3 Memory Store.
 * Enforces physical scope filtering via SQL UNNEST(scope_type, scope_id) derived exclusively
 * from buildAllowedScopes(SecurityContext) — unauthorized scopes never leave the database.
 */
export class PostgresMemoryStore implements IMemoryStore {
  private readonly pool: PgPoolLike;
  private readonly embed?: EmbeddingProvider;
  private readonly ownsPool: boolean;

  constructor(opts: { pool: PgPoolLike; embeddingProvider?: EmbeddingProvider; ownsPool?: boolean }) {
    this.pool = opts.pool;
    this.embed = opts.embeddingProvider;
    this.ownsPool = opts.ownsPool ?? false;
  }

  private async withTransaction<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    if (!this.pool.connect) {
      return fn(this.pool);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  async addEpisodicSummary(summary: Omit<EpisodicSummary, 'id' | 'createdAt'>): Promise<EpisodicSummary> {
    const vec = this.embed ? await this.embed(summary.summary) : null;
    const now = new Date();
    const res = await this.pool.query<EpisodicRow>(
      `INSERT INTO episodic_summaries
        (tenant_id, group_id, thread_id, summary, embedding, start_msg_id, end_msg_id, started_at, ended_at)
       VALUES ($1, $2, $3, $4, $5::vector, $6, $7, $8, $9)
       RETURNING id, tenant_id, group_id, thread_id, summary, start_msg_id, end_msg_id, created_at`,
      [
        summary.tenantId,
        summary.groupId,
        summary.threadId ?? null,
        summary.summary,
        vec ? formatPgVector(vec) : null,
        summary.startMsgId,
        summary.endMsgId,
        now,
        now
      ]
    );
    const row = res.rows[0];
    if (!row) {
      return { ...summary, id: crypto.randomUUID(), createdAt: now.getTime() };
    }
    return mapEpisodicRow(row);
  }

  async queryEpisodic(ctx: SecurityContext, limit = 3): Promise<EpisodicSummary[]> {
    const allowedGroupIds = buildAllowedScopes(ctx)
      .filter((s) => s.type === 'GROUP')
      .map((s) => s.id);
    if (allowedGroupIds.length === 0) return [];

    const res = await this.pool.query<EpisodicRow>(
      `SELECT id, tenant_id, group_id, thread_id, summary, start_msg_id, end_msg_id, created_at
       FROM episodic_summaries
       WHERE tenant_id = $1 AND group_id = ANY($2::text[])
       ORDER BY created_at DESC
       LIMIT $3`,
      [ctx.tenantId, allowedGroupIds, limit]
    );
    return res.rows.map(mapEpisodicRow).reverse();
  }

  async queryActive(
    ctx: SecurityContext,
    queryText: string,
    opts: { limit?: number; includeStatuses?: MemoryStatus[]; itemTypes?: MemoryItemType[] } = {}
  ): Promise<MemoryItem[]> {
    const allowedScopes = buildAllowedScopes(ctx);
    if (allowedScopes.length === 0) return [];

    const scopeTypes = allowedScopes.map((s) => s.type);
    const scopeIds = allowedScopes.map((s) => s.id);
    const statuses = opts.includeStatuses ?? ['active'];
    const limit = opts.limit ?? 8;

    const queryVec = queryText.trim() && this.embed ? await this.embed(queryText) : null;

    const params: unknown[] = [ctx.tenantId, statuses, scopeTypes, scopeIds];
    const conditions: string[] = [
      'm.tenant_id = $1',
      'm.status = ANY($2::text[])',
      '(m.scope_type, m.scope_id) IN (SELECT * FROM UNNEST($3::text[], $4::text[]))'
    ];

    if (opts.itemTypes && opts.itemTypes.length > 0) {
      params.push(opts.itemTypes);
      conditions.push('m.item_type = ANY($' + params.length + '::text[])');
    }

    let orderClause = 'ORDER BY m.updated_at DESC';
    if (queryVec) {
      params.push(formatPgVector(queryVec));
      const vecIdx = params.length;
      orderClause = `ORDER BY (CASE WHEN m.embedding IS NOT NULL THEN m.embedding <=> $${vecIdx}::vector ELSE 1.0 END) ASC, m.updated_at DESC`;
    } else if (queryText.trim()) {
      params.push('%' + queryText.trim().slice(0, 64) + '%');
      const kwIdx = params.length;
      orderClause = `ORDER BY (CASE WHEN m.title ILIKE $${kwIdx} OR m.content ILIKE $${kwIdx} THEN 0 ELSE 1 END) ASC, m.updated_at DESC`;
    }

    params.push(limit);
    const limitIdx = params.length;

    const sql = `SELECT m.id, m.tenant_id, m.scope_type, m.scope_id, m.item_type, m.title, m.content,
       m.status, m.superseded_by, m.owner_user_id, m.due_at, m.source_group_id,
       m.source_msg_ids, m.confidence, m.needs_reassignment, m.created_at, m.updated_at
     FROM memory_items m
     WHERE ${conditions.join(' AND ')}
     ${orderClause}
     LIMIT $${limitIdx}`;

    const res = await this.pool.query<MemoryRow>(sql, params);
    return res.rows.map(mapMemoryRow);
  }

  async reconcile(candidate: MemoryCandidate): Promise<ReconcileResult> {
    if (candidate.operationHint === 'NONE') {
      return { operation: 'NOOP' };
    }

    const vec = this.embed ? await this.embed(candidate.title + ' ' + candidate.content) : null;
    const vecLit = vec ? formatPgVector(vec) : null;

    return this.withTransaction(async (client) => {
      // Lookup top-5 active items inside the EXACT same (tenant_id, scope_type, scope_id)
      let existingRows: MemoryRow[];
      if (vecLit) {
        const res = await client.query<MemoryRow>(
          `SELECT id, tenant_id, scope_type, scope_id, item_type, title, content, status,
             superseded_by, owner_user_id, due_at, source_group_id, source_msg_ids,
             confidence, needs_reassignment, created_at, updated_at,
             CASE WHEN embedding IS NOT NULL THEN 1 - (embedding <=> $4::vector) ELSE 0 END AS similarity
           FROM memory_items
           WHERE tenant_id = $1 AND scope_type = $2 AND scope_id = $3 AND status = 'active'
           ORDER BY similarity DESC, updated_at DESC
           LIMIT 5`,
          [candidate.tenantId, candidate.scope.type, candidate.scope.id, vecLit]
        );
        existingRows = res.rows;
      } else {
        const res = await client.query<MemoryRow>(
          `SELECT id, tenant_id, scope_type, scope_id, item_type, title, content, status,
             superseded_by, owner_user_id, due_at, source_group_id, source_msg_ids,
             confidence, needs_reassignment, created_at, updated_at
           FROM memory_items
           WHERE tenant_id = $1 AND scope_type = $2 AND scope_id = $3 AND status = 'active'
           ORDER BY updated_at DESC
           LIMIT 10`,
          [candidate.tenantId, candidate.scope.type, candidate.scope.id]
        );
        existingRows = res.rows;
      }

      const bestMatch = this.pickBestMatch(candidate, existingRows);

      if (candidate.operationHint === 'COMPLETE') {
        const target =
          bestMatch?.row ??
          existingRows.find(
            (r) => r.item_type === 'todo' && (!candidate.ownerUserId || r.owner_user_id === candidate.ownerUserId)
          );
        if (!target) return { operation: 'NOOP' };

        const mergedMsgs = Array.from(new Set([...(target.source_msg_ids ?? []), ...candidate.sourceMsgIds]));
        const upd = await client.query<MemoryRow>(
          `UPDATE memory_items
           SET status = 'completed', source_msg_ids = $2::text[], updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [target.id, mergedMsgs]
        );
        return { operation: 'COMPLETE', item: upd.rows[0] ? mapMemoryRow(upd.rows[0]) : mapMemoryRow(target) };
      }

      if (candidate.operationHint === 'UPDATE_OR_SUPERSEDE' && bestMatch && bestMatch.score >= 0.2) {
        if (bestMatch.score >= 0.92 && bestMatch.row.content === candidate.content) {
          return { operation: 'NOOP', item: mapMemoryRow(bestMatch.row) };
        }
        const ins = await client.query<MemoryRow>(
          `INSERT INTO memory_items
            (tenant_id, scope_type, scope_id, item_type, title, content, embedding, status,
             owner_user_id, due_at, source_group_id, source_msg_ids, confidence)
           VALUES ($1, $2, $3, $4, $5, $6, $7::vector, 'active', $8, $9, $10, $11::text[], $12)
           RETURNING *`,
          [
            candidate.tenantId,
            candidate.scope.type,
            candidate.scope.id,
            candidate.itemType,
            candidate.title,
            candidate.content,
            vecLit,
            candidate.ownerUserId ?? bestMatch.row.owner_user_id,
            candidate.dueAt ? new Date(candidate.dueAt) : bestMatch.row.due_at,
            candidate.sourceGroupId,
            candidate.sourceMsgIds,
            candidate.confidence
          ]
        );
        const created = ins.rows[0]!;
        await client.query(
          `UPDATE memory_items
           SET status = 'superseded', superseded_by = $2, updated_at = now()
           WHERE id = $1`,
          [bestMatch.row.id, created.id]
        );
        return {
          operation: 'SUPERSEDE',
          item: mapMemoryRow(created),
          supersededItemId: bestMatch.row.id
        };
      }

      if (bestMatch && bestMatch.score >= 0.85) {
        const mergedMsgs = Array.from(new Set([...(bestMatch.row.source_msg_ids ?? []), ...candidate.sourceMsgIds]));
        const upd = await client.query<MemoryRow>(
          `UPDATE memory_items
           SET source_msg_ids = $2::text[], owner_user_id = COALESCE(owner_user_id, $3), updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [bestMatch.row.id, mergedMsgs, candidate.ownerUserId ?? null]
        );
        return { operation: 'UPDATE', item: upd.rows[0] ? mapMemoryRow(upd.rows[0]) : mapMemoryRow(bestMatch.row) };
      }

      const ins = await client.query<MemoryRow>(
        `INSERT INTO memory_items
          (tenant_id, scope_type, scope_id, item_type, title, content, embedding, status,
           owner_user_id, due_at, source_group_id, source_msg_ids, confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector, 'active', $8, $9, $10, $11::text[], $12)
         RETURNING *`,
        [
          candidate.tenantId,
          candidate.scope.type,
          candidate.scope.id,
          candidate.itemType,
          candidate.title,
          candidate.content,
          vecLit,
          candidate.ownerUserId ?? null,
          candidate.dueAt ? new Date(candidate.dueAt) : null,
          candidate.sourceGroupId,
          candidate.sourceMsgIds,
          candidate.confidence
        ]
      );
      return { operation: 'ADD', item: mapMemoryRow(ins.rows[0]!) };
    });
  }

  private pickBestMatch(
    candidate: MemoryCandidate,
    rows: MemoryRow[]
  ): { row: MemoryRow; score: number } | undefined {
    if (rows.length === 0) return undefined;
    const candText = (candidate.title + ' ' + candidate.content).toLowerCase();
    const candTokens = new Set(candText.match(/[a-z0-9]+|[\u4e00-\u9fa5]{2}/g) ?? []);

    const scored = rows.map((row) => {
      if (typeof row.similarity === 'number' && row.similarity > 0) {
        return { row, score: row.similarity };
      }
      const rowText = (row.title + ' ' + row.content).toLowerCase();
      const rowTokens = new Set(rowText.match(/[a-z0-9]+|[\u4e00-\u9fa5]{2}/g) ?? []);
      let overlap = 0;
      for (const t of candTokens) if (rowTokens.has(t)) overlap++;
      const denom = Math.min(candTokens.size, rowTokens.size);
      const score = denom > 0 && overlap >= 1 ? (overlap / denom) * 0.85 : 0;
      return { row, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0];
  }

  async revokeBySourceMessage(tenantId: string, recalledMsgId: string): Promise<string[]> {
    return this.withTransaction(async (client) => {
      const res = await client.query<Pick<MemoryRow, 'id' | 'source_msg_ids'>>(
        `SELECT id, source_msg_ids FROM memory_items
         WHERE tenant_id = $1 AND source_msg_ids @> ARRAY[$2]::text[] AND status != 'revoked'`,
        [tenantId, recalledMsgId]
      );

      const revokedIds: string[] = [];
      for (const row of res.rows) {
        const remaining = (row.source_msg_ids ?? []).filter((id) => id !== recalledMsgId);
        if (remaining.length === 0) {
          await client.query(
            `UPDATE memory_items SET status = 'revoked', updated_at = now() WHERE id = $1`,
            [row.id]
          );
          revokedIds.push(row.id);
        } else {
          await client.query(
            `UPDATE memory_items SET source_msg_ids = $2::text[], updated_at = now() WHERE id = $1`,
            [row.id, remaining]
          );
        }
      }
      return revokedIds;
    });
  }

  async markOffboardedOwnerTodos(tenantId: string, departedUserId: string): Promise<MemoryItem[]> {
    const res = await this.pool.query<MemoryRow>(
      `UPDATE memory_items
       SET needs_reassignment = TRUE, updated_at = now()
       WHERE tenant_id = $1 AND owner_user_id = $2 AND item_type = 'todo' AND status = 'active'
       RETURNING *`,
      [tenantId, departedUserId]
    );
    return res.rows.map(mapMemoryRow);
  }

  async getById(id: string): Promise<MemoryItem | undefined> {
    const res = await this.pool.query<MemoryRow>('SELECT * FROM memory_items WHERE id = $1', [id]);
    return res.rows[0] ? mapMemoryRow(res.rows[0]) : undefined;
  }

  async close(): Promise<void> {
    if (this.ownsPool && this.pool.end) {
      await this.pool.end();
    }
  }
}

export function createMemoryStoreFromEnv(opts?: {
  databaseUrl?: string;
  pool?: PgPoolLike;
  embeddingProvider?: EmbeddingProvider;
}): { mode: 'postgres' | 'memory'; store: IMemoryStore } {
  const url = (opts?.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (opts?.pool) {
    return {
      mode: 'postgres',
      store: new PostgresMemoryStore({
        pool: opts.pool,
        embeddingProvider: opts.embeddingProvider ?? createOpenAiEmbeddingProvider(),
        ownsPool: false
      })
    };
  }
  if (url) {
    const { Pool } = pg;
    const pool = new Pool({ connectionString: url });
    return {
      mode: 'postgres',
      store: new PostgresMemoryStore({
        pool,
        embeddingProvider: opts?.embeddingProvider ?? createOpenAiEmbeddingProvider(),
        ownsPool: true
      })
    };
  }
  return { mode: 'memory', store: new PolicyEnforcedMemoryStore() };
}
