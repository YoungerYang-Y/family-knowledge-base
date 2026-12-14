# Step 3 执行计划：服务组装、管理面与运维 CLI（`@fkb/server`）

> **状态**：Done（2026-12-14）
> **目标**：将 Step 2 已验证的 `FkbCoreEngine` 装配为完整的单进程生产服务（公网面 `:8787` + 本地管理面 `:8788`），补齐纯 Bearer 网关、附件 L3 拦截上传、Hono SSR 管理面四模块、守护巡检/Webhook 及 `init-vault` / `bootstrap` (P1) / `compile-skill` 运维 CLI。

## 交付清单与状态

### 1. 公网接入面（`:8787`）
- [x] 纯 Bearer 鉴权网关与滑动窗口限流（`auth-gateway.ts`：SHA-256 + `timingSafeEqual`、RPM 与日写配额）
- [x] MCP Streamable HTTP 端点（`mcp-handler.ts`：`POST /mcp`，严格暴露 6 个工具，零新增第 7 工具）
- [x] 附件上传端点（`attachments.ts`：`POST /api/attachments`，≤ 20MB、MIME 白名单、文件名与内容 L3 硬拦截、CAS 去重）
- [x] 存活探针 `GET /health` 与 `SIGTERM`/`SIGINT` 优雅停机（锁定 Keyring 清零内存 + 关闭双 SQLite）

### 2. 管理面四模块（`127.0.0.1:8788`，Hono SSR 零前端构建）
- [x] RFC 6238 TOTP 实现（纯 `node:crypto`）与 5 次失败 IP 封禁（`totp.ts`）
- [x] 管理面四模块（`admin-app.ts`）：L2 密钥环解锁/清零、三行审批卡同意/拒绝（含折叠载荷）、TOTP 签发 15 分钟限次票据、凭证吊销/`dry_run` 开关/整批逆序回滚

### 3. 守护巡检与运维 CLI（`apps/server/src/cli/`）
- [x] 巡检与境内 Webhook 通知抽象（`patrol.ts`：管家失联 > 48h、队列 > 15 或 > 7 天、L3 指针到期预警、飞书/企微/Bark 模板）
- [x] `init-vault.ts`（初始化 `vault.json`、管理员与初始 Bearer 凭证、`dry_run=true`）
- [x] `bootstrap.ts`（v1.1 P1：离线创世导入、`--dry-run`、L3 中止报路径、L2 直封 `archived`、唯一创世 commit、防重跑）
- [x] `compile-skill.ts`（按 `daily` / `steward` 编译 `ops/skill/SKILL.canonical.md`）
- [x] 端到端集成测试（`apps/server/src/server.test.ts`）

## 阶段验收结果

- `pnpm clean && pnpm typecheck && pnpm test`：全绿（6 个子包编译通过，9 个测试文件 **47/47** 用例 100% 通过）。
