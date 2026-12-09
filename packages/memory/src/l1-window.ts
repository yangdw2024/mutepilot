import type { CanonicalMessage } from '@group-agent/core';

export interface L1WindowOptions {
  maxMessages?: number;
  onOverflow?: (bucketKey: string, evicted: CanonicalMessage[]) => void | Promise<void>;
}

interface BucketWindowState {
  seqCounter: number;
  messages: CanonicalMessage[];
  seqToMsgId: Map<number, string>;
  msgIdToSeq: Map<string, number>;
  /** Full archive index kept in-memory for anchor lookup across the session */
  historyByMsgId: Map<string, CanonicalMessage>;
}

/**
 * L1 Short-term sliding window + localSeq (#14 <-> platform msgId) bidirectional mapper.
 * Supports immediate tombstone overwrite when a message is recalled.
 */
export class L1SlidingWindow {
  private readonly maxMessages: number;
  private readonly onOverflow?: L1WindowOptions['onOverflow'];
  private readonly buckets = new Map<string, BucketWindowState>();

  constructor(opts: L1WindowOptions = {}) {
    this.maxMessages = opts.maxMessages ?? 20;
    this.onOverflow = opts.onOverflow;
  }

  private getOrCreate(bucketKey: string): BucketWindowState {
    let state = this.buckets.get(bucketKey);
    if (!state) {
      state = {
        seqCounter: 0,
        messages: [],
        seqToMsgId: new Map(),
        msgIdToSeq: new Map(),
        historyByMsgId: new Map()
      };
      this.buckets.set(bucketKey, state);
    }
    return state;
  }

  append(bucketKey: string, msg: CanonicalMessage): CanonicalMessage {
    const state = this.getOrCreate(bucketKey);
    const existingSeq = state.msgIdToSeq.get(msg.msgId);
    const assignedSeq = existingSeq ?? ++state.seqCounter;
    const stamped: CanonicalMessage = { ...msg, localSeq: assignedSeq };

    state.seqToMsgId.set(assignedSeq, msg.msgId);
    state.msgIdToSeq.set(msg.msgId, assignedSeq);
    state.historyByMsgId.set(msg.msgId, stamped);

    if (existingSeq === undefined) {
      state.messages.push(stamped);
    } else {
      const idx = state.messages.findIndex((m) => m.msgId === msg.msgId);
      if (idx >= 0) state.messages[idx] = stamped;
    }

    if (state.messages.length > this.maxMessages) {
      const evicted = state.messages.splice(0, state.messages.length - this.maxMessages);
      if (this.onOverflow && evicted.length > 0) {
        void this.onOverflow(bucketKey, evicted);
      }
    }
    return stamped;
  }

  getWindow(bucketKey: string): CanonicalMessage[] {
    return [...(this.buckets.get(bucketKey)?.messages ?? [])];
  }

  getMessageById(bucketKey: string, msgId: string): CanonicalMessage | undefined {
    return this.buckets.get(bucketKey)?.historyByMsgId.get(msgId);
  }

  resolveSeqToMsgId(bucketKey: string, seqOrTag: number | string): string | undefined {
    const state = this.buckets.get(bucketKey);
    if (!state) return undefined;
    const num = typeof seqOrTag === 'number'
      ? seqOrTag
      : Number(String(seqOrTag).replace(/^#/, ''));
    if (!Number.isFinite(num)) return undefined;
    return state.seqToMsgId.get(num);
  }

  resolveMsgIdToSeq(bucketKey: string, msgId: string): number | undefined {
    return this.buckets.get(bucketKey)?.msgIdToSeq.get(msgId);
  }

  /**
   * Tombstone overwrite on message.recalled: scrubs all blocks/OCR/text immediately
   * while preserving localSeq, timestamp, and sender so downstream replies never dangle.
   */
  markRecalled(bucketKey: string, recalledMsgId: string): boolean {
    const state = this.buckets.get(bucketKey);
    if (!state) return false;
    const hist = state.historyByMsgId.get(recalledMsgId);
    if (!hist) return false;

    const tombstoned: CanonicalMessage = {
      ...hist,
      status: 'recalled',
      blocks: []
    };
    state.historyByMsgId.set(recalledMsgId, tombstoned);

    const idx = state.messages.findIndex((m) => m.msgId === recalledMsgId);
    if (idx >= 0) {
      state.messages[idx] = tombstoned;
    }
    return true;
  }

  isRecalled(bucketKey: string, msgId: string): boolean {
    return this.buckets.get(bucketKey)?.historyByMsgId.get(msgId)?.status === 'recalled';
  }
}
