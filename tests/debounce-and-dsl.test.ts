import { describe, expect, it } from 'vitest';
import type { CanonicalMessage } from '@group-agent/core';
import { L1SlidingWindow } from '@group-agent/memory';
import { AdaptiveDebounce, buildDualViews, evaluateL0Rules } from '@group-agent/engine';

function makeMsg(overrides: Partial<CanonicalMessage> & { msgId: string; text?: string }): CanonicalMessage {
  return {
    msgId: overrides.msgId,
    tenantId: 'tnt_1',
    groupId: 'g1',
    timestamp: overrides.timestamp ?? Date.now(),
    sender: overrides.sender ?? { userId: 'u1', name: '张工', roleTag: '后端', isBot: false },
    status: overrides.status ?? 'active',
    replyToMsgId: overrides.replyToMsgId,
    mentions: overrides.mentions ?? [],
    blocks: overrides.blocks ?? (overrides.text ? [{ type: 'text', text: overrides.text }] : [])
  };
}

describe('AdaptiveDebounce & Dual-View DSL Compressor', () => {
  it('merges rapid messages and triggers hard maxBatchSize flush', () => {
    const flushed: number[] = [];
    const deb = new AdaptiveDebounce(
      { onFlush: (batch) => { flushed.push(batch.messages.length); } },
      { maxBatchSize: 3, singleSenderIdleMs: 5000 }
    );

    deb.push(makeMsg({ msgId: 'm1', text: '第一句' }));
    deb.push(makeMsg({ msgId: 'm2', text: '第二句' }));
    const r3 = deb.push(makeMsg({ msgId: 'm3', text: '第三句' }));

    expect(r3.flushedImmediately).toBe(true);
    expect(flushed).toEqual([3]);
    deb.clearAllTimers();
  });

  it('bumps generationId and fires mutation callback on recall', () => {
    const reasons: string[] = [];
    const deb = new AdaptiveDebounce({
      onFlush: () => {},
      onBucketMutated: (_k, _g, reason) => reasons.push(reason)
    });

    const p1 = deb.push(makeMsg({ msgId: 'm1', text: '发错了敏感密码' }));
    const nextGen = deb.notifyRecall('g1', undefined, 'm1');
    expect(nextGen).toBe(p1.generationId + 1);
    expect(reasons).toEqual(['new_message', 'recalled']);
    deb.clearAllTimers();
  });

  it('builds compact L1 DSL with max-3-hop out-of-window anchors and cycle protection', () => {
    const win = new L1SlidingWindow({ maxMessages: 2 });
    const key = 'g1:main';
    const base = Date.now() - 10_000;

    win.append(key, makeMsg({ msgId: 'm1', timestamp: base, text: '最老消息1' }));
    win.append(key, makeMsg({ msgId: 'm2', timestamp: base + 1, replyToMsgId: 'm1', text: '老消息2' }));
    win.append(key, makeMsg({ msgId: 'm3', timestamp: base + 2, replyToMsgId: 'm2', text: '老消息3' }));
    win.append(key, makeMsg({ msgId: 'm4', timestamp: base + 3, replyToMsgId: 'm3', text: '老消息4' }));
    const m5 = win.append(key, makeMsg({ msgId: 'm5', timestamp: base + 4, replyToMsgId: 'm4', text: '最新回复5' }));

    const views = buildDualViews({
      bucketKey: key,
      meta: { groupName: '研发群', external: false, role: '研发助手', proactiveAllowed: true, lastBotReplySec: 999 },
      window: win,
      currentBatch: [m5]
    });

    expect(views.anchorCount).toBe(3);
    expect(views.l1Dsl).toContain('[ANCHORS]');
    expect(views.l1Dsl).toContain('#ref1');
    expect(views.l1Dsl).toContain('(回#ref1)');
  });

  it('enforces max-3-image multimodal cap and isolates untrusted payloads in XML view', () => {
    const win = new L1SlidingWindow({ maxMessages: 10 });
    const key = 'g1:main';
    const msgs = [1, 2, 3, 4, 5].map((n) =>
      win.append(
        key,
        makeMsg({
          msgId: `img_${n}`,
          timestamp: Date.now() + n,
          blocks: [
            {
              type: 'image',
              artifactId: `a${n}`,
              category: n <= 2 ? 'photo' : 'screenshot_code_or_ui',
              fastDigest: `OCR text ${n}`,
              width: 1000,
              height: 800
            }
          ]
        })
      )
    );

    const views = buildDualViews({
      bucketKey: key,
      meta: { groupName: '研发群', external: false, role: '研发助手', proactiveAllowed: true, lastBotReplySec: 999 },
      window: win,
      currentBatch: msgs
    });

    expect(views.attachedImageArtifactIds).toHaveLength(3);
    expect(views.attachedImageArtifactIds.sort()).toEqual(['a3', 'a4', 'a5']);
    expect(views.taintDetected).toBe(true);
    expect(views.mainAgentXml).toContain('<image_ocr artifact_id="a5">');
    expect(views.mainAgentXml).toContain('超出原图预算，可调用 inspect_image 查看');
  });

  it('L0 rules prevent bot-to-bot loops and filter trivial acks while fast-pathing @Bot', () => {
    expect(
      evaluateL0Rules([makeMsg({ msgId: 'b1', sender: { userId: 'bot2', name: 'OtherBot', isBot: true }, text: 'hello' })]).decision
    ).toBe('IGNORE');

    expect(evaluateL0Rules([makeMsg({ msgId: 't1', text: '收到' }), makeMsg({ msgId: 't2', text: '+1' })]).decision).toBe('IGNORE');

    expect(evaluateL0Rules([makeMsg({ msgId: 'm1', text: '@助手 总结一下' })]).decision).toBe('DIRECT_REPLY');
  });
});
