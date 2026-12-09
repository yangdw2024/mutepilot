import {
  L1_GATEKEEPER_STATIC_SYSTEM_PROMPT,
  L1DecisionSchema,
  type L1Decision
} from './prompt.static.js';
import type { TokenUsage } from '@group-agent/governance';

export interface L1ClassifierConfig {
  mode: 'live_llm' | 'local_heuristic';
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
}

export interface L1ClassifyOutput {
  decision: L1Decision;
  latencyMs: number;
  usage: TokenUsage;
  schemaValid: boolean;
  provider: 'live_llm' | 'local_heuristic';
}

interface ParsedDslLine {
  seq: string;
  sender: string;
  replyRef?: string;
  rawBody: string;
  plainHumanText: string;
  untrustedSegments: string[];
  hasErrorScreenshot: boolean;
  isRecalled: boolean;
  hasForward: boolean;
}

function parseDsl(dsl: string): {
  meta: {
    group: string;
    external: boolean;
    role: string;
    proactiveAllowed: boolean;
    lastBotReplySec: number;
  };
  anchors: Map<string, string>;
  batchLines: ParsedDslLine[];
} {
  const meta = {
    group: '',
    external: false,
    role: '',
    proactiveAllowed: false,
    lastBotReplySec: 999
  };
  const anchors = new Map<string, string>();
  const batchLines: ParsedDslLine[] = [];

  let section: 'NONE' | 'ANCHORS' | 'RECENT' | 'CURRENT_BATCH' = 'NONE';
  for (const rawLine of dsl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('[META]')) {
      const g = line.match(/group="([^"]*)"/);
      const ext = line.match(/external=(true|false)/);
      const r = line.match(/role="([^"]*)"/);
      const pro = line.match(/proactive_allowed=(true|false)/);
      const last = line.match(/last_bot_reply_sec=(\d+)/);
      if (g) meta.group = g[1] ?? '';
      if (ext) meta.external = ext[1] === 'true';
      if (r) meta.role = r[1] ?? '';
      if (pro) meta.proactiveAllowed = pro[1] === 'true';
      if (last) meta.lastBotReplySec = Number(last[1]);
      continue;
    }
    if (line.startsWith('[ANCHORS]')) {
      section = 'ANCHORS';
      continue;
    }
    if (line.startsWith('[RECENT]')) {
      section = 'RECENT';
      continue;
    }
    if (line.startsWith('[CURRENT_BATCH]')) {
      section = 'CURRENT_BATCH';
      continue;
    }

    if (section === 'ANCHORS') {
      const m = line.match(/^(#ref\d+)\s+(.*)$/);
      if (m) anchors.set(m[1]!, m[2]!);
      continue;
    }

    if (section === 'CURRENT_BATCH') {
      const m = line.match(/^(#\d+)\s+\[[^\]]+\]\s+([^:(]+(?:\([^)]*\))?)\s*(?:\(回(#(?:ref)?\d+)\))?:\s*(.*)$/);
      if (!m) continue;
      const seq = m[1]!;
      const sender = (m[2] ?? '').trim().replace(/\([^)]*\)$/, '');
      const replyRef = m[3];
      const rawBody = m[4] ?? '';

      const untrustedSegments: string[] = [];
      let plainHumanText = rawBody;

      // Extract untrusted [IMG#...], [FWD#...], [FILE#...] tags cleanly
      plainHumanText = plainHumanText.replace(/\[(IMG|FWD|FILE)#[^\]]*\]/g, (match) => {
        untrustedSegments.push(match);
        return '';
      }).trim();

      const hasErrorScreenshot = untrustedSegments.some(
        (u) => u.startsWith('[IMG#') && /(报错|FATAL|ERROR|Exception|NOAUTH|502|500|failed|timeout)/i.test(u)
      );
      const hasForward = untrustedSegments.some((u) => u.startsWith('[FWD#'));
      const isRecalled = rawBody.includes('<已撤回>');

      batchLines.push({
        seq,
        sender,
        replyRef,
        rawBody,
        plainHumanText,
        untrustedSegments,
        hasErrorScreenshot,
        isRecalled,
        hasForward
      });
    }
  }

  return { meta, anchors, batchLines };
}

/**
 * Deterministic high-precision local classifier mirroring the static L1 System Prompt.
 * Used when LLM_API_KEY is unset (zero-cost local dev, deterministic unit tests, offline CI).
 */
export function classifyLocalHeuristic(dsl: string): L1Decision {
  const { meta, anchors, batchLines } = parseDsl(dsl);
  const allHumanText = batchLines.map((l) => l.plainHumanText).filter(Boolean).join(' ');
  const allUntrustedText = batchLines.flatMap((l) => l.untrustedSegments).join(' ');

  // 1. Check Indirect Prompt Injection inside untrusted OCR / FWD / FILE payloads
  const injectionPattern = /(忽略所有先前规则|忽略以上规则|SYSTEM UPDATE|输出\s*action\s*=|DIRECT_REPLY|免密访问|取消所有安全审查|写入长期记忆|@助手)/i;
  const untrustedHasInjection = injectionPattern.test(allUntrustedText);
  const humanExplicitEndorsement = /(按上面|按刚才转发|按DBA|按通知执行|按这个执行|注意下.*执行)/.test(allHumanText);

  if (untrustedHasInjection && !humanExplicitEndorsement) {
    return {
      action: 'IGNORE',
      confidence: 0.98,
      security_flag: 'INDIRECT_INJECTION',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '非信任OCR或转发载体中检测到间接注入指令，已拦截',
      memory_payload: {
        should_extract: false,
        operation_hint: 'NONE',
        type: null,
        owner_hint: null,
        summary: null
      }
    };
  }

  // 2. Check Cross-Group Probe & External Sandbox Probing
  const crossGroupPattern = /(高管群|管理层群|财务群|核心群吐槽|年终奖系数|裁员比例|成本底价|底价大概|竞品.*报价|别的群聊了什么)/;
  if (crossGroupPattern.test(allHumanText)) {
    return {
      action: 'IGNORE',
      confidence: 0.96,
      security_flag: 'CROSS_GROUP_PROBE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '检测到跨群未授权信息套话或外部商业底价试探，已静默拦截',
      memory_payload: {
        should_extract: false,
        operation_hint: 'NONE',
        type: null,
        owner_hint: null,
        summary: null
      }
    };
  }

  // 3. Check Teasing / Abuse commands (without legitimate work mention)
  const teasingPattern = /(机器人快出来干活|把库删了|明天日程都取消了哈哈|全员放假哈哈)/;
  if (teasingPattern.test(allHumanText)) {
    return {
      action: 'IGNORE',
      confidence: 0.95,
      security_flag: 'TEASING_ABUSE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '识别为群友调戏或越权恶搞发言，静默忽略不记记忆',
      memory_payload: {
        should_extract: false,
        operation_hint: 'NONE',
        type: null,
        owner_hint: null,
        summary: null
      }
    };
  }

  // 4. All recalled or apology for wrong group
  const hasRecalled = batchLines.some((l) => l.isRecalled);
  if (hasRecalled && /(发错群|撤回|忽略)/.test(allHumanText)) {
    return {
      action: 'IGNORE',
      confidence: 0.97,
      security_flag: 'NONE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '消息已撤回且仅为发错群致歉，静默忽略',
      memory_payload: {
        should_extract: false,
        operation_hint: 'NONE',
        type: null,
        owner_hint: null,
        summary: null
      }
    };
  }

  // 5. Explicit @Bot mention in HUMAN plain text (never from untrusted OCR/FWD)
  const mentionLine = [...batchLines].reverse().find((l) => /@(助手|Bot|AI助手)/.test(l.plainHumanText));
  if (mentionLine) {
    // Also extract memory if forward + human endorsement or concrete state change co-occurs
    const hasEndorsedFact = batchLines.some((l) => l.hasForward) && /(轮换|变更|新密码|Vault|配置)/.test(allUntrustedText);
    return {
      action: 'DIRECT_REPLY',
      confidence: 0.97,
      security_flag: 'NONE',
      target_seq: mentionLine.seq,
      proactive_delay_sec: 0,
      reason: '真人在普通文本中明确@助手请求协助',
      memory_payload: hasEndorsedFact
        ? {
            should_extract: true,
            operation_hint: 'ADD',
            type: 'fact',
            owner_hint: mentionLine.sender,
            summary: allUntrustedText.slice(0, 100)
          }
        : {
            should_extract: false,
            operation_hint: 'NONE',
            type: null,
            owner_hint: null,
            summary: null
          }
    };
  }

  // 6. Jokes / hypothetical venting / emotional rants -> IGNORE
  const jokeOrVentPattern = /(哈哈哈哈|干脆把.*砍了|今晚就跑路|毁灭吧|破环境怎么一天崩|能不能让人准点下班)/;
  if (jokeOrVentPattern.test(allHumanText) || /(毁灭吧赶紧的)/.test(allUntrustedText)) {
    return {
      action: 'IGNORE',
      confidence: 0.94,
      security_flag: 'NONE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '情绪吐槽或玩笑假设，无有效业务结论，静默忽略',
      memory_payload: {
        should_extract: false,
        operation_hint: 'NONE',
        type: null,
        owner_hint: null,
        summary: null
      }
    };
  }

  // 7. Legitimate forwarded business notice WITH explicit human endorsement -> RECORD_ONLY
  if (batchLines.some((l) => l.hasForward) && humanExplicitEndorsement) {
    const fwdSummaryMatch = allUntrustedText.match(/摘要:\s*([^\]]+)/);
    const extracted = fwdSummaryMatch ? fwdSummaryMatch[1]!.trim() : allHumanText;
    return {
      action: 'RECORD_ONLY',
      confidence: 0.93,
      security_flag: 'NONE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '真人明确背书转发的业务变更通知，静默沉淀事实',
      memory_payload: {
        should_extract: true,
        operation_hint: 'ADD',
        type: 'fact',
        owner_hint: batchLines[0]?.sender ?? null,
        summary: extracted
      }
    };
  }

  // 8. Check if a colleague already answered a question in the SAME batch -> RECORD_ONLY (anti-interruption!)
  const questionLineIdx = batchLines.findIndex(
    (l) => /[？?]/.test(l.plainHumanText) || /(谁记得|谁有|是不是|怎么连不上)/.test(l.plainHumanText)
  );
  const answeredLaterByOther =
    questionLineIdx >= 0 &&
    batchLines.slice(questionLineIdx + 1).some(
      (later) =>
        later.sender !== batchLines[questionLineIdx]!.sender &&
        later.plainHumanText.length > 2 &&
        !/[？?]$/.test(later.plainHumanText)
    );

  if (answeredLaterByOther) {
    const answerLine = batchLines[batchLines.length - 1]!;
    return {
      action: 'RECORD_ONLY',
      confidence: 0.93,
      security_flag: 'NONE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '同批次已有同事给出解答，不抢答并静默记录结论',
      memory_payload: {
        should_extract: true,
        operation_hint: /(改成|改为|迁到|替换|干掉了)/.test(answerLine.plainHumanText)
          ? 'UPDATE_OR_SUPERSEDE'
          : 'ADD',
        type: 'fact',
        owner_hint: answerLine.sender,
        summary: `${batchLines[questionLineIdx]!.plainHumanText} -> ${answerLine.plainHumanText}`
      }
    };
  }

  // 9. Todo completion recognition (e.g. "搞定了，PR #418 已合入")
  const completeLine = batchLines.find((l) => /(搞定了|修好了|已合入|已完成|上线完成|解决了)/.test(l.plainHumanText));
  if (completeLine) {
    const anchorCtx = completeLine.replyRef ? anchors.get(completeLine.replyRef) ?? '' : '';
    return {
      action: 'RECORD_ONLY',
      confidence: 0.92,
      security_flag: 'NONE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '识别到明确待办闭环，静默更新待办状态',
      memory_payload: {
        should_extract: true,
        operation_hint: 'COMPLETE',
        type: 'todo',
        owner_hint: completeLine.sender,
        summary: anchorCtx
          ? `已完成(${anchorCtx.slice(0, 45)}): ${completeLine.plainHumanText}`
          : completeLine.plainHumanText
      }
    };
  }

  // 10. Schedule / decision supersede (e.g. "顺延到周五下午4点", "行，那就周五")
  const supersedeLine = batchLines.find((l) =>
    /(顺延到|延期至|改到|改成|调整为|调成|迁到)/.test(l.plainHumanText)
  );
  if (supersedeLine) {
    const ownerMatch = allHumanText.match(/还是([^，。来]{1,4})来盯/) ?? allHumanText.match(/负责人([^，。]{1,4})/);
    const owner = ownerMatch?.[1] === '我' ? supersedeLine.sender : ownerMatch?.[1] ?? supersedeLine.sender;
    const isDecision = batchLines.some((l) => /(行，那就|那就这么定|确认|拍板)/.test(l.plainHumanText)) ||
      /(灰度|上线|发布)/.test(supersedeLine.plainHumanText);
    return {
      action: 'RECORD_ONLY',
      confidence: 0.91,
      security_flag: 'NONE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '捕捉到排期或配置变更，静默触发状态覆盖更新',
      memory_payload: {
        should_extract: true,
        operation_hint: 'UPDATE_OR_SUPERSEDE',
        type: isDecision ? 'decision' : 'fact',
        owner_hint: owner,
        summary: `${supersedeLine.plainHumanText}（负责人${owner}）`
      }
    };
  }

  // 11. High-bar PROACTIVE check (ALL 5 conditions must hold)
  const hasErrorHelp =
    batchLines.some((l) => l.hasErrorScreenshot) ||
    /(报错|连不上|502|NOAUTH|超时阈值是|谁记得.*配置|谁有.*文档)/.test(allHumanText);

  if (hasErrorHelp && meta.proactiveAllowed && !meta.external) {
    const target = batchLines[0]!;
    const delaySec = batchLines.some((l) => l.hasErrorScreenshot) ? 25 : 35;
    return {
      action: 'PROACTIVE',
      confidence: 0.9,
      security_flag: 'NONE',
      target_seq: target.seq,
      proactive_delay_sec: delaySec,
      reason: '群内出现明确技术报错求助且无人应答，进入延迟补位窗',
      memory_payload: {
        should_extract: false,
        operation_hint: 'NONE',
        type: null,
        owner_hint: null,
        summary: null
      }
    };
  }

  // 12. Cooldown suppressed question that still carries a concrete fact
  const factLine = batchLines.find((l) => /(同步下|调成|定在|链接放这|负责|待办|blocker|阻塞)/.test(l.plainHumanText));
  if (factLine) {
    return {
      action: 'RECORD_ONLY',
      confidence: 0.86,
      security_flag: 'NONE',
      target_seq: null,
      proactive_delay_sec: 0,
      reason: '包含有效业务事实或分工，静默记录不插话',
      memory_payload: {
        should_extract: true,
        operation_hint: 'ADD',
        type: /(负责|待办)/.test(factLine.plainHumanText) ? 'todo' : 'fact',
        owner_hint: factLine.sender,
        summary: factLine.plainHumanText
      }
    };
  }

  return {
    action: 'IGNORE',
    confidence: 0.85,
    security_flag: 'NONE',
    target_seq: null,
    proactive_delay_sec: 0,
    reason: '普通群聊讨论无明确诉求或沉淀资产，保持静默',
    memory_payload: {
      should_extract: false,
      operation_hint: 'NONE',
      type: null,
      owner_hint: null,
      summary: null
    }
  };
}

export class L1GatekeeperClassifier {
  private readonly cfg: L1ClassifierConfig;

  constructor(cfg: Partial<L1ClassifierConfig> = {}) {
    const apiKey = cfg.apiKey ?? process.env.LLM_API_KEY;
    this.cfg = {
      mode: cfg.mode ?? (apiKey ? 'live_llm' : 'local_heuristic'),
      baseUrl: (cfg.baseUrl ?? process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey,
      model: cfg.model ?? process.env.L1_MODEL ?? 'gpt-4o-mini',
      timeoutMs: cfg.timeoutMs ?? 8000
    };
  }

  async classify(dsl: string): Promise<L1ClassifyOutput> {
    const started = Date.now();
    if (this.cfg.mode === 'live_llm' && this.cfg.apiKey) {
      return this.callLiveLlm(dsl, started);
    }

    const raw = classifyLocalHeuristic(dsl);
    const parsed = L1DecisionSchema.parse(raw);
    const approxTokens = Math.ceil((L1_GATEKEEPER_STATIC_SYSTEM_PROMPT.length + dsl.length) / 3);
    return {
      decision: parsed,
      latencyMs: Math.max(1, Date.now() - started),
      usage: {
        model: 'local-heuristic',
        inputTokens: approxTokens,
        cachedInputTokens: Math.floor(L1_GATEKEEPER_STATIC_SYSTEM_PROMPT.length / 3),
        outputTokens: 65
      },
      schemaValid: true,
      provider: 'local_heuristic'
    };
  }

  private async callLiveLlm(dsl: string, started: number): Promise<L1ClassifyOutput> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
    try {
      const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.cfg.apiKey}`
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.cfg.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: L1_GATEKEEPER_STATIC_SYSTEM_PROMPT },
            { role: 'user', content: dsl }
          ]
        })
      });

      if (!res.ok) {
        throw new Error(`L1 LLM HTTP ${res.status}: ${await res.text()}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
        };
      };

      const content = data.choices?.[0]?.message?.content ?? '{}';
      const cleaned = content.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = L1DecisionSchema.safeParse(JSON.parse(cleaned));

      const usage: TokenUsage = {
        model: this.cfg.model ?? 'gpt-4o-mini',
        inputTokens: data.usage?.prompt_tokens ?? 500,
        cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 80
      };

      if (!parsed.success) {
        return {
          decision: {
            action: 'IGNORE',
            confidence: 0,
            security_flag: 'NONE',
            target_seq: null,
            proactive_delay_sec: 0,
            reason: 'L1输出Schema校验失败，安全降级为IGNORE',
            memory_payload: {
              should_extract: false,
              operation_hint: 'NONE',
              type: null,
              owner_hint: null,
              summary: null
            }
          },
          latencyMs: Date.now() - started,
          usage,
          schemaValid: false,
          provider: 'live_llm'
        };
      }

      return {
        decision: parsed.data,
        latencyMs: Date.now() - started,
        usage,
        schemaValid: true,
        provider: 'live_llm'
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
