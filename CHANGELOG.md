# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.8.0] - 2026-12-17

首个正式发布版本（整合完整需求演进能力 v1.0 – v1.8）。

### 核心特性
- **固定 6 工具 MCP 接口**（`/mcp` Streamable HTTP）：严格暴露 `context`、`search`、`get`、`capture`、`propose`、`request_access`，服务端 100% 零大模型调用，所有流转由确定性规则引擎完成。
- **三层知识召回与长期记忆演进**：支持热地图（≤ 1500 字）、问题场景域包（`question_pack`）、FTS5 中文预分词（`Intl.Segmenter`）检索、时点快照（`as_of` / `revisions`）、带证据观察（`observation`）与实体一跳关系。
- **L1 / L2 / L3 分级安全不变量（INV-01 ~ INV-10）**：L3 强特征内存硬拒零落盘；L2 `age` 信封加密（锁态可写、解锁可查、持票限时限次读取）；双重空间隔离（用户角色 ∩ 凭证 `allowed_audiences` ∩ `workspace_whitelist`）与不可信数据边界包装。
- **待办事项与四象限看板**：支持 `backlog / todo / doing / done / canceled` 状态流转与 Q1–Q4 四象限管理、`Asia/Shanghai` 截止徽章、检查清单步骤勾选及管理台拖拽操作。
- **大管家三布尔位治理与四级授权（ADR-0002）**：基于 `can_curate` / `can_arbitrate` / `can_read_l2` 能力组合位实现自动编译三档 Skill（`daily` / `steward` / `arbiter`）、防盲批 `review_digest`、两阶段无 TOCTOU 批量审批（`approval_cleanup` 故障自愈）、双实体合并（`merge_entity`）与 Mode B 个人 TOTP 高危校验。

### 安全与管理控制台（`:8788`）
- **个人账号与多因子认证**：基于独立加密认证密钥的个人密码 + RFC 6238 TOTP 两步登录、普通成员 30 天固定期可信设备、8 小时服务端会话、一次性激活/重置/恢复码与 CLI 应急恢复。
- **SSR 控制台全页布局优化**：收敛侧栏与主视图宽度、解除成员/凭证与安全/运维双表并排挤压、升级审批队列与 Diff 宽屏对照、两层收纳待办与知识条目筛选栏并修复折叠跳格。

### 部署与运维
- **双部署形态与离线逃生**：同时支持原生 `systemd` 与硬加固单机 Docker Compose（`read_only: true`、`cap_drop: [ALL]`、只读启动预检、优雅停机排空、`systemd`/`compose` 双模式 Restic 异地加密备份与零 Node 离线逃生包）。
- **发版依赖升级与安全清零**：全仓升级至 Zod v4（`^4.6.7`）、`better-sqlite3`（`^13.2.0`）、`@hono/node-server`（`^2.1.13`）、Vitest v5（`^5.1.2`）与 `tsx`（`^4.23.16`），清零已知 npm 安全通告并统一包版本至 `1.8.0`。
