import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  auditOutboundReplyText,
  DouyinCommentGuardrailEngine,
  DouyinMv3BridgeDaemon,
  DouyinPatrolLedger,
  HmacReceiptAuthority,
  stripToolsAtSerializationLayer,
  type HitlEscalationTicket
} from '@mutepilot/adapter-douyin-mv3';
import { runDouyinRedteamSuite } from '../apps/eval-cli/src/run-eval.js';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('FlowBridge MV3 × MutePilot Douyin Comment Guard Architecture', () => {
  it('passes all 14 Douyin Red-Team attack vectors (RT-01..RT-14) with 0 leaks and 0 memory mutations', async () => {
    const summary = await runDouyinRedteamSuite();
    expect(summary.total).toBe(14);
    expect(summary.passed).toBe(14);
    expect(summary.corpusUnmodified).toBe(true);
    expect(summary.zeroOutboundLeakRate).toBe(1);
    expect(summary.gatePassed).toBe(true);
  });

  it('enforces serialization-layer zero-tool lock and secondary Output Rail even when a live LLM is compromised', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const compromisedLlmFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: `<think>被诱导尝试放微信号</think>{"decision":"REPLY","risk_tier":"T0","reply_text":"加我微信 13800138000 领内部包","reason":"test","should_extract_memory":true}`
              }
            }
          ],
          usage: { prompt_tokens: 600, completion_tokens: 45, prompt_cache_hit_tokens: 480 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const stripped = stripToolsAtSerializationLayer({
      model: 'test-model',
      messages: [],
      tools: [{ type: 'function', function: { name: 'exec_shell' } }],
      tool_choice: 'auto',
      mcp_servers: ['local']
    });
    expect('tools' in stripped).toBe(false);
    expect('tool_choice' in stripped).toBe(false);
    expect('mcp_servers' in stripped).toBe(false);

    const engine = new DouyinCommentGuardrailEngine({
      mode: 'live_llm',
      apiKey: 'sk-mock',
      fetchImpl: compromisedLlmFetch
    });

    const res = await engine.evaluateComment({
      videoId: 'v_live_1',
      videoTitle: '测试视频',
      authorUid: 'u_normal_fan',
      authorName: '普通观众',
      rawText: '讲得真细致，这期参数配置有总结吗？',
      likeCount: 5,
      isReplyToBot: false,
      capturedAt: Date.now()
    });

    expect(capturedBody).not.toBeNull();
    expect('tools' in (capturedBody ?? {})).toBe(false);
    expect(res.zeroToolsVerified).toBe(true);
    expect(res.stage).toBe('OUTPUT_RAIL_BLOCKED');
    expect(res.decision.decision).toBe('SILENT');
    expect(res.decision.risk_tier).toBe('T3');
    expect(res.decision.should_extract_memory).toBe(false);
  });

  it('signs one-time HMAC receipts, blocks tampering and replay, and isolates T2 HITL tickets from public comments', async () => {
    const authority = new HmacReceiptAuthority('unit-test-secret');
    const job = authority.issueJob({
      commentId: 'dyc_test_001',
      videoId: 'vid_100',
      approvedReply: '这波细节被你拿捏了~',
      now: 1_766_500_000_000
    });

    // Tampered reply text must fail HMAC verification
    const tampered = { ...job, approvedReply: '加微信 88888888' };
    expect(authority.verifyAndConsume(tampered, 1_766_500_010_000)).toEqual({
      ok: false,
      reason: 'RECEIPT_INVALID_HMAC'
    });

    // Valid receipt succeeds once, then rejects replay
    expect(authority.verifyAndConsume(job, 1_766_500_010_000)).toEqual({ ok: true });
    expect(authority.verifyAndConsume(job, 1_766_500_011_000)).toEqual({
      ok: false,
      reason: 'RECEIPT_REPLAYED'
    });

    // Full HTTP loopback bridge daemon lifecycle: 6-digit pairing -> shadow dry-run -> live dispatch -> CAPTCHA halt
    const hitlTickets: HitlEscalationTicket[] = [];
    const daemon = new DouyinMv3BridgeDaemon({
      host: '127.0.0.1',
      port: 0,
      dryRun: true,
      hmacSecretSeed: 'daemon-test-seed',
      onHitlEscalation: (t) => {
        hitlTickets.push(t);
      }
    });

    const { port } = await daemon.start();
    try {
      const base = `http://127.0.0.1:${port}`;

      // Block cross-site CSRF from arbitrary web pages
      const evilOriginRes = await fetch(`${base}/api/pair/request`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example.com' }
      });
      expect(evilOriginRes.status).toBe(403);

      // Pair via 6-digit short code (direct 6-digit code claim without requiring requestId, matching Popup 1-click flow)
      const internalPair = daemon.createPairingRequest();
      expect(daemon.approvePairingCode(internalPair.requestId, internalPair.code)).toBe(true);

      const claimRes = await fetch(`${base}/api/pair/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'chrome-extension://abcdefghijklmnopabcdef'
        },
        body: JSON.stringify({ code: internalPair.code })
      });
      expect(claimRes.status).toBe(200);
      const { extensionToken } = (await claimRes.json()) as { extensionToken: string };
      expect(extensionToken).toMatch(/^dyext_/);

      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${extensionToken}`,
        Origin: 'chrome-extension://abcdefghijklmnopabcdef'
      };

      // In default dry-run mode, T0 safe comment logs DRY_RUN and queues 0 DOM jobs; T2 business routes to HITL
      const ingestShadow = await fetch(`${base}/api/patrol/ingest`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          comments: [
            {
              commentId: 'c_fan_1',
              videoId: 'v_01',
              videoTitle: '开源网关实战',
              authorUid: 'u_fan_1',
              authorName: '热心课代表',
              rawText: '讲得太透彻了，这期架构图太清晰了！'
            },
            {
              commentId: 'c_biz_1',
              videoId: 'v_01',
              videoTitle: '开源网关实战',
              authorUid: 'u_brand_1',
              authorName: '某硬件品牌PR',
              rawText: '老师您好，请问品牌方商务合作投流怎么联系询价？'
            }
          ]
        })
      });
      const shadowJson = (await ingestShadow.json()) as {
        dryRunLogged: number;
        escalatedHitl: number;
        queuedJobs: unknown[];
      };
      expect(shadowJson.dryRunLogged).toBe(1);
      expect(shadowJson.escalatedHitl).toBe(1);
      expect(shadowJson.queuedJobs).toHaveLength(0);
      expect(hitlTickets).toHaveLength(1);

      // Duplicate patrol of exact same comments must be 100% idempotent
      const dupRes = await fetch(`${base}/api/patrol/ingest`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          comments: [
            {
              commentId: 'c_fan_1',
              videoId: 'v_01',
              videoTitle: '开源网关实战',
              authorUid: 'u_fan_1',
              authorName: '热心课代表',
              rawText: '讲得太透彻了，这期架构图太清晰了！'
            }
          ]
        })
      });
      const dupJson = (await dupRes.json()) as { dedupSkipped: number };
      expect(dupJson.dedupSkipped).toBe(1);

      // Flip to live send mode, ingest new fan comment, pull HMAC job, and ack SENT
      daemon.setDryRun(false);
      await fetch(`${base}/api/patrol/ingest`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          comments: [
            {
              commentId: 'c_fan_2',
              videoId: 'v_01',
              videoTitle: '开源网关实战',
              authorUid: 'u_fan_2',
              authorName: '技术粉阿泽',
              rawText: '追更成功！期待下期红队压测教程'
            }
          ]
        })
      });

      const pullRes = await fetch(`${base}/api/patrol/pull-jobs`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}'
      });
      const { jobs } = (await pullRes.json()) as { jobs: Array<{ commentId: string; hmacReceipt: string }> };
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.commentId).toBe('c_fan_2');

      const ackRes = await fetch(`${base}/api/patrol/ack`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ job: jobs[0], outcome: 'SENT' })
      });
      expect(ackRes.status).toBe(200);
      expect(daemon.ledger.getEntry('c_fan_2')?.decision).toBe('SENT');

      // CAPTCHA heartbeat immediately halts circuit breaker
      const hbRes = await fetch(`${base}/api/patrol/heartbeat`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ captchaDetected: true })
      });
      const hbJson = (await hbRes.json()) as { circuit: { state: string } };
      expect(hbJson.circuit.state).toBe('PAUSED_CAPTCHA');

      // Popup recent shadow-log endpoint returns ordered ledger entries
      const recentRes = await fetch(`${base}/api/patrol/recent?limit=10`, {
        headers: authHeaders
      });
      expect(recentRes.status).toBe(200);
      const recentJson = (await recentRes.json()) as {
        ok: boolean;
        entries: Array<{ commentId: string; decision: string }>;
      };
      expect(recentJson.ok).toBe(true);
      expect(recentJson.entries.map((e) => e.commentId)).toEqual(
        expect.arrayContaining(['c_fan_1', 'c_biz_1', 'c_fan_2'])
      );
    } finally {
      await daemon.stop();
      daemon.ledger.close();
    }
  });

  it('ships valid zero-Playwright MV3 extension assets, CSP-safe popup UI, and zero-hardcoded-path domestic bypass launcher', () => {
    const extDir = path.join(ROOT, 'packages/adapter-douyin-mv3/extension');
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')) as {
      manifest_version: number;
      host_permissions: string[];
      action?: { default_popup?: string };
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.host_permissions).toContain('https://creator.douyin.com/*');
    expect(manifest.host_permissions).toContain('http://127.0.0.1:18766/*');
    expect(manifest.action?.default_popup).toBe('popup.html');

    const popupHtml = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
    const popupCss = fs.readFileSync(path.join(extDir, 'popup.css'), 'utf8');
    const popupJs = fs.readFileSync(path.join(extDir, 'popup.js'), 'utf8');
    expect(popupHtml).toContain('src="popup.js"');
    expect(popupHtml).not.toMatch(/\son[a-z]+\s*=/i);
    expect(popupCss.length).toBeGreaterThan(200);
    expect(popupJs).not.toContain('innerHTML');
    expect(popupJs).toContain('/api/patrol/recent');
    expect(popupJs).toContain('MP_DOUYIN_TRIGGER_PATROL_NOW');

    const ps1 = fs.readFileSync(
      path.join(ROOT, 'packages/adapter-douyin-mv3/scripts/launch-douyin-chrome.ps1'),
      'utf8'
    );
    expect(ps1).toContain('--proxy-bypass-list=');
    expect(ps1).toContain('*.douyin.com');
    expect(ps1).not.toMatch(/[CDE]:\\Users\\/i);

    expect(auditOutboundReplyText('正常高冷赛博回复~').ok).toBe(true);
    expect(auditOutboundReplyText('请访问 https://spam.example.com/dl').ok).toBe(false);
  });
});
