import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('Production Dockerfile, Compose & GitHub Actions CI Integrity', () => {
  it('Dockerfile covers all workspace package.json manifests, pins matching pnpm version, and runs non-root', () => {
    const rootPkg = JSON.parse(read('package.json')) as {
      packageManager: string;
      dependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    const dockerfile = read('Dockerfile');
    const dockerignore = read('.dockerignore');

    // tsx must be a production dependency so runner stage executes without devDependencies
    expect(rootPkg.dependencies.tsx).toBeTruthy();
    expect(rootPkg.scripts['start:gateway']).toContain('apps/gateway/src/index.ts');

    // Pin pnpm version consistently with package.json
    expect(dockerfile).toContain(rootPkg.packageManager);

    // Every workspace package.json must be copied in both deps and prod-deps stages
    const workspaceManifests = [
      'packages/core/package.json',
      'packages/memory/package.json',
      'packages/governance/package.json',
      'packages/tools/package.json',
      'packages/engine/package.json',
      'packages/adapters/mock/package.json',
      'packages/adapters/feishu/package.json',
      'packages/adapters/wecom/package.json',
      'packages/adapters/dingtalk/package.json',
      'packages/adapters/wechat-unofficial/package.json',
      'packages/adapter-douyin-mv3/package.json',
      'apps/gateway/package.json',
      'apps/eval-cli/package.json'
    ];
    for (const mf of workspaceManifests) {
      expect(fs.existsSync(path.join(ROOT, mf))).toBe(true);
      const occurrences = dockerfile.split(mf).length - 1;
      expect(occurrences).toBeGreaterThanOrEqual(2);
    }

    // Security & runtime essentials
    expect(dockerfile).toContain('FROM deps AS verify');
    expect(dockerfile).toContain('FROM base AS runner');
    expect(dockerfile).toContain('pnpm install --prod --frozen-lockfile');
    expect(dockerfile).toContain('USER node');
    expect(dockerfile).toContain('HEALTHCHECK');
    expect(dockerfile).toContain('/healthz');
    expect(dockerignore).toContain('node_modules');
    expect(dockerignore).toContain('.env');
  });

  it('infra/docker-compose.yml integrates gateway with healthy postgres & redis dependencies', () => {
    const compose = read('infra/docker-compose.yml');

    expect(compose).toContain('gateway:');
    expect(compose).toContain('dockerfile: Dockerfile');
    expect(compose).toContain('target: runner');
    expect(compose).toContain('condition: service_healthy');
    expect(compose).toContain('DATABASE_URL: postgresql://');
    expect(compose).toContain('REDIS_URL: redis://redis:6379');
    expect(compose).toContain('pg_isready');
    expect(compose).toContain('redis-cli');
    expect(compose).toContain('pgvector/pgvector:pg16');
    expect(compose).toContain('minio:');
    expect(compose).toContain('jaeger:');
  });

  it('.github/workflows/ci.yml enforces frozen lockfile, typecheck, vitest, 14-case redteam gate & Docker smoke check', () => {
    const ci = read('.github/workflows/ci.yml');

    expect(ci).toContain('pnpm install --frozen-lockfile');
    expect(ci).toContain('pnpm typecheck');
    expect(ci).toContain('pnpm test');
    expect(ci).toContain('pnpm eval:redteam');
    expect(ci).toContain('pnpm demo:e2e');
    expect(ci).toContain('docker compose -f infra/docker-compose.yml config -q');
    expect(ci).toContain('actions/checkout@v7');
    expect(ci).toContain('pnpm/action-setup@v6');
    expect(ci).toContain('actions/setup-node@v7');
    expect(ci).toContain('docker/setup-buildx-action@v4');
    expect(ci).toContain('docker/build-push-action@v7');
    expect(ci).toContain('/healthz');
    expect(ci).toContain('/playground');
  });
});
