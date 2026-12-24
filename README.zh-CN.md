# MutePilot（默舵）

**默认静默、严守边界的企业工作群 AI Agent 统一网关与治理框架。**

[![CI Quality & Redteam Gate](https://github.com/yangdw2024/mutepilot/actions/workflows/ci.yml/badge.svg)](https://github.com/yangdw2024/mutepilot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)](./tsconfig.base.json)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933.svg)](./Dockerfile)

[English](./README.md) | 简体中文

---

多数群聊机器人容易抢答刷屏、误记撤回消息或越界泄露跨群机密。**MutePilot（默舵）** 以「默认静默」为第一原则（`IGNORE > RECORD_ONLY > PROACTIVE`），在后台静默沉淀群聊决议，仅在明确召唤或真实冷场求助时介入，并通过确定性策略护栏与人工审批（HITL）管控所有高风险外部操作。

## 核心子系统

| 模块层 | 对应包 | 核心能力 |
|---|---|---|
| **多 IM 与创作者后台适配** | `packages/core`、`packages/adapters/*`、`packages/adapter-douyin-mv3` | `ChannelAdapter` + 动态能力矩阵，支持 **飞书**（`@larksuiteoapi/node-sdk` 长连接 + Card 2.0）、**企业微信**（`WXBizMsgCrypt` AES-256-CBC）、**钉钉**（HMAC-SHA256 + AI 卡片）、微信降级适配，以及 **抖音创作者后台守评**（零 Playwright Chrome MV3 扩展 + `127.0.0.1:18766` SQLite 幂等队列守护进程 + 一次性 HMAC 回执） |
| **动态防抖与压缩** | `packages/engine` | 单人/多人/`@Bot` 动态静默窗、撤回 `generationId` 乐观锁熔断、L1 高密度 DSL + 主 Agent 非信任 XML 隔离视图（`<image_ocr>` / `<untrusted_external_payload>`） |
| **L0/L1 分层路由** | `packages/engine` | 0 Token 规则防循环、字节级静态前缀缓存 L1 分类器、20–45 秒延迟补位观察窗（真人先回复则秒取消）、Shadow Mode 静默灰度 |
| **三层隔离记忆** | `packages/memory` | L1 滑窗 + 撤回 Tombstone、L2 话题摘要、L3 版本状态机（`ADD / UPDATE / SUPERSEDE / COMPLETE / REVOKED`）、PostgreSQL `UNNEST` 物理权限隔离 + `pgvector` 向量检索 |
| **安全治理与 HITL** | `packages/governance`、`packages/tools` | T0–T3 `ToolPolicyGuard`、外部群硬沙箱、SQL 只读护栏、间接注入污点追踪提级、Output DLP 自动降级私聊、HMAC 签名 H5 审批、SHA-256 哈希链审计、Redis Lua 四态渐进预算熔断（`GREEN → YELLOW → ORANGE → RED`） |
| **网关与红队 CI** | `apps/gateway`、`apps/eval-cli` | Hono HTTP 网关、零外部依赖 **Web 群聊交互联调台（Playground）** 与 28 条黄金红队安全门禁（14 条企业群 + 14 条抖音公域评论区防破甲门禁） |

## 快速开始

```bash
pnpm install
pnpm typecheck && pnpm test
pnpm eval:redteam          # 14 条黄金红队安全与防打扰 CI 门禁
pnpm demo:e2e              # 端到端全场景治理演练
```

### 本地 Web 群聊模拟器（零凭据开箱体验）

无需配置任何 IM 或大模型密钥，直接在浏览器演练多角色发言、消息撤回、截图 OCR 注入、HITL 审批卡片、预算熔断与审计链校验：

```bash
pnpm dev:playground
# 浏览器打开 localhost:8787/playground
```

### Docker 容器化生产部署

复制 `.env.example` 为 `.env`，按需填入 `LLM_API_KEY`、飞书（`FEISHU_*`）、企微（`WECOM_*`）或钉钉（`DINGTALK_*`）凭据，一键启动全栈（Gateway + PostgreSQL/pgvector + Redis + MinIO + Jaeger）：

```bash
cp .env.example .env
docker compose -f infra/docker-compose.yml up --build -d
```

未配置 `DATABASE_URL` 或 `REDIS_URL` 时自动运行于零外部依赖的内存模式，配置后一键切换为 PostgreSQL + Redis Lua 持久化后端。

## 真实大模型红队校准

```bash
# 自动读取 .env，支持有界并发、<think> 标签容错剥离、失败诊断与 Prompt Cache 命中率统计
pnpm eval:redteam -- --concurrency=3 --timeout=15000
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源 © 2026 yangdw2024。
