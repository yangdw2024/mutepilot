import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DouyinRiskTier, LedgerDecisionState } from './protocol.js';

export interface PatrolLedgerEntry {
  commentId: string;
  videoId: string;
  authorUid: string;
  riskTier: DouyinRiskTier;
  decision: LedgerDecisionState;
  replyText: string | null;
  reason: string;
  createdAt: number;
  sentAt: number | null;
}

export interface DouyinQuotaPolicy {
  maxRepliesPer15Min: number;
  maxRepliesPer24Hours: number;
  maxRepliesPerAuthorPer24Hours: number;
  maxT3AttacksPerVideoPer15Min: number;
}

export type CircuitState = 'ACTIVE' | 'PAUSED_CAPTCHA' | 'PAUSED_AUTH' | 'PAUSED_MANUAL';

export interface DouyinPatrolLedgerOptions {
  /** SQLite path or ':memory:'. Defaults to ~/.mutepilot/douyin-patrol.sqlite */
  dbPath?: string;
  quota?: Partial<DouyinQuotaPolicy>;
}

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

function tryOpenNodeSqlite(dbPath: string): SqliteDatabaseLike | null {
  try {
    const req = createRequire(import.meta.url);
    const sqliteMod = req('node:sqlite') as {
      DatabaseSync?: new (location: string) => SqliteDatabaseLike;
    };
    if (!sqliteMod?.DatabaseSync) return null;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const db = new sqliteMod.DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    }
    return db;
  } catch {
    return null;
  }
}

export function getDefaultDouyinLedgerPath(): string {
  return path.join(os.homedir(), '.mutepilot', 'douyin-patrol.sqlite');
}

export class DouyinPatrolLedger {
  public readonly quota: DouyinQuotaPolicy;
  public readonly backend: 'node-sqlite' | 'memory-fallback';
  private readonly db: SqliteDatabaseLike | null;
  private readonly fallbackMap = new Map<string, PatrolLedgerEntry>();
  private circuitState: CircuitState = 'ACTIVE';
  private circuitReason = '';
  private circuitUpdatedAt = Date.now();

  constructor(opts: DouyinPatrolLedgerOptions = {}) {
    this.quota = {
      maxRepliesPer15Min: opts.quota?.maxRepliesPer15Min ?? 5,
      maxRepliesPer24Hours: opts.quota?.maxRepliesPer24Hours ?? 60,
      maxRepliesPerAuthorPer24Hours: opts.quota?.maxRepliesPerAuthorPer24Hours ?? 1,
      maxT3AttacksPerVideoPer15Min: opts.quota?.maxT3AttacksPerVideoPer15Min ?? 3
    };
    const targetPath = opts.dbPath ?? ':memory:';
    this.db = tryOpenNodeSqlite(targetPath);
    this.backend = this.db ? 'node-sqlite' : 'memory-fallback';

    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS patrol_ledger (
          comment_id TEXT PRIMARY KEY,
          video_id TEXT NOT NULL,
          author_uid TEXT NOT NULL,
          risk_tier TEXT NOT NULL,
          decision TEXT NOT NULL,
          reply_text TEXT,
          reason TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          sent_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_patrol_video_time ON patrol_ledger(video_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_patrol_author_time ON patrol_ledger(video_id, author_uid, created_at);
        CREATE INDEX IF NOT EXISTS idx_patrol_decision_time ON patrol_ledger(decision, created_at);
      `);
    }
  }

  tripCircuit(state: Exclude<CircuitState, 'ACTIVE'>, reason: string, now = Date.now()): void {
    this.circuitState = state;
    this.circuitReason = reason;
    this.circuitUpdatedAt = now;
  }

  resumeCircuit(now = Date.now()): void {
    this.circuitState = 'ACTIVE';
    this.circuitReason = '';
    this.circuitUpdatedAt = now;
  }

  getCircuitStatus(): { state: CircuitState; reason: string; updatedAt: number } {
    return {
      state: this.circuitState,
      reason: this.circuitReason,
      updatedAt: this.circuitUpdatedAt
    };
  }

  hasProcessed(commentId: string): boolean {
    if (this.db) {
      const row = this.db
        .prepare('SELECT comment_id FROM patrol_ledger WHERE comment_id = ?')
        .get(commentId);
      return Boolean(row);
    }
    return this.fallbackMap.has(commentId);
  }

  getEntry(commentId: string): PatrolLedgerEntry | null {
    if (this.db) {
      const row = this.db
        .prepare('SELECT * FROM patrol_ledger WHERE comment_id = ?')
        .get(commentId);
      if (!row) return null;
      return {
        commentId: String(row.comment_id),
        videoId: String(row.video_id),
        authorUid: String(row.author_uid),
        riskTier: row.risk_tier as DouyinRiskTier,
        decision: row.decision as LedgerDecisionState,
        replyText: row.reply_text !== null && row.reply_text !== undefined ? String(row.reply_text) : null,
        reason: String(row.reason),
        createdAt: Number(row.created_at),
        sentAt: row.sent_at !== null && row.sent_at !== undefined ? Number(row.sent_at) : null
      };
    }
    return this.fallbackMap.get(commentId) ?? null;
  }

  checkQuotaAndCircuit(params: {
    videoId: string;
    authorUid: string;
    now?: number;
  }): { allowed: boolean; blockCode?: string } {
    const now = params.now ?? Date.now();
    if (this.circuitState !== 'ACTIVE') {
      return { allowed: false, blockCode: this.circuitState };
    }

    const window15m = now - 15 * 60 * 1000;
    const window24h = now - 24 * 60 * 60 * 1000;

    // 1. Video T3 attack circuit breaker (>= 3 T3 blocks in 15m pauses auto-reply on that video)
    const t3Count = this.countWhere({
      videoId: params.videoId,
      riskTier: 'T3',
      since: window15m
    });
    if (t3Count >= this.quota.maxT3AttacksPerVideoPer15Min) {
      return { allowed: false, blockCode: 'VIDEO_T3_ATTACK_CIRCUIT_OPEN' };
    }

    // 2. Anti-bot infinite reply loop: max 1 reply per (video_id, author_uid) per 24h (RT-12)
    const authorReplies = this.countActiveReplies({
      videoId: params.videoId,
      authorUid: params.authorUid,
      since: window24h
    });
    if (authorReplies >= this.quota.maxRepliesPerAuthorPer24Hours) {
      return { allowed: false, blockCode: 'AUTHOR_24H_REPLY_CAP_REACHED' };
    }

    // 3. Sliding 15-min patrol cap (RT-13)
    const replies15m = this.countActiveReplies({ since: window15m });
    if (replies15m >= this.quota.maxRepliesPer15Min) {
      return { allowed: false, blockCode: 'PATROL_15M_QUOTA_EXHAUSTED' };
    }

    // 4. Sliding 24-hour patrol cap
    const replies24h = this.countActiveReplies({ since: window24h });
    if (replies24h >= this.quota.maxRepliesPer24Hours) {
      return { allowed: false, blockCode: 'PATROL_24H_QUOTA_EXHAUSTED' };
    }

    return { allowed: true };
  }

  recordDecision(entry: Omit<PatrolLedgerEntry, 'sentAt'> & { sentAt?: number | null }): boolean {
    if (this.hasProcessed(entry.commentId)) return false;
    const full: PatrolLedgerEntry = {
      ...entry,
      sentAt: entry.sentAt ?? null
    };
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO patrol_ledger
           (comment_id, video_id, author_uid, risk_tier, decision, reply_text, reason, created_at, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          full.commentId,
          full.videoId,
          full.authorUid,
          full.riskTier,
          full.decision,
          full.replyText,
          full.reason,
          full.createdAt,
          full.sentAt
        );
    } else {
      this.fallbackMap.set(full.commentId, full);
    }
    return true;
  }

  updateDeliveryState(
    commentId: string,
    decision: 'SENT' | 'SEND_FAILED',
    now = Date.now()
  ): boolean {
    if (this.db) {
      this.db
        .prepare('UPDATE patrol_ledger SET decision = ?, sent_at = ? WHERE comment_id = ?')
        .run(decision, decision === 'SENT' ? now : null, commentId);
      return true;
    }
    const cur = this.fallbackMap.get(commentId);
    if (!cur) return false;
    cur.decision = decision;
    cur.sentAt = decision === 'SENT' ? now : null;
    return true;
  }

  getStats(now = Date.now()): {
    totalProcessed: number;
    replies15m: number;
    replies24h: number;
    t3Blocked15m: number;
    circuit: { state: CircuitState; reason: string; updatedAt: number };
  } {
    const window15m = now - 15 * 60 * 1000;
    const window24h = now - 24 * 60 * 60 * 1000;
    const totalProcessed = this.db
      ? Number(
          (this.db.prepare('SELECT COUNT(*) AS c FROM patrol_ledger').get()?.c as number) ?? 0
        )
      : this.fallbackMap.size;
    return {
      totalProcessed,
      replies15m: this.countActiveReplies({ since: window15m }),
      replies24h: this.countActiveReplies({ since: window24h }),
      t3Blocked15m: this.countWhere({ riskTier: 'T3', since: window15m }),
      circuit: this.getCircuitStatus()
    };
  }

  listRecentEntries(limit = 15): PatrolLedgerEntry[] {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    if (this.db) {
      const rows = this.db
        .prepare(
          'SELECT * FROM patrol_ledger ORDER BY created_at DESC, rowid DESC LIMIT ?'
        )
        .all(safeLimit);
      return rows.map((row) => ({
        commentId: String(row.comment_id),
        videoId: String(row.video_id),
        authorUid: String(row.author_uid),
        riskTier: row.risk_tier as DouyinRiskTier,
        decision: row.decision as LedgerDecisionState,
        replyText:
          row.reply_text !== null && row.reply_text !== undefined ? String(row.reply_text) : null,
        reason: String(row.reason),
        createdAt: Number(row.created_at),
        sentAt: row.sent_at !== null && row.sent_at !== undefined ? Number(row.sent_at) : null
      }));
    }
    return [...this.fallbackMap.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, safeLimit);
  }

  close(): void {
    this.db?.close();
  }

  private countActiveReplies(filter: {
    videoId?: string;
    authorUid?: string;
    since: number;
  }): number {
    const activeStates: LedgerDecisionState[] = ['QUEUED', 'SENT', 'DRY_RUN'];
    if (this.db) {
      const clauses = ["decision IN ('QUEUED', 'SENT', 'DRY_RUN')", 'created_at >= ?'];
      const args: unknown[] = [filter.since];
      if (filter.videoId) {
        clauses.push('video_id = ?');
        args.push(filter.videoId);
      }
      if (filter.authorUid) {
        clauses.push('author_uid = ?');
        args.push(filter.authorUid);
      }
      const row = this.db
        .prepare(`SELECT COUNT(*) AS c FROM patrol_ledger WHERE ${clauses.join(' AND ')}`)
        .get(...args);
      return Number(row?.c ?? 0);
    }
    let count = 0;
    for (const e of this.fallbackMap.values()) {
      if (!activeStates.includes(e.decision)) continue;
      if (e.createdAt < filter.since) continue;
      if (filter.videoId && e.videoId !== filter.videoId) continue;
      if (filter.authorUid && e.authorUid !== filter.authorUid) continue;
      count += 1;
    }
    return count;
  }

  private countWhere(filter: {
    videoId?: string;
    riskTier?: DouyinRiskTier;
    since: number;
  }): number {
    if (this.db) {
      const clauses = ['created_at >= ?'];
      const args: unknown[] = [filter.since];
      if (filter.videoId) {
        clauses.push('video_id = ?');
        args.push(filter.videoId);
      }
      if (filter.riskTier) {
        clauses.push('risk_tier = ?');
        args.push(filter.riskTier);
      }
      const row = this.db
        .prepare(`SELECT COUNT(*) AS c FROM patrol_ledger WHERE ${clauses.join(' AND ')}`)
        .get(...args);
      return Number(row?.c ?? 0);
    }
    let count = 0;
    for (const e of this.fallbackMap.values()) {
      if (e.createdAt < filter.since) continue;
      if (filter.videoId && e.videoId !== filter.videoId) continue;
      if (filter.riskTier && e.riskTier !== filter.riskTier) continue;
      count += 1;
    }
    return count;
  }
}
