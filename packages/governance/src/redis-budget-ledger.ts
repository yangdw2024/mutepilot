import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import {
  calcUsageMicroUsd,
  GroupBudgetLedger,
  type BudgetPolicy,
  type BudgetStage,
  type CircuitLevel,
  type GroupBudgetSnapshot,
  type IBudgetLedger,
  type Reservation,
  type TokenUsage
} from './budget-ledger.js';

export interface RedisClientLike {
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, string>>;
  get(key: string): Promise<string | null>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

const DEFAULT_REDIS_POLICY: BudgetPolicy = {
  dailyLimitMicroUsd: 2_000_000,
  burst5mLimitMicroUsd: 800_000,
  reservationTtlMs: 120_000
};

const LUA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lua');
const RESERVE_LUA_SCRIPT = fs.readFileSync(path.join(LUA_DIR, 'reserve.lua'), 'utf8');
const SETTLE_LUA_SCRIPT = fs.readFileSync(path.join(LUA_DIR, 'settle.lua'), 'utf8');

export function getBudgetLuaScripts(): { reserveLua: string; settleLua: string } {
  return { reserveLua: RESERVE_LUA_SCRIPT, settleLua: SETTLE_LUA_SCRIPT };
}

/**
 * Production Redis Atomic Reserve & Settle Progressive Circuit Breaker.
 * Executes packages/governance/lua/reserve.lua and lua/settle.lua atomically on Redis
 * using integer micro-USD arithmetic so concurrent group requests can never breach budget caps.
 */
export class RedisLuaBudgetLedger implements IBudgetLedger {
  private readonly redis: RedisClientLike;
  private readonly defaultPolicy: BudgetPolicy;
  private readonly policies = new Map<string, BudgetPolicy>();
  private readonly keyPrefix: string;
  private readonly ownsClient: boolean;

  constructor(opts: {
    redis: RedisClientLike;
    defaultPolicy?: Partial<BudgetPolicy>;
    keyPrefix?: string;
    ownsClient?: boolean;
  }) {
    this.redis = opts.redis;
    this.defaultPolicy = { ...DEFAULT_REDIS_POLICY, ...opts.defaultPolicy };
    this.keyPrefix = opts.keyPrefix ?? 'group_agent:budget';
    this.ownsClient = opts.ownsClient ?? false;
  }

  setGroupPolicy(tenantId: string, groupId: string, policy: Partial<BudgetPolicy>): void {
    this.policies.set(tenantId + ':' + groupId, { ...this.defaultPolicy, ...policy });
  }

  private getPolicy(tenantId: string, groupId: string): BudgetPolicy {
    return this.policies.get(tenantId + ':' + groupId) ?? this.defaultPolicy;
  }

  private makeKeys(tenantId: string, groupId: string, now: number, reservationId?: string) {
    const dayStr = new Date(now).toISOString().slice(0, 10);
    const dailyKey = `${this.keyPrefix}:${tenantId}:${groupId}:daily:${dayStr}`;
    const burstKey = `${this.keyPrefix}:${tenantId}:${groupId}:burst5m`;
    const resKey = reservationId ? `${this.keyPrefix}:res:${reservationId}` : '';
    return { dailyKey, burstKey, resKey };
  }

  async getSnapshot(tenantId: string, groupId: string, now = Date.now()): Promise<GroupBudgetSnapshot> {
    const policy = this.getPolicy(tenantId, groupId);
    const { dailyKey, burstKey } = this.makeKeys(tenantId, groupId, now);

    const [dailyHash, burstRaw] = await Promise.all([
      this.redis.hgetall(dailyKey),
      this.redis.get(burstKey)
    ]);

    const spentMicroUsd = Number(dailyHash?.spent ?? '0') || 0;
    const reservedMicroUsd = Math.max(0, Number(dailyHash?.reserved ?? '0') || 0);
    const burst5mMicroUsd = Math.max(0, Number(burstRaw ?? '0') || 0);
    const totalUsed = spentMicroUsd + reservedMicroUsd;
    const ratio = policy.dailyLimitMicroUsd > 0 ? totalUsed / policy.dailyLimitMicroUsd : 1;

    let circuitLevel: CircuitLevel = 'GREEN';
    if (totalUsed >= policy.dailyLimitMicroUsd || burst5mMicroUsd >= policy.burst5mLimitMicroUsd) {
      circuitLevel = 'RED';
    } else if (ratio >= 0.9) {
      circuitLevel = 'ORANGE';
    } else if (ratio >= 0.7) {
      circuitLevel = 'YELLOW';
    }

    return {
      tenantId,
      groupId,
      spentMicroUsd,
      reservedMicroUsd,
      burst5mMicroUsd,
      dailyLimitMicroUsd: policy.dailyLimitMicroUsd,
      burst5mLimitMicroUsd: policy.burst5mLimitMicroUsd,
      circuitLevel,
      utilizationRatio: Number(ratio.toFixed(4))
    };
  }

  async reserve(
    tenantId: string,
    groupId: string,
    stage: BudgetStage,
    estimatedMaxMicroUsd: number,
    now = Date.now()
  ): Promise<{ allowed: boolean; level: CircuitLevel; reservation?: Reservation }> {
    const policy = this.getPolicy(tenantId, groupId);
    const reservationId = 'res_' + crypto.randomUUID().slice(0, 12);
    const { dailyKey, burstKey, resKey } = this.makeKeys(tenantId, groupId, now, reservationId);

    const raw = (await this.redis.eval(
      RESERVE_LUA_SCRIPT,
      3,
      dailyKey,
      burstKey,
      resKey,
      stage,
      Math.max(0, Math.ceil(estimatedMaxMicroUsd)),
      policy.dailyLimitMicroUsd,
      policy.burst5mLimitMicroUsd,
      reservationId,
      90_000
    )) as [number | string, string, string];

    const allowed = Number(raw?.[0] ?? 0) === 1;
    const level = (raw?.[1] ?? 'RED') as CircuitLevel;

    if (!allowed) {
      return { allowed: false, level };
    }

    return {
      allowed: true,
      level,
      reservation: {
        reservationId,
        tenantId,
        groupId,
        stage,
        reservedMicroUsd: Math.max(0, Math.ceil(estimatedMaxMicroUsd)),
        circuitLevel: level,
        createdAt: now,
        settled: false
      }
    };
  }

  async settle(
    reservation: Reservation,
    actualUsage?: TokenUsage | { actualMicroUsd: number },
    now = Date.now()
  ): Promise<{ settled: boolean; actualMicroUsd: number; refundedMicroUsd: number }> {
    const actualMicroUsd = !actualUsage
      ? 0
      : 'actualMicroUsd' in actualUsage
        ? Math.max(0, Math.ceil(actualUsage.actualMicroUsd))
        : calcUsageMicroUsd(actualUsage);

    const { dailyKey, burstKey, resKey } = this.makeKeys(
      reservation.tenantId,
      reservation.groupId,
      reservation.createdAt || now,
      reservation.reservationId
    );

    const raw = (await this.redis.eval(
      SETTLE_LUA_SCRIPT,
      3,
      dailyKey,
      burstKey,
      resKey,
      actualMicroUsd
    )) as [number | string, string];

    const ok = Number(raw?.[0] ?? 0) === 1;
    if (!ok) {
      return { settled: false, actualMicroUsd: 0, refundedMicroUsd: 0 };
    }

    reservation.settled = true;
    return {
      settled: true,
      actualMicroUsd,
      refundedMicroUsd: Math.max(0, reservation.reservedMicroUsd - actualMicroUsd)
    };
  }

  async sweepExpiredReservations(): Promise<number> {
    // Orphan reservation keys auto-expire in Redis via EXPIRE KEYS[3] 120 in reserve.lua
    return 0;
  }

  async close(): Promise<void> {
    if (this.ownsClient) {
      if (this.redis.quit) await this.redis.quit();
      else this.redis.disconnect?.();
    }
  }
}

export function createBudgetLedgerFromEnv(opts?: {
  redisUrl?: string;
  redis?: RedisClientLike;
  defaultPolicy?: Partial<BudgetPolicy>;
}): { mode: 'redis' | 'memory'; ledger: IBudgetLedger } {
  const url = (opts?.redisUrl ?? process.env.REDIS_URL ?? '').trim();
  if (opts?.redis) {
    return {
      mode: 'redis',
      ledger: new RedisLuaBudgetLedger({
        redis: opts.redis,
        defaultPolicy: opts.defaultPolicy,
        ownsClient: false
      })
    };
  }
  if (url) {
    const client = new Redis(url, { maxRetriesPerRequest: 3 });
    return {
      mode: 'redis',
      ledger: new RedisLuaBudgetLedger({
        redis: client as unknown as RedisClientLike,
        defaultPolicy: opts?.defaultPolicy,
        ownsClient: true
      })
    };
  }
  return { mode: 'memory', ledger: new GroupBudgetLedger(opts?.defaultPolicy) };
}
