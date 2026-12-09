# Group Agent Hub — 企业工作群 AI Agent 工程架构（MVP）

面向真实工作群聊的 AI Agent 统一网关与治理框架，完整落地以下六大工程子系统：

1. **多 IM 统一适配层（`ChannelAdapter`）**：通过动态能力声明（`ChannelCapabilities`）屏蔽飞书、企业微信、钉钉与个人微信的底层差异，内核面向能力编程、零平台硬编码。
2. **动态防抖与双视图压缩（`AdaptiveDebounce` + `DSLCompressor`）**：单人/多人/显式 `@Bot` 动态静默窗、硬上限兜底、`generationId` 乐观锁撤回打断，以及 L1 纯文本高密度 DSL + 主 Agent XML 非信任隔离视图（多模态 3 图预算上限）。
3. **L0/L1 分层路由与延迟观察窗（`Gatekeeper` + `ProactiveObservationQueue`）**：0 Token 规则防循环与冷却熔断、字节级静态前缀缓存 L1 分类器、20–45 秒延迟补位观察窗（真人插话秒取消）。
4. **三层记忆与物理权限隔离（`PolicyEnforcedMemoryStore`）**：L1 滑窗 + 撤回 Tombstone、L2 话题摘要、L3 版本化状态机（`ADD / UPDATE / SUPERSEDE / COMPLETE / REVOKED`）、外部群硬沙箱与最小交集权限。
5. **T0–T3 工具治理与 HITL 审批状态机（`ToolPolicyGuard` + `HitlStateMachine`）**：SQL 只读护栏、间接注入污点追踪提级、Output DLP 敏感信息自动转私聊/仅发起人可见、服务端参数冻结、HMAC 签名 H5 降级审批页与 SHA-256 哈希链不可变审计日志。
6. **单群四态渐进预算熔断器（`GroupBudgetLedger`）**：`GREEN → YELLOW → ORANGE → RED` 平滑降级，附带生产级 Redis Lua 原子预扣—结算脚本（`reserve.lua` / `settle.lua`）。

## 快速开始

```bash
# 1. 安装依赖
pnpm install

# 2. TypeScript 严格类型检查
pnpm typecheck

# 3. 运行全套单元、契约与端到端测试
pnpm test

# 4. 运行 14 条黄金红队评测门禁（防抢答 / 防漏记 / 跨群套话 / 截图与转发间接注入）
pnpm eval:redteam

# 5. 运行端到端工作群全场景演示
pnpm demo:e2e

# 6. 启动 HTTP 网关（H5 审批页 + Admin 监控 + Webhook 入口）
pnpm dev:gateway
```

## 环境变量说明

复制 `.env.example` 为 `.env`。未配置 `LLM_API_KEY` 时，L1 Gatekeeper 与主 Agent 自动以离线确定性模式运行，支持零成本完成所有本地联调与红队测试；配置 `LLM_API_KEY` 与 `LLM_BASE_URL` 后即自动切换为真实大模型推理。

## Docker 容器化部署与 CI 门禁

```bash
# 一键启动完整生产栈（Gateway + PostgreSQL/pgvector + Redis + MinIO + Jaeger）
docker compose -f infra/docker-compose.yml up --build -d

# 仅执行构建期质量与 14 条红队门禁校验
docker build --target verify .
```

仓库已内置 `.github/workflows/ci.yml`，每次 Push / PR 自动执行：
1. `pnpm install --frozen-lockfile` + `pnpm typecheck`
2. `pnpm test`（全套单元 / 契约 / 持久化 / Webhook / Playground / E2E 测试）
3. `pnpm eval:redteam`（14 条黄金红队安全门禁）
4. `docker compose config` 校验、多阶段生产镜像构建与 `/healthz` + `/playground` 容器冒烟验证。
