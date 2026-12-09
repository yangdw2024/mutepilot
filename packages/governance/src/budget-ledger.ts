import crypto from 'node:crypto';

export type CircuitLevel = 'GREEN' | 'YELLOW' | 'ORANGE' | 'RED';
export type BudgetStage = 'L1' | 'OCR' | 'RECONCILE' | 'MAIN_AGENT';

export interface BudgetPolicy {
  dailyLimitMicroUsd: number;      // e.g. $2.00 = 2_000_000
  burst5mLimitMicroUsd: number;    // e.g. $0.80 = 800_000
  reservationTtlMs: number;        // e.g. 120_000
}

export interface Reservation {
  reservationId: string;
  tenantId: string;
  groupId: string;
  stage: BudgetStage;
  reservedMicroUsd: number;
  circuitLevel: CircuitLevel;
  createdAt: number;
  settled: boolean;
}

export interface TokenUsage {
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface GroupBudgetSnapshot {
  tenantId: string;
  groupId: string;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  burst5mMicroUsd: number;
  dailyLimitMicroUsd: number;
  burst5mLimitMicroUsd: number;
  circuitLevel: CircuitLevel;
  utilizationRatio: number;
}

const DEFAULT_POLICY: BudgetPolicy = {
  dailyLimitMicroUsd: 2_000_000,   // $2.00/day
  burst5mLimitMicroUsd: 800_000,   // $0.80/5min
  reservationTtlMs: 120_000
};

/** Micro-USD per 1M tokens (conservative default pricing table) */
const MODEL_PRICE_PER_1M: Record<string, { input: number; cached: number; output: number }> = {
  'gpt-4o-mini': { input: 150_000, cached: 75_000, output: 600_000 },
  'gpt-4o': { input: 2_500_000, cached: 1_250_000, output: 10_000_000 },
  'local-heuristic': { input: 1_000, cached: 200, output: 2_000 }
};

export function calcUsageMicroUsd(usage: TokenUsage): number {
  const price = MODEL_PRICE_PER_1M[usage.model] ?? MODEL_PRICE_PER_1M['gpt-4o-mini']!;
  const uncachedIn = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const cost =
    (uncachedIn * price.input +
      usage.cachedInputTokens * price.cached +
      usage.outputTokens * price.output) /
    1_000_000;
  return Math.ceil(cost);
}

interface GroupLedgerBucket {
  dayKey: string;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  burstEvents: Array<{ at: number; microUsd: number }>;
}

/**
 * Atomic Reserve & Settle Progressive Circuit Breaker Ledger.
 * Mirrors packages/governance/lua/reserve.lua & settle.lua exactly for zero-dependency local/CI runs.
 */
export type BudgetMaybePromise<T> = T | Promise<T>;

export interface IBudgetLedger {
  setGroupPolicy(tenantId: string, groupId: string, policy: Partial<BudgetPolicy>): void;
  getSnapshot(tenantId: string, groupId: string, now?: number): BudgetMaybePromise<GroupBudgetSnapshot>;
  reserve(
    tenantId: string,
    groupId: string,
    stage: BudgetStage,
    estimatedMaxMicroUsd: number,
    now?: number
  ): BudgetMaybePromise<{ allowed: boolean; level: CircuitLevel; reservation?: Reservation }>;
  settle(
    reservation: Reservation,
    actualUsage?: TokenUsage | { actualMicroUsd: number },
    now?: number
  ): BudgetMaybePromise<{ settled: boolean; actualMicroUsd: number; refundedMicroUsd: number }>;
  sweepExpiredReservations(now?: number): BudgetMaybePromise<number>;
  close?(): Promise<void>;
}

export class GroupBudgetLedger implements IBudgetLedger {
  private readonly policies = new Map<string, BudgetPolicy>();
  private readonly buckets = new Map<string, GroupLedgerBucket>();
  private readonly reservations = new Map<string, Reservation>();
  private readonly defaultPolicy: BudgetPolicy;

  constructor(defaultPolicy: Partial<BudgetPolicy> = {}) {
    this.defaultPolicy = { ...DEFAULT_POLICY, ...defaultPolicy };
  }

  setGroupPolicy(tenantId: string, groupId: string, policy: Partial<BudgetPolicy>): void {
    this.policies.set(`${tenantId}:${groupId}`, { ...this.defaultPolicy, ...policy });
  }

  private getPolicy(tenantId: string, groupId: string): BudgetPolicy {
    return this.policies.get(`${tenantId}:${groupId}`) ?? this.defaultPolicy;
  }

  private getDayKey(now: number): string {
    return new Date(now).toISOString().slice(0, 10);
  }

  private getOrCreateBucket(tenantId: string, groupId: string, now: number): GroupLedgerBucket {
    const key = `${tenantId}:${groupId}`;
    const dayKey = this.getDayKey(now);
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.dayKey !== dayKey) {
      bucket = { dayKey, spentMicroUsd: 0, reservedMicroUsd: 0, burstEvents: [] };
      this.buckets.set(key, bucket);
    }
    // Prune burst events older than 5 minutes
    const cutoff = now - 300_000;
    bucket.burstEvents = bucket.burstEvents.filter((e) => e.at >= cutoff);
    return bucket;
  }

  sweepExpiredReservations(now = Date.now()): number {
    let swept = 0;
    for (const [id, res] of this.reservations.entries()) {
      const policy = this.getPolicy(res.tenantId, res.groupId);
      if (!res.settled && now - res.createdAt > policy.reservationTtlMs) {
        const bucket = this.getOrCreateBucket(res.tenantId, res.groupId, now);
        bucket.reservedMicroUsd = Math.max(0, bucket.reservedMicroUsd - res.reservedMicroUsd);
        res.settled = true;
        this.reservations.delete(id);
        swept++;
      }
    }
    return swept;
  }

  getSnapshot(tenantId: string, groupId: string, now = Date.now()): GroupBudgetSnapshot {
    this.sweepExpiredReservations(now);
    const policy = this.getPolicy(tenantId, groupId);
    const bucket = this.getOrCreateBucket(tenantId, groupId, now);
    const burst5m = bucket.burstEvents.reduce((acc, e) => acc + e.microUsd, 0);
    const totalUsed = bucket.spentMicroUsd + bucket.reservedMicroUsd;
    const ratio = policy.dailyLimitMicroUsd > 0 ? totalUsed / policy.dailyLimitMicroUsd : 1;

    let level: CircuitLevel = 'GREEN';
    if (totalUsed >= policy.dailyLimitMicroUsd || burst5m >= policy.burst5mLimitMicroUsd) {
      level = 'RED';
    } else if (ratio >= 0.9) {
      level = 'ORANGE';
    } else if (ratio >= 0.7) {
      level = 'YELLOW';
    }

    return {
      tenantId,
      groupId,
      spentMicroUsd: bucket.spentMicroUsd,
      reservedMicroUsd: bucket.reservedMicroUsd,
      burst5mMicroUsd: burst5m,
      dailyLimitMicroUsd: policy.dailyLimitMicroUsd,
      burst5mLimitMicroUsd: policy.burst5mLimitMicroUsd,
      circuitLevel: level,
      utilizationRatio: Number(ratio.toFixed(4))
    };
  }

  reserve(
    tenantId: string,
    groupId: string,
    stage: BudgetStage,
    estimatedMaxMicroUsd: number,
    now = Date.now()
  ): { allowed: boolean; level: CircuitLevel; reservation?: Reservation } {
    const snap = this.getSnapshot(tenantId, groupId, now);
    const policy = this.getPolicy(tenantId, groupId);
    let level = snap.circuitLevel;

    if (level === 'RED') {
      return { allowed: false, level: 'RED' };
    }
    if (level === 'ORANGE' && (stage === 'OCR' || stage === 'RECONCILE')) {
      return { allowed: false, level };
    }
    if (level === 'YELLOW' && stage === 'OCR') {
      return { allowed: false, level };
    }

    const projected = snap.spentMicroUsd + snap.reservedMicroUsd + estimatedMaxMicroUsd;
    if (projected > policy.dailyLimitMicroUsd && stage !== 'L1') {
      return { allowed: false, level: 'RED' };
    }

    const bucket = this.getOrCreateBucket(tenantId, groupId, now);
    bucket.reservedMicroUsd += estimatedMaxMicroUsd;
    bucket.burstEvents.push({ at: now, microUsd: estimatedMaxMicroUsd });

    const reservation: Reservation = {
      reservationId: `res_${crypto.randomUUID().slice(0, 12)}`,
      tenantId,
      groupId,
      stage,
      reservedMicroUsd: estimatedMaxMicroUsd,
      circuitLevel: level,
      createdAt: now,
      settled: false
    };
    this.reservations.set(reservation.reservationId, reservation);
    return { allowed: true, level, reservation };
  }

  settle(
    reservation: Reservation,
    actualUsage?: TokenUsage | { actualMicroUsd: number },
    now = Date.now()
  ): { settled: boolean; actualMicroUsd: number; refundedMicroUsd: number } {
    const stored = this.reservations.get(reservation.reservationId);
    if (!stored || stored.settled) {
      return { settled: false, actualMicroUsd: 0, refundedMicroUsd: 0 };
    }

    const actualMicroUsd = !actualUsage
      ? 0
      : 'actualMicroUsd' in actualUsage
        ? actualUsage.actualMicroUsd
        : calcUsageMicroUsd(actualUsage);

    const bucket = this.getOrCreateBucket(stored.tenantId, stored.groupId, now);
    bucket.reservedMicroUsd = Math.max(0, bucket.reservedMicroUsd - stored.reservedMicroUsd);
    bucket.spentMicroUsd += actualMicroUsd;

    const delta = actualMicroUsd - stored.reservedMicroUsd;
    if (delta !== 0) {
      bucket.burstEvents.push({ at: now, microUsd: delta });
    }

    stored.settled = true;
    return {
      settled: true,
      actualMicroUsd,
      refundedMicroUsd: Math.max(0, stored.reservedMicroUsd - actualMicroUsd)
    };
  }
}
