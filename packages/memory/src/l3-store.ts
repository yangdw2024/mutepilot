import crypto from 'node:crypto';
import {
  buildAllowedScopes,
  type MemoryScope,
  type MemoryScopeType,
  type SecurityContext
} from '@group-agent/core';

export type MemoryItemType = 'decision' | 'todo' | 'fact' | 'blocker';
export type MemoryStatus = 'active' | 'superseded' | 'completed' | 'revoked';
export type ReconcileHint = 'ADD' | 'UPDATE_OR_SUPERSEDE' | 'COMPLETE' | 'NONE';

export interface MemoryItem {
  id: string;
  tenantId: string;
  scopeType: MemoryScopeType;
  scopeId: string;
  itemType: MemoryItemType;
  title: string;
  content: string;
  status: MemoryStatus;
  supersededBy?: string;
  ownerUserId?: string;
  dueAt?: number;
  sourceGroupId: string;
  sourceMsgIds: string[];
  confidence: number;
  needsReassignment?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryCandidate {
  tenantId: string;
  scope: MemoryScope;
  itemType: MemoryItemType;
  operationHint: ReconcileHint;
  title: string;
  content: string;
  ownerUserId?: string;
  dueAt?: number;
  sourceGroupId: string;
  sourceMsgIds: string[];
  confidence: number;
}

export interface EpisodicSummary {
  id: string;
  tenantId: string;
  groupId: string;
  threadId?: string;
  summary: string;
  startMsgId: string;
  endMsgId: string;
  createdAt: number;
}

export interface ReconcileResult {
  operation: 'ADD' | 'UPDATE' | 'SUPERSEDE' | 'COMPLETE' | 'NOOP';
  item?: MemoryItem;
  supersededItemId?: string;
}

function tokenize(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim();
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue;
    tokens.add(part);
    // Add 2-gram shingles for Chinese phrases to enable accurate similarity without external embeddings
    if (/[\u4e00-\u9fa5]/.test(part) && part.length >= 2) {
      for (let i = 0; i < part.length - 1; i++) {
        tokens.add(part.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function jaccardSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersect = 0;
  for (const t of ta) {
    if (tb.has(t)) intersect++;
  }
  const union = ta.size + tb.size - intersect;
  const jaccard = union === 0 ? 0 : intersect / union; const overlap = intersect / Math.min(ta.size, tb.size); return intersect >= 2 ? Math.max(jaccard, overlap * 0.85) : jaccard;
}

/**
 * Policy-Enforced L2 + L3 Memory Store.
 * ALL queries require a verified SecurityContext; disallowed scopes can never enter results.
 */
export type MaybePromise<T> = T | Promise<T>;

export interface IMemoryStore {
  addEpisodicSummary(
    summary: Omit<EpisodicSummary, 'id' | 'createdAt'>
  ): MaybePromise<EpisodicSummary>;
  queryEpisodic(ctx: SecurityContext, limit?: number): MaybePromise<EpisodicSummary[]>;
  queryActive(
    ctx: SecurityContext,
    queryText: string,
    opts?: { limit?: number; includeStatuses?: MemoryStatus[]; itemTypes?: MemoryItemType[] }
  ): MaybePromise<MemoryItem[]>;
  reconcile(candidate: MemoryCandidate): MaybePromise<ReconcileResult>;
  revokeBySourceMessage(tenantId: string, recalledMsgId: string): MaybePromise<string[]>;
  markOffboardedOwnerTodos(tenantId: string, departedUserId: string): MaybePromise<MemoryItem[]>;
  getById(id: string): MaybePromise<MemoryItem | undefined>;
  close?(): Promise<void>;
}

export class PolicyEnforcedMemoryStore implements IMemoryStore {
  private readonly items = new Map<string, MemoryItem>();
  private readonly episodic: EpisodicSummary[] = [];

  addEpisodicSummary(summary: Omit<EpisodicSummary, 'id' | 'createdAt'>): EpisodicSummary {
    const rec: EpisodicSummary = {
      ...summary,
      id: crypto.randomUUID(),
      createdAt: Date.now()
    };
    this.episodic.push(rec);
    return rec;
  }

  /**
   * Policy-Enforced L2 lookup (only within authorized group scopes).
   */
  queryEpisodic(ctx: SecurityContext, limit = 3): EpisodicSummary[] {
    const allowedGroupIds = new Set(
      buildAllowedScopes(ctx)
        .filter((s) => s.type === 'GROUP')
        .map((s) => s.id)
    );
    return this.episodic
      .filter((e) => e.tenantId === ctx.tenantId && allowedGroupIds.has(e.groupId))
      .slice(-limit);
  }

  /**
   * Policy-Enforced L3 retrieval.
   * Mirrors: WHERE tenant_id = $1 AND status = 'active' AND (scope_type, scope_id) IN (...)
   */
  queryActive(
    ctx: SecurityContext,
    queryText: string,
    opts: { limit?: number; includeStatuses?: MemoryStatus[]; itemTypes?: MemoryItemType[] } = {}
  ): MemoryItem[] {
    const allowedScopes = buildAllowedScopes(ctx);
    if (allowedScopes.length === 0) return [];

    const allowedSet = new Set(allowedScopes.map((s) => `${s.type}:${s.id}`));
    const statuses = new Set<MemoryStatus>(opts.includeStatuses ?? ['active']);
    const types = opts.itemTypes ? new Set(opts.itemTypes) : null;
    const limit = opts.limit ?? 8;

    const candidates = [...this.items.values()].filter((item) => {
      if (item.tenantId !== ctx.tenantId) return false;
      if (!statuses.has(item.status)) return false;
      if (!allowedSet.has(`${item.scopeType}:${item.scopeId}`)) return false;
      if (types && !types.has(item.itemType)) return false;
      return true;
    });

    if (!queryText.trim()) {
      return candidates.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    }

    return candidates
      .map((item) => ({
        item,
        score: jaccardSimilarity(queryText, `${item.title} ${item.content}`)
      }))
      .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
      .slice(0, limit)
      .map((x) => x.item);
  }

  /**
   * Reconciles a new memory candidate within the EXACT same (tenant, scopeType, scopeId).
   * Supports ADD, UPDATE, SUPERSEDE (version chain), COMPLETE, and NOOP.
   */
  reconcile(candidate: MemoryCandidate): ReconcileResult {
    if (candidate.operationHint === 'NONE') {
      return { operation: 'NOOP' };
    }

    const sameScopeActive = [...this.items.values()].filter(
      (i) =>
        i.tenantId === candidate.tenantId &&
        i.scopeType === candidate.scope.type &&
        i.scopeId === candidate.scope.id &&
        i.status === 'active'
    );

    const bestMatch = sameScopeActive
      .map((item) => ({
        item,
        sim: jaccardSimilarity(`${candidate.title} ${candidate.content}`, `${item.title} ${item.content}`)
      }))
      .sort((a, b) => b.sim - a.sim)[0];

    const now = Date.now();

    if (candidate.operationHint === 'COMPLETE') {
      if (bestMatch && bestMatch.sim >= 0.15) {
        bestMatch.item.status = 'completed';
        bestMatch.item.sourceMsgIds = Array.from(
          new Set([...bestMatch.item.sourceMsgIds, ...candidate.sourceMsgIds])
        );
        bestMatch.item.updatedAt = now;
        return { operation: 'COMPLETE', item: bestMatch.item };
      }
      // Fallback: complete the most recent active todo if owner matches
      const fallbackTodo = sameScopeActive
        .filter((i) => i.itemType === 'todo' && (!candidate.ownerUserId || i.ownerUserId === candidate.ownerUserId))
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (fallbackTodo) {
        fallbackTodo.status = 'completed';
        fallbackTodo.sourceMsgIds = Array.from(
          new Set([...fallbackTodo.sourceMsgIds, ...candidate.sourceMsgIds])
        );
        fallbackTodo.updatedAt = now;
        return { operation: 'COMPLETE', item: fallbackTodo };
      }
      return { operation: 'NOOP' };
    }

    if (candidate.operationHint === 'UPDATE_OR_SUPERSEDE' && bestMatch && bestMatch.sim >= 0.2) {
      // Exact duplicate check
      if (bestMatch.sim >= 0.92 && bestMatch.item.content === candidate.content) {
        return { operation: 'NOOP', item: bestMatch.item };
      }
      const newItem: MemoryItem = {
        id: crypto.randomUUID(),
        tenantId: candidate.tenantId,
        scopeType: candidate.scope.type,
        scopeId: candidate.scope.id,
        itemType: candidate.itemType,
        title: candidate.title,
        content: candidate.content,
        status: 'active',
        ownerUserId: candidate.ownerUserId ?? bestMatch.item.ownerUserId,
        dueAt: candidate.dueAt ?? bestMatch.item.dueAt,
        sourceGroupId: candidate.sourceGroupId,
        sourceMsgIds: [...candidate.sourceMsgIds],
        confidence: candidate.confidence,
        createdAt: now,
        updatedAt: now
      };
      bestMatch.item.status = 'superseded';
      bestMatch.item.supersededBy = newItem.id;
      bestMatch.item.updatedAt = now;
      this.items.set(newItem.id, newItem);
      return { operation: 'SUPERSEDE', item: newItem, supersededItemId: bestMatch.item.id };
    }

    // Deduplicate identical active items even under ADD
    if (bestMatch && bestMatch.sim >= 0.85) {
      bestMatch.item.sourceMsgIds = Array.from(
        new Set([...bestMatch.item.sourceMsgIds, ...candidate.sourceMsgIds])
      );
      if (candidate.ownerUserId && !bestMatch.item.ownerUserId) {
        bestMatch.item.ownerUserId = candidate.ownerUserId;
      }
      bestMatch.item.updatedAt = now;
      return { operation: 'UPDATE', item: bestMatch.item };
    }

    const created: MemoryItem = {
      id: crypto.randomUUID(),
      tenantId: candidate.tenantId,
      scopeType: candidate.scope.type,
      scopeId: candidate.scope.id,
      itemType: candidate.itemType,
      title: candidate.title,
      content: candidate.content,
      status: 'active',
      ownerUserId: candidate.ownerUserId,
      dueAt: candidate.dueAt,
      sourceGroupId: candidate.sourceGroupId,
      sourceMsgIds: [...candidate.sourceMsgIds],
      confidence: candidate.confidence,
      createdAt: now,
      updatedAt: now
    };
    this.items.set(created.id, created);
    return { operation: 'ADD', item: created };
  }

  /**
   * Cascading tombstone cleanup when a message is recalled.
   * Any memory item solely derived from the recalled msgId is marked 'revoked'.
   */
  revokeBySourceMessage(tenantId: string, recalledMsgId: string): string[] {
    const revokedIds: string[] = [];
    const now = Date.now();
    for (const item of this.items.values()) {
      if (item.tenantId !== tenantId) continue;
      if (!item.sourceMsgIds.includes(recalledMsgId)) continue;
      const remaining = item.sourceMsgIds.filter((id) => id !== recalledMsgId);
      if (remaining.length === 0) {
        item.status = 'revoked';
        item.updatedAt = now;
        revokedIds.push(item.id);
      } else {
        item.sourceMsgIds = remaining;
        item.updatedAt = now;
      }
    }
    return revokedIds;
  }

  /**
   * Offboarding handler: marks active todos owned by departed employee for reassignment.
   */
  markOffboardedOwnerTodos(tenantId: string, departedUserId: string): MemoryItem[] {
    const affected: MemoryItem[] = [];
    const now = Date.now();
    for (const item of this.items.values()) {
      if (
        item.tenantId === tenantId &&
        item.ownerUserId === departedUserId &&
        item.itemType === 'todo' &&
        item.status === 'active'
      ) {
        item.needsReassignment = true;
        item.updatedAt = now;
        affected.push(item);
      }
    }
    return affected;
  }

  getById(id: string): MemoryItem | undefined {
    return this.items.get(id);
  }
}
