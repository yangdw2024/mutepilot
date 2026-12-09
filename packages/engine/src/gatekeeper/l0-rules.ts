import type { CanonicalMessage } from '@group-agent/core';

export interface L0Result {
  decision: 'IGNORE' | 'DIRECT_REPLY' | 'PASS_TO_L1';
  hitRule: string;
  targetMsgId?: string;
}

const SHORT_ACK_WHITELIST = new Set([
  '收到',
  '好的',
  '好',
  'ok',
  'okay',
  '+1',
  '1',
  '谢谢',
  '感谢',
  '辛苦',
  '辛苦了',
  '明白',
  '了解',
  '嗯',
  '嗯嗯',
  '哈哈',
  '哈哈哈',
  '哈哈哈哈',
  '👍',
  '👌'
]);

export interface ProactiveCooldownPolicy {
  minIntervalMs: number;    // default 10 minutes
  maxPerHour: number;       // default 3 per hour
}

export class ProactiveCooldownTracker {
  private readonly policy: ProactiveCooldownPolicy;
  private readonly timestampsByGroup = new Map<string, number[]>();
  private readonly backoffMultiplierByGroup = new Map<string, number>();

  constructor(policy: Partial<ProactiveCooldownPolicy> = {}) {
    this.policy = {
      minIntervalMs: policy.minIntervalMs ?? 10 * 60 * 1000,
      maxPerHour: policy.maxPerHour ?? 3
    };
  }

  canSpeakProactively(groupId: string, now = Date.now()): boolean {
    const history = this.pruneHour(groupId, now);
    if (history.length >= this.policy.maxPerHour) return false;
    const last = history[history.length - 1];
    const mult = this.backoffMultiplierByGroup.get(groupId) ?? 1;
    if (last !== undefined && now - last < this.policy.minIntervalMs * mult) {
      return false;
    }
    return true;
  }

  recordProactiveReply(groupId: string, now = Date.now()): void {
    const history = this.pruneHour(groupId, now);
    history.push(now);
    this.timestampsByGroup.set(groupId, history);
  }

  /** Called when a group yields consecutive negative feedback on proactive messages */
  penalizeGroup(groupId: string): number {
    const next = Math.min(8, (this.backoffMultiplierByGroup.get(groupId) ?? 1) * 2);
    this.backoffMultiplierByGroup.set(groupId, next);
    return next;
  }

  private pruneHour(groupId: string, now: number): number[] {
    const cutoff = now - 3600_000;
    const pruned = (this.timestampsByGroup.get(groupId) ?? []).filter((t) => t >= cutoff);
    this.timestampsByGroup.set(groupId, pruned);
    return pruned;
  }
}

/**
 * L0 Deterministic Zero-Token Rule Engine.
 * Eliminates bot-loops, pure stickers/short acks, and fast-paths explicit @Bot or slash commands.
 */
export function evaluateL0Rules(
  batch: CanonicalMessage[],
  opts: { botDisplayNames?: string[]; botUserId?: string } = {}
): L0Result {
  const botNames = opts.botDisplayNames ?? ['助手', 'Bot', 'AI助手'];
  const nonBotMsgs = batch.filter((m) => !m.sender.isBot);

  // 1. Hard drop if batch consists solely of bot messages (prevents infinite bot-to-bot loops)
  if (nonBotMsgs.length === 0) {
    return { decision: 'IGNORE', hitRule: 'l0_all_bot_messages' };
  }

  // 2. Hard drop if every message in batch was already recalled
  const activeMsgs = nonBotMsgs.filter((m) => m.status !== 'recalled');
  if (activeMsgs.length === 0) {
    return { decision: 'IGNORE', hitRule: 'l0_all_recalled' };
  }

  // 3. Hard fast-path: explicit @Bot mention, slash command, or reply to a HITL card
  for (let i = activeMsgs.length - 1; i >= 0; i--) {
    const m = activeMsgs[i]!;
    const plainTexts = m.blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
    const mentionsBot =
      m.mentions.some((x) => x === opts.botUserId || botNames.includes(x)) ||
      botNames.some((name) => plainTexts.includes(`@${name}`));
    const isSlashCmd = /^\/(summary|todo|status|help|search)\b/i.test(plainTexts);

    if (mentionsBot || isSlashCmd || m.isReplyToHitlCard) {
      return {
        decision: 'DIRECT_REPLY',
        hitRule: m.isReplyToHitlCard
          ? 'l0_reply_to_hitl_card'
          : isSlashCmd
            ? 'l0_slash_command'
            : 'l0_explicit_mention',
        targetMsgId: m.msgId
      };
    }
  }

  // 4. Hard drop: ALL messages are stickers or trivial short acknowledgements
  const allTrivial = activeMsgs.every((m) => {
    if (m.blocks.length === 0) return true;
    return m.blocks.every((b) => {
      if (b.type === 'image' && b.category === 'sticker') return true;
      if (b.type === 'text') {
        const norm = b.text.trim().toLowerCase().replace(/[！!。.~～]+$/g, '');
        return norm.length === 0 || SHORT_ACK_WHITELIST.has(norm);
      }
      return false;
    });
  });

  if (allTrivial) {
    return { decision: 'IGNORE', hitRule: 'l0_trivial_ack_or_sticker' };
  }

  return { decision: 'PASS_TO_L1', hitRule: 'l0_pass' };
}
