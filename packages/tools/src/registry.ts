import type { MemoryScope, SecurityContext } from '@group-agent/core';
import type { RiskTier } from '@group-agent/governance';

export interface ArtifactRecord {
  artifactId: string;
  tenantId: string;
  scope: MemoryScope;
  kind: 'image' | 'file' | 'forward_bundle';
  title: string;
  content: string;
  sha256: string;
}

export interface ToolExecutionContext {
  securityContext: SecurityContext;
  oboIdentity?: string;
  idempotencyKey?: string;
}

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface OpenAiFunctionTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JsonSchemaObject;
  };
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  riskTier: RiskTier;
  oboRequired: boolean;
  parametersSchema: JsonSchemaObject;
  execute(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<{ summary: string; externalRef?: string; rawOutput?: string }>;
}

export class ArtifactVault {
  private readonly items = new Map<string, ArtifactRecord>();
  /** Tenant-scoped dedup cache: (tenantId:sha256) -> cached OCR/summary */
  private readonly ocrCache = new Map<string, string>();

  put(record: ArtifactRecord): void {
    this.items.set(record.artifactId, record);
  }

  get(artifactId: string): ArtifactRecord | undefined {
    return this.items.get(artifactId);
  }

  getCachedDigest(tenantId: string, sha256: string): string | undefined {
    return this.ocrCache.get(`${tenantId}:${sha256}`);
  }

  setCachedDigest(tenantId: string, sha256: string, digest: string): void {
    this.ocrCache.set(`${tenantId}:${sha256}`, digest);
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(def: ToolDefinition): void {
    this.tools.set(def.name, def);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /**
   * Exports registered tools as OpenAI-compatible Function Calling schemas.
   * Supports excluding restricted risk tiers (e.g., hide T1-T3 in external groups).
   */
  toOpenAiTools(opts?: { excludeRiskTiers?: RiskTier[] }): OpenAiFunctionTool[] {
    const excluded = new Set(opts?.excludeRiskTiers ?? []);
    return this.list()
      .filter((t) => !excluded.has(t.riskTier))
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: `[${t.riskTier}] ${t.description}`,
          parameters: t.parametersSchema
        }
      }));
  }
}
