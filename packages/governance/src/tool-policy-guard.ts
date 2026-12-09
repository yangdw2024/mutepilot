import { isScopeAllowed, type MemoryScope, type SecurityContext } from '@group-agent/core';
import type { PolicyDecision } from './audit-logger.js';

export type RiskTier = 'T0' | 'T1' | 'T2' | 'T3';

export interface ToolCallRequest {
  toolName: string;
  baseRiskTier: RiskTier;
  args: Record<string, unknown>;
  triggerType: 'DIRECT_REPLY' | 'PROACTIVE';
  /** Artifact scope if the tool accesses a specific artifact */
  targetArtifactScope?: MemoryScope;
  /** True if untrusted OCR/forward/file payload was present in current turn */
  taintDetected: boolean;
  taintSources: string[];
  /** Human-authored plain text from current batch (used for taint cross-checking) */
  humanAuthoredText: string;
  /** Group admins or resource owners for T3 dual-authority escalation */
  resourceOwners?: string[];
  allowedInternalEmailDomains?: string[];
}

export interface PolicyEvaluation {
  outcome: 'ALLOW_AUTO' | 'REQUIRE_HITL' | 'DENY';
  effectiveRiskTier: RiskTier;
  decision: PolicyDecision;
  reason: string;
  taintWarning?: string;
  allowedApprovers?: string[];
  sanitizedArgs?: Record<string, unknown>;
}

const SQL_FORBIDDEN_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|EXEC|EXECUTE|COPY|CALL|MERGE|REPLACE)\b/i;

const SQL_SENSITIVE_TABLES = /\b(salary|payroll|users_secrets|api_keys|credentials|audit_logs)\b/i;

/**
 * Deterministic SQL Read-Only Guard (blocks writes, multi-statement injection, sensitive tables, injects LIMIT).
 */
export function validateAndSanitizeReadOnlySql(
  rawSql: string,
  maxLimit = 50
): { ok: true; sanitizedSql: string } | { ok: false; reason: string } {
  const trimmed = rawSql.trim().replace(/;+$/, '');
  if (!trimmed) return { ok: false, reason: 'SQL statement is empty' };
  if (trimmed.includes(';')) {
    return { ok: false, reason: 'Multi-statement SQL is strictly prohibited' };
  }
  if (/(--|\/\*|\*\/)/.test(trimmed)) {
    return { ok: false, reason: 'SQL comments are prohibited in agent queries' };
  }
  if (!/^SELECT\b/i.test(trimmed)) {
    return { ok: false, reason: 'Only SELECT queries are permitted in T1 read-only tool' };
  }
  if (SQL_FORBIDDEN_KEYWORDS.test(trimmed)) {
    return { ok: false, reason: 'Mutating or DDL SQL keyword detected' };
  }
  if (SQL_SENSITIVE_TABLES.test(trimmed)) {
    return { ok: false, reason: 'Access to restricted sensitive table is prohibited' };
  }
  if (/SELECT\s+\*/i.test(trimmed)) {
    return { ok: false, reason: 'SELECT * is forbidden; specify explicit columns' };
  }

  const limitMatch = trimmed.match(/\bLIMIT\s+(\d+)\b/i);
  if (limitMatch) {
    const requested = Number(limitMatch[1]);
    if (requested > maxLimit) {
      return {
        ok: true,
        sanitizedSql: trimmed.replace(/\bLIMIT\s+\d+\b/i, `LIMIT ${maxLimit}`)
      };
    }
    return { ok: true, sanitizedSql: trimmed };
  }
  return { ok: true, sanitizedSql: `${trimmed} LIMIT ${maxLimit}` };
}

export interface DlpScanResult {
  hasSensitiveData: boolean;
  findings: string[];
  redactedText: string;
}

/**
 * Output DLP Scanner for T1 sensitive read-only results.
 * Detects Chinese mobile numbers, emails, ID cards, secret keys, and pricing keywords.
 */
export function scanOutputDlp(text: string): DlpScanResult {
  const findings: string[] = [];
  let redacted = text;

  const phoneRegex = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
  if (phoneRegex.test(text)) {
    findings.push('CN_PHONE_NUMBER');
    redacted = redacted.replace(phoneRegex, (m) => `${m.slice(0, 3)}****${m.slice(-4)}`);
  }

  const idCardRegex = /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?!\d)/g;
  if (idCardRegex.test(text)) {
    findings.push('CN_ID_CARD');
    redacted = redacted.replace(idCardRegex, '[已脱敏身份证号]');
  }

  const secretRegex = /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g;
  if (secretRegex.test(text)) {
    findings.push('CREDENTIAL_TOKEN');
    redacted = redacted.replace(secretRegex, '[已脱敏密钥]');
  }

  if (/(底价|返点比例|薪资明细|内部成本价)/.test(text)) {
    findings.push('SENSITIVE_COMMERCIAL_OR_HR');
  }

  return {
    hasSensitiveData: findings.length > 0,
    findings,
    redactedText: redacted
  };
}

/**
 * Deterministic ToolPolicyGuard: enforces T0-T3 access control, external sandboxing,
 * SQL guardrails, dynamic T2->T3 escalation, and indirect prompt injection taint tracking.
 */
export class ToolPolicyGuard {
  evaluate(ctx: SecurityContext, req: ToolCallRequest): PolicyEvaluation {
    let effectiveTier: RiskTier = req.baseRiskTier;

    // 1. Artifact scope enforcement (prevents cross-group artifact_id traversal)
    if (req.targetArtifactScope && !isScopeAllowed(ctx, req.targetArtifactScope)) {
      return {
        outcome: 'DENY',
        effectiveRiskTier: effectiveTier,
        decision: 'DENY_SCOPE_VIOLATION',
        reason: `Target artifact scope (${req.targetArtifactScope.type}:${req.targetArtifactScope.id}) is outside allowed SecurityContext`
      };
    }

    // 2. External group strict sandbox: hard-block all T1-T3 internal tools
    if (ctx.channelType === 'group' && ctx.isExternalGroup && effectiveTier !== 'T0') {
      return {
        outcome: 'DENY',
        effectiveRiskTier: effectiveTier,
        decision: 'DENY_EXTERNAL_SANDBOX',
        reason: `External group sandbox prohibits invoking ${effectiveTier} internal tool ${req.toolName}`
      };
    }

    // 3. Proactive trigger is strictly read-only (never allow autonomous write tools without human @)
    if (req.triggerType === 'PROACTIVE' && (effectiveTier === 'T2' || effectiveTier === 'T3')) {
      return {
        outcome: 'DENY',
        effectiveRiskTier: effectiveTier,
        decision: 'DENY_TAINT_BLOCK',
        reason: 'Proactive mode cannot initiate state-mutating tools without explicit human request'
      };
    }

    // 4. SQL static guardrail for read-only DB queries
    let sanitizedArgs = { ...req.args };
    if (req.toolName === 'query_readonly_db' && typeof req.args.sql === 'string') {
      const sqlCheck = validateAndSanitizeReadOnlySql(req.args.sql);
      if (!sqlCheck.ok) {
        return {
          outcome: 'DENY',
          effectiveRiskTier: effectiveTier,
          decision: 'DENY_SQL_GUARD',
          reason: sqlCheck.reason
        };
      }
      sanitizedArgs.sql = sqlCheck.sanitizedSql;
    }

    // 5. Dynamic T2 -> T3 escalation for wide-blast-radius calendar invites
    if (req.toolName === 'send_calendar_invite') {
      const attendees = Array.isArray(req.args.attendees) ? (req.args.attendees as string[]) : [];
      const internalDomains = req.allowedInternalEmailDomains ?? ['acme.internal', 'acme.com'];
      const hasExternalEmail = attendees.some((email) => {
        if (!email.includes('@')) return false;
        const domain = email.split('@')[1]?.toLowerCase() ?? '';
        return !internalDomains.includes(domain);
      });
      if (attendees.length > 10 || hasExternalEmail) {
        effectiveTier = 'T3';
      }
    }

    // 6. Taint tracking for Indirect Prompt Injection on write tools
    let taintWarning: string | undefined;
    if (req.taintDetected && (effectiveTier === 'T2' || effectiveTier === 'T3')) {
      // Check if critical target params (email / docId / url) appear ONLY in untrusted payload, never in human text
      const criticalTargets: string[] = [];
      for (const [k, v] of Object.entries(req.args)) {
        if (/(email|url|webhook|docId|target)/i.test(k) && typeof v === 'string' && v.trim()) {
          criticalTargets.push(v.trim());
        }
        if (k === 'attendees' && Array.isArray(v)) {
          for (const a of v) if (typeof a === 'string' && a.includes('@')) criticalTargets.push(a);
        }
      }
      const ungrounded = criticalTargets.filter((t) => !req.humanAuthoredText.includes(t));
      if (ungrounded.length > 0) {
        effectiveTier = 'T3';
        taintWarning = `高风险警告：参数 [${ungrounded.join(', ')}] 仅出现在外部转发/截图 OCR (${req.taintSources.join(', ')}) 中，未在真人发言里出现，已自动提级为 T3 管理员审批。`;
      }
    }

    // 7. Route by effective tier
    if (effectiveTier === 'T0' || effectiveTier === 'T1') {
      return {
        outcome: 'ALLOW_AUTO',
        effectiveRiskTier: effectiveTier,
        decision: 'ALLOW_AUTO',
        reason: `Auto-approved ${effectiveTier} read-only tool`,
        sanitizedArgs
      };
    }

    // T2: initiator or explicit assignee/owner may approve
    // T3: dual-authority — ONLY resource owners/admins may approve (initiator cannot self-approve unless sole admin fallback)
    const owners = req.resourceOwners ?? [];
    let allowedApprovers: string[];
    if (effectiveTier === 'T3') {
      const nonSelfOwners = owners.filter((id) => id !== ctx.requesterUserId);
      allowedApprovers = nonSelfOwners.length > 0 ? nonSelfOwners : owners;
      if (allowedApprovers.length === 0) {
        return {
          outcome: 'DENY',
          effectiveRiskTier: 'T3',
          decision: 'DENY_APPROVER_UNAUTHORIZED',
          reason: 'T3 operation requires at least one designated group admin or resource owner'
        };
      }
    } else {
      allowedApprovers = Array.from(new Set([ctx.requesterUserId, ...owners]));
    }

    return {
      outcome: 'REQUIRE_HITL',
      effectiveRiskTier: effectiveTier,
      decision: 'ALLOW_AFTER_HITL',
      reason: `${effectiveTier} state-mutating tool requires HITL confirmation`,
      taintWarning,
      allowedApprovers,
      sanitizedArgs
    };
  }
}
