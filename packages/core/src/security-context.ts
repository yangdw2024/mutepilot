export type MemoryScopeType = 'PRIVATE' | 'GROUP' | 'PROJECT_SHARED' | 'ORG_PUBLIC';

export interface MemoryScope {
  type: MemoryScopeType;
  id: string;
}

export interface SecurityContext {
  tenantId: string;
  requesterUserId: string;
  channelType: 'group' | 'dm';
  currentGroupId?: string;
  isExternalGroup: boolean;
  isGroupAdmin: boolean;
  allowedProjectIds: string[];
  activeMemberGroupIds: string[];
}

/**
 * Policy-Enforced Scope Builder (Least Privilege Intersection).
 * External groups are strictly sandboxed to their own groupId only.
 */
export function buildAllowedScopes(ctx: SecurityContext): MemoryScope[] {
  if (ctx.channelType === 'group' && ctx.isExternalGroup) {
    if (!ctx.currentGroupId) return [];
    return [{ type: 'GROUP', id: ctx.currentGroupId }];
  }

  if (ctx.channelType === 'group') {
    if (!ctx.currentGroupId) return [];
    return [
      { type: 'GROUP', id: ctx.currentGroupId },
      { type: 'ORG_PUBLIC', id: 'org' },
      ...ctx.allowedProjectIds.map((pid) => ({ type: 'PROJECT_SHARED' as const, id: pid }))
    ];
  }

  // Personal DM: user's private + org public + ONLY groups where user is currently an active member
  return [
    { type: 'PRIVATE', id: ctx.requesterUserId },
    { type: 'ORG_PUBLIC', id: 'org' },
    ...ctx.activeMemberGroupIds.map((gid) => ({ type: 'GROUP' as const, id: gid }))
  ];
}

export function isScopeAllowed(ctx: SecurityContext, target: MemoryScope): boolean {
  const allowed = buildAllowedScopes(ctx);
  return allowed.some((s) => s.type === target.type && s.id === target.id);
}
