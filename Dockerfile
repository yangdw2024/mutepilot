# syntax=docker/dockerfile:1.7

# ==============================================================================
# Stage 1: Base Node.js 22 Alpine + pinned pnpm (matching packageManager)
# ==============================================================================
FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate
WORKDIR /app

# ==============================================================================
# Stage 2: Full dependencies (used by optional verify stage)
# ==============================================================================
FROM base AS deps
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/memory/package.json ./packages/memory/
COPY packages/governance/package.json ./packages/governance/
COPY packages/tools/package.json ./packages/tools/
COPY packages/engine/package.json ./packages/engine/
COPY packages/adapters/mock/package.json ./packages/adapters/mock/
COPY packages/adapters/feishu/package.json ./packages/adapters/feishu/
COPY packages/adapters/wecom/package.json ./packages/adapters/wecom/
COPY packages/adapters/dingtalk/package.json ./packages/adapters/dingtalk/
COPY packages/adapters/wechat-unofficial/package.json ./packages/adapters/wechat-unofficial/
COPY packages/adapter-douyin-mv3/package.json ./packages/adapter-douyin-mv3/
COPY apps/gateway/package.json ./apps/gateway/
COPY apps/eval-cli/package.json ./apps/eval-cli/

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile

# ==============================================================================
# Stage 3: Build-time Quality & Redteam Gate (docker build --target verify .)
# ==============================================================================
FROM deps AS verify
COPY tsconfig.base.json tsconfig.json vitest.config.ts ./
COPY packages ./packages
COPY apps ./apps
COPY tests ./tests

RUN pnpm typecheck \
    && pnpm test \
    && pnpm eval:redteam \
    && pnpm demo:e2e

# ==============================================================================
# Stage 4: Production-only dependencies (prunes vitest, typescript, @types/*)
# ==============================================================================
FROM base AS prod-deps
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/memory/package.json ./packages/memory/
COPY packages/governance/package.json ./packages/governance/
COPY packages/tools/package.json ./packages/tools/
COPY packages/engine/package.json ./packages/engine/
COPY packages/adapters/mock/package.json ./packages/adapters/mock/
COPY packages/adapters/feishu/package.json ./packages/adapters/feishu/
COPY packages/adapters/wecom/package.json ./packages/adapters/wecom/
COPY packages/adapters/dingtalk/package.json ./packages/adapters/dingtalk/
COPY packages/adapters/wechat-unofficial/package.json ./packages/adapters/wechat-unofficial/
COPY packages/adapter-douyin-mv3/package.json ./packages/adapter-douyin-mv3/
COPY apps/gateway/package.json ./apps/gateway/
COPY apps/eval-cli/package.json ./apps/eval-cli/

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --prod --frozen-lockfile

# ==============================================================================
# Stage 5: Minimal non-root production runtime image
# ==============================================================================
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=8787
WORKDIR /app

# Copy root and workspace node_modules symlinks from prod-deps
COPY --from=prod-deps --chown=node:node /app /app

# Copy tsconfig path mappings and runtime source/assets (including Lua scripts & Playground HTML)
COPY --chown=node:node tsconfig.base.json tsconfig.json ./
COPY --chown=node:node packages ./packages
COPY --chown=node:node apps/gateway ./apps/gateway

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Exec tsx directly so SIGTERM/SIGINT reaches Node for graceful pool/WS shutdown
CMD ["./node_modules/.bin/tsx", "apps/gateway/src/index.ts"]
