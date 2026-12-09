import type { PlatformId } from '@group-agent/core';

export interface UnifiedIdentity {
  employeeId: string;
  displayName: string;
  email: string;
  roleTag?: string;
}

/**
 * Translates platform-specific IDs (Feishu open_id, WeCom userid, DingTalk staffId, WeChat wxid)
 * into a single canonical enterprise employeeId for SecurityContext and HITL allowed_approvers.
 */
export class IdentityMapper {
  private readonly map = new Map<string, UnifiedIdentity>();

  register(platform: PlatformId, platformUserId: string, identity: UnifiedIdentity): void {
    this.map.set(`${platform}:${platformUserId}`, identity);
  }

  resolve(platform: PlatformId, platformUserId: string): UnifiedIdentity {
    return (
      this.map.get(`${platform}:${platformUserId}`) ?? {
        employeeId: platformUserId,
        displayName: platformUserId,
        email: `${platformUserId}@acme.internal`
      }
    );
  }
}
