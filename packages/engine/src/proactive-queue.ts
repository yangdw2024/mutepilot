export interface PendingProactiveJob {
  bucketKey: string;
  groupId: string;
  batchId: string;
  traceId: string;
  capturedGenerationId: number;
  plannedDelayMs: number;
  scheduledAt: number;
  targetMsgId?: string;
  timer: ReturnType<typeof setTimeout>;
}

export type ProactiveOutcome = 'fired' | 'canceled_by_human' | 'aborted_by_recall' | 'shadow_logged';

export interface ProactiveQueueCallbacks {
  getCurrentGenerationId: (bucketKey: string) => number;
  onFire: (job: PendingProactiveJob) => void | Promise<void>;
  onOutcome?: (job: PendingProactiveJob, outcome: ProactiveOutcome, actualWaitMs: number) => void;
}

/**
 * Pending Proactive Observation Queue (20–45s observation window).
 * Immediately cancels any queued proactive response when a real human speaks or recalls a message.
 */
export class ProactiveObservationQueue {
  private readonly pending = new Map<string, PendingProactiveJob>();
  private readonly callbacks: ProactiveQueueCallbacks;

  constructor(callbacks: ProactiveQueueCallbacks) {
    this.callbacks = callbacks;
  }

  schedule(params: {
    bucketKey: string;
    groupId: string;
    batchId: string;
    traceId: string;
    capturedGenerationId: number;
    delayMs: number;
    targetMsgId?: string;
    shadowMode?: boolean;
  }): void {
    // Replace any older pending proactive task on the same bucket
    this.cancel(params.bucketKey, 'canceled_by_human');

    const scheduledAt = Date.now();
    const job: PendingProactiveJob = {
      bucketKey: params.bucketKey,
      groupId: params.groupId,
      batchId: params.batchId,
      traceId: params.traceId,
      capturedGenerationId: params.capturedGenerationId,
      plannedDelayMs: params.delayMs,
      scheduledAt,
      targetMsgId: params.targetMsgId,
      timer: setTimeout(() => {
        this.pending.delete(params.bucketKey);
        const actualWaitMs = Date.now() - scheduledAt;
        const latestGen = this.callbacks.getCurrentGenerationId(params.bucketKey);
        if (latestGen !== params.capturedGenerationId) {
          this.callbacks.onOutcome?.(job, 'canceled_by_human', actualWaitMs);
          return;
        }
        if (params.shadowMode) {
          this.callbacks.onOutcome?.(job, 'shadow_logged', actualWaitMs);
          return;
        }
        this.callbacks.onOutcome?.(job, 'fired', actualWaitMs);
        void this.callbacks.onFire(job);
      }, params.delayMs)
    };

    this.pending.set(params.bucketKey, job);
  }

  cancel(bucketKey: string, reason: 'canceled_by_human' | 'aborted_by_recall'): boolean {
    const job = this.pending.get(bucketKey);
    if (!job) return false;
    clearTimeout(job.timer);
    this.pending.delete(bucketKey);
    this.callbacks.onOutcome?.(job, reason, Date.now() - job.scheduledAt);
    return true;
  }

  hasPending(bucketKey: string): boolean {
    return this.pending.has(bucketKey);
  }

  clearAll(): void {
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
    }
    this.pending.clear();
  }
}
