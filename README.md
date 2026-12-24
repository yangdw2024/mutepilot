# MutePilot

**Silent-first enterprise group-chat AI agent gateway & governance framework.**

[![CI Quality & Redteam Gate](https://github.com/yangdw2024/mutepilot/actions/workflows/ci.yml/badge.svg)](https://github.com/yangdw2024/mutepilot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)](./tsconfig.base.json)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933.svg)](./Dockerfile)
[![Release](https://img.shields.io/github/v/release/yangdw2024/mutepilot?style=flat-square&color=2563eb&label=Release)](https://github.com/yangdw2024/mutepilot/releases) [![Website](https://img.shields.io/badge/Website-Live_Portal-2563eb?style=flat-square&logo=githubpages&logoColor=white)](https://yangdw2024.github.io/mutepilot/) [![Platform](https://img.shields.io/badge/platform-Windows_%7C_macOS_%7C_Linux-475569?style=flat-square)](https://yangdw2024.github.io/mutepilot/)

English | [简体中文](./README.zh-CN.md)

---

Most group-chat bots interrupt active discussions, hallucinate over recalled messages, or leak cross-group data. **MutePilot** stays silent by default (`IGNORE > RECORD_ONLY > PROACTIVE`), silently distills decisions into policy-enforced memory, and gates every risky tool call behind deterministic guardrails and human-in-the-loop (HITL) approval.

## Architecture Overview

| Layer | Package | Key Capabilities |
|---|---|---|
| **Multi-IM & Creator Adapters** | `packages/core`, `packages/adapters/*`, `packages/adapter-douyin-mv3` | Unified `ChannelAdapter` & capability matrix (`ChannelCapabilities`) for **Feishu** (`@larksuiteoapi/node-sdk` WSClient + Card 2.0), **WeCom** (`WXBizMsgCrypt` AES-256-CBC), **DingTalk** (HMAC-SHA256 + AI Card), WeChat fallback, and **Douyin Creator Center** (zero-Playwright Chrome MV3 extension + `127.0.0.1:18766` SQLite idempotent patrol daemon + one-time HMAC dispatch receipts) |
| **Debounce & Compression** | `packages/engine` | Adaptive idle windows, `generationId` optimistic lock on message recall, high-density L1 DSL + untrusted XML isolation (`<image_ocr>`, `<untrusted_external_payload>`) |
| **L0/L1 Gatekeeper** | `packages/engine` | Zero-token L0 loop/cooldown filters, byte-static prompt-cached L1 classifier, 20–45s proactive observation window (auto-cancels when a human replies first), Shadow Mode |
| **3-Tier Isolated Memory** | `packages/memory` | L1 sliding window with recall tombstones, L2 episodic summaries, L3 versioned state machine (`ADD / UPDATE / SUPERSEDE / COMPLETE / REVOKED`), SQL `UNNEST` scope isolation + `pgvector` cosine retrieval |
| **Governance & HITL** | `packages/governance`, `packages/tools` | T0–T3 `ToolPolicyGuard`, external-group hard sandbox, SQL read-only guard, indirect-injection taint escalation, Output DLP auto-downgrade, HMAC-signed H5 approval, SHA-256 hash-chained audit logs, Redis Lua atomic budget circuit breaker (`GREEN → YELLOW → ORANGE → RED`) |
| **Gateway & Redteam CI** | `apps/gateway`, `apps/eval-cli` | Hono HTTP gateway, zero-CDN interactive **Web Playground**, and 28-case golden redteam CI gate (14 enterprise group cases + 14 Douyin public comment-section cases) |

## Quick Start

```bash
pnpm install
pnpm typecheck && pnpm test
pnpm eval:redteam          # 14-case security & anti-interruption CI gate
pnpm demo:e2e              # End-to-end scenario walkthrough
```

### Interactive Web Playground (Zero Credentials)

Test multi-persona chats, message recalls, OCR prompt-injection attacks, HITL card approvals, budget circuit breaking, and SHA-256 audit verification directly in your browser:

```bash
pnpm dev:playground
# Open localhost:8787/playground
```

### Production Deployment (Docker Compose)

Copy `.env.example` to `.env` to enable live LLM (`LLM_API_KEY`), Feishu WebSocket (`FEISHU_APP_SECRET`), WeCom (`WECOM_*`), or DingTalk (`DINGTALK_APP_SECRET`), then start the full stack (Gateway + PostgreSQL/pgvector + Redis + MinIO + Jaeger):

```bash
cp .env.example .env
docker compose -f infra/docker-compose.yml up --build -d
```

Without `DATABASE_URL` or `REDIS_URL`, MutePilot automatically boots in zero-dependency in-memory mode for local development.

## Live LLM Redteam Evaluation

```bash
# Auto-loads .env; supports bounded concurrency, <think> tag stripping & Prompt Cache hit rate reporting
pnpm eval:redteam -- --concurrency=3 --timeout=15000
```

## License

[MIT](./LICENSE) © 2026 yangdw2024

---

## Governance & Resources

- **Interactive Website**: [https://yangdw2024.github.io/mutepilot/](https://yangdw2024.github.io/mutepilot/)
- **Trust & Policies**: [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Changelog](CHANGELOG.md)
