import crypto from 'node:crypto';
import type { CanonicalMessage, MessageBatch } from '@group-agent/core';

export interface DebounceConfig {
  singleSenderIdleMs: number;
  multiSenderIdleMs: number;
  directMentionIdleMs: number;
  maxWaitMs: number;
  maxBatchSize: number;
}

export const DEFAULT_DEBOUNCE_CONFIG: DebounceConfig = {
  singleSenderIdleMs: 3000,
  multiSenderIdleMs: 7000,
  directMentionIdleMs: 1500,
  maxWaitMs: 18000,
  maxBatchSize: 15
};

interface BucketState {
  tenantId: string;
  groupId: string;
  threadId?: string;
  messages: CanonicalMessage[];
  generationId: number;
  firstMsgAt: number;
  debounceTimer?: ReturnType<typeof setTimeout>;
  hasDirectMention: boolean;
}

export interface AdaptiveDebounceCallbacks {
  onFlush: (batch: MessageBatch) => void | Promise<void>;
  onBucketMutated?: (bucketKey: string, newGenerationId: number, reason: 'new_message' | 'recalled') => void;
}

/**
 * Dynamic Sliding Window Debouncer with Hard Caps (maxWaitMs / maxBatchSize)
 * and Optimistic Lock (generationId) for in-flight abort & proactive cancellation.
 */
export class AdaptiveDebounce {
  private readonly cfg: DebounceConfig;
  private readonly callbacks: AdaptiveDebounceCallbacks;
  private readonly buckets = new Map<string, BucketState>();

  constructor(callbacks: AdaptiveDebounceCallbacks, cfg: Partial<DebounceConfig> = {}) {
    this.callbacks = callbacks;
    this.cfg = { ...DEFAULT_DEBOUNCE_CONFIG, ...cfg };
  }

  static makeBucketKey(groupId: string, threadId?: string): string {
    return `${groupId}:${threadId ?? 'main'}`;
  }

  getGenerationId(bucketKey: string): number {
    return this.buckets.get(bucketKey)?.generationId ?? 0;
  }

  /**
   * High-priority mutation (e.g. message.recalled): bumps generationId immediately
   * so any in-flight reasoning or pending proactive response is aborted before delivery.
   */
  notifyRecall(groupId: string, threadId?: string, recalledMsgId?: string): number {
    const key = AdaptiveDebounce.makeBucketKey(groupId, threadId);
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;

    bucket.generationId += 1;
    if (recalledMsgId) {
      bucket.messages = bucket.messages.map((m) =>
        m.msgId === recalledMsgId ? { ...m, status: 'recalled', blocks: [] } : m
      );
    }
    this.callbacks.onBucketMutated?.(key, bucket.generationId, 'recalled');
    return bucket.generationId;
  }

  push(
    msg: CanonicalMessage,
    opts: { isBotMentioned?: boolean; isReplyToBot?: boolean; now?: number } = {}
  ): { bucketKey: string; generationId: number; flushedImmediately: boolean } {
    const now = opts.now ?? Date.now();
    const key = AdaptiveDebounce.makeBucketKey(msg.groupId, msg.threadId);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        tenantId: msg.tenantId,
        groupId: msg.groupId,
        threadId: msg.threadId,
        messages: [],
        generationId: 0,
        firstMsgAt: now,
        hasDirectMention: false
      };
      this.buckets.set(key, bucket);
    }

    if (bucket.messages.length === 0) {
      bucket.firstMsgAt = now;
      bucket.hasDirectMention = false;
    }

    bucket.generationId += 1;
    bucket.messages.push(msg);
    if (opts.isBotMentioned || opts.isReplyToBot) {
      bucket.hasDirectMention = true;
    }

    this.callbacks.onBucketMutated?.(key, bucket.generationId, 'new_message');

    const elapsed = now - bucket.firstMsgAt;
    if (bucket.messages.length >= this.cfg.maxBatchSize) {
      this.flushNow(key, 'max_size', now);
      return { bucketKey: key, generationId: bucket.generationId, flushedImmediately: true };
    }
    if (elapsed >= this.cfg.maxWaitMs) {
      this.flushNow(key, 'max_wait', now);
      return { bucketKey: key, generationId: bucket.generationId, flushedImmediately: true };
    }

    const uniqueSenders = new Set(bucket.messages.map((m) => m.sender.userId)).size;
    const idleWindow = bucket.hasDirectMention
      ? this.cfg.directMentionIdleMs
      : uniqueSenders > 1
        ? this.cfg.multiSenderIdleMs
        : this.cfg.singleSenderIdleMs;

    const remainingToMaxWait = Math.max(10, this.cfg.maxWaitMs - elapsed);
    const delayMs = Math.min(idleWindow, remainingToMaxWait);

    if (bucket.debounceTimer) clearTimeout(bucket.debounceTimer);
    bucket.debounceTimer = setTimeout(() => {
      this.flushNow(key, delayMs === remainingToMaxWait ? 'max_wait' : 'idle');
    }, delayMs);

    return { bucketKey: key, generationId: bucket.generationId, flushedImmediately: false };
  }

  flushNow(bucketKey: string, reason: MessageBatch['flushReason'] = 'idle', now = Date.now()): MessageBatch | null {
    const bucket = this.buckets.get(bucketKey);
    if (!bucket || bucket.messages.length === 0) return null;

    if (bucket.debounceTimer) {
      clearTimeout(bucket.debounceTimer);
      bucket.debounceTimer = undefined;
    }

    // Re-sort by original occurred timestamp to handle slight out-of-order platform delivery
    const sorted = [...bucket.messages].sort((a, b) => a.timestamp - b.timestamp);
    const waitMs = Math.max(0, now - bucket.firstMsgAt);

    const batch: MessageBatch = {
      batchId: `bat_${crypto.randomUUID().slice(0, 12)}`,
      traceId: `tr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      tenantId: bucket.tenantId,
      groupId: bucket.groupId,
      threadId: bucket.threadId,
      bucketKey,
      generationId: bucket.generationId,
      messages: sorted,
      flushReason: reason,
      waitMs,
      flushedAt: now
    };

    bucket.messages = [];
    bucket.firstMsgAt = 0;
    bucket.hasDirectMention = false;

    void this.callbacks.onFlush(batch);
    return batch;
  }

  clearAllTimers(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.debounceTimer) {
        clearTimeout(bucket.debounceTimer);
        bucket.debounceTimer = undefined;
      }
    }
  }
}
