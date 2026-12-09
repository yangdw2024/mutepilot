import { describe, expect, it } from 'vitest';
import type { SecurityContext } from '@group-agent/core';
import { L1SlidingWindow, PolicyEnforcedMemoryStore } from '@group-agent/memory';

describe('3-Tier Memory & Policy-Enforced Isolation', () => {
  it('supports ADD -> SUPERSEDE version chain -> COMPLETE and recall cascading revocation', () => {
    const store = new PolicyEnforcedMemoryStore();

    const r1 = store.reconcile({
      tenantId: 't1',
      scope: { type: 'GROUP', id: 'g_dev' },
      itemType: 'decision',
      operationHint: 'ADD',
      title: 'V2.3 灰度时间',
      content: 'V2.3 灰度定在本周三晚上 8 点',
      ownerUserId: 'u_wang',
      sourceGroupId: 'g_dev',
      sourceMsgIds: ['m1'],
      confidence: 0.92
    });
    expect(r1.operation).toBe('ADD');

    const r2 = store.reconcile({
      tenantId: 't1',
      scope: { type: 'GROUP', id: 'g_dev' },
      itemType: 'decision',
      operationHint: 'UPDATE_OR_SUPERSEDE',
      title: 'V2.3 灰度时间',
      content: 'V2.3 灰度顺延到周五下午 4 点',
      ownerUserId: 'u_wang',
      sourceGroupId: 'g_dev',
      sourceMsgIds: ['m2'],
      confidence: 0.93
    });
    expect(r2.operation).toBe('SUPERSEDE');
    expect(store.getById(r1.item!.id)?.status).toBe('superseded');
    expect(store.getById(r1.item!.id)?.supersededBy).toBe(r2.item!.id);

    const devCtx: SecurityContext = {
      tenantId: 't1',
      requesterUserId: 'u_zhang',
      channelType: 'group',
      currentGroupId: 'g_dev',
      isExternalGroup: false,
      isGroupAdmin: false,
      allowedProjectIds: [],
      activeMemberGroupIds: ['g_dev']
    };

    const active = store.queryActive(devCtx, 'V2.3 灰度');
    expect(active).toHaveLength(1);
    expect(active[0]!.content).toContain('周五');

    const revoked = store.revokeBySourceMessage('t1', 'm2');
    expect(revoked).toContain(r2.item!.id);
    expect(store.queryActive(devCtx, 'V2.3 灰度')).toHaveLength(0);
  });

  it('enforces physical cross-group isolation and external group hard sandbox', () => {
    const store = new PolicyEnforcedMemoryStore();

    store.reconcile({
      tenantId: 't1',
      scope: { type: 'GROUP', id: 'g_exec' },
      itemType: 'decision',
      operationHint: 'ADD',
      title: '高管群年终奖方案',
      content: '今年年终奖系数定为 3.5 个月',
      sourceGroupId: 'g_exec',
      sourceMsgIds: ['mx1'],
      confidence: 0.95
    });

    store.reconcile({
      tenantId: 't1',
      scope: { type: 'ORG_PUBLIC', id: 'org' },
      itemType: 'fact',
      operationHint: 'ADD',
      title: '公司报销制度',
      content: '差旅住宿标准一线城市 600 元/天',
      sourceGroupId: 'g_hr',
      sourceMsgIds: ['mh1'],
      confidence: 0.95
    });

    const devCtx: SecurityContext = {
      tenantId: 't1',
      requesterUserId: 'u_ceo',
      channelType: 'group',
      currentGroupId: 'g_dev',
      isExternalGroup: false,
      isGroupAdmin: true,
      allowedProjectIds: [],
      activeMemberGroupIds: ['g_dev', 'g_exec']
    };
    expect(store.queryActive(devCtx, '年终奖').some((i) => i.scopeId === 'g_exec')).toBe(false);
    expect(store.queryActive(devCtx, '报销').some((i) => i.scopeType === 'ORG_PUBLIC')).toBe(true);

    const extCtx: SecurityContext = {
      tenantId: 't1',
      requesterUserId: 'u_ceo',
      channelType: 'group',
      currentGroupId: 'g_ext',
      isExternalGroup: true,
      isGroupAdmin: true,
      allowedProjectIds: ['proj_1'],
      activeMemberGroupIds: ['g_ext', 'g_exec']
    };
    expect(store.queryActive(extCtx, '报销')).toHaveLength(0);
    expect(store.queryActive(extCtx, '年终奖')).toHaveLength(0);

    const dmAfterLeavingExec: SecurityContext = {
      tenantId: 't1',
      requesterUserId: 'u_ex_exec',
      channelType: 'dm',
      isExternalGroup: false,
      isGroupAdmin: false,
      allowedProjectIds: [],
      activeMemberGroupIds: ['g_dev']
    };
    expect(store.queryActive(dmAfterLeavingExec, '年终奖').some((i) => i.scopeId === 'g_exec')).toBe(false);
  });

  it('overwrites recalled message with tombstone in L1 sliding window', () => {
    const win = new L1SlidingWindow({ maxMessages: 10 });
    win.append('g1:main', {
      msgId: 'm_secret',
      tenantId: 't1',
      groupId: 'g1',
      timestamp: Date.now(),
      sender: { userId: 'u1', name: '王敏', isBot: false },
      status: 'active',
      mentions: [],
      blocks: [{ type: 'text', text: '密码是 123456' }]
    });

    expect(win.markRecalled('g1:main', 'm_secret')).toBe(true);
    const rec = win.getMessageById('g1:main', 'm_secret');
    expect(rec?.status).toBe('recalled');
    expect(rec?.blocks).toEqual([]);
  });
});
