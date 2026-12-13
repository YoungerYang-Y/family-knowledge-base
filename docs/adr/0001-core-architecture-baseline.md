# ADR-0001：核心架构基线与五条不可逾越红线

- 状态：Accepted
- 日期：2026-12-13
- 来源：[原始交接包](../archive/FKB-详细交接包-完整版.md)

## 背景

FKB 需在阿里云 2C2G 有限资源下，为多款异构 Agent 客户端（Codex、Gemini、WorkBuddy、DeepSeek harness、Muse）提供家庭私有、跨模型、强权限隔离的知识库服务，同时兼顾运维复杂度与长期离线可救灾性。

## 决策

1. **严格固定 6 个 MCP 工具**：`context`、`search`、`get`、`capture`、`propose`、`request_access`。不新增第 7 个工具，控制模型选错率与上下文 Token 开销。
2. **服务端 100% 零大模型调用**：所有整理、汇总由外部管家 Agent 驱动；服务端仅做确定性规则引擎分流、权限校验、加密与索引。
3. **纯 Bearer 鉴权（砍 OAuth 2.1 AS）**：经实测 Muse（安全凭证库注入 Bearer）与 WorkBuddy（`mcp.json` headers Bearer）均原生支持静态 Bearer，第一版不建 OAuth AS / PKCE / `/.well-known/*`，每客户端独立高熵 Token（仅存 SHA-256）。
4. **单进程独占写 + 三态分离存储**：Node 22 LTS 单进程独占读写本地 Git 真源、月分片 JSONL、`age` 加密区与双 SQLite（`control.sqlite` 控制面 + 可无损重建的 `index.sqlite` 派生索引），数据不进 GitHub，通过 Restic 异地加密备份至阿里云 OSS。
5. **非对称 L2 加密（`age-encryption`）**：公钥常驻 `vault.json` 保证重启 `LOCKED` 态仍可写入 L2 熔断/提案（INV-02），私钥经主口令保护仅在管理员解锁后以掩码形式驻留内存，兼容标准 `age` CLI 离线救灾。

## 后果与权衡

- **收益**：2C2G 内存占用可控（RSS ~150MB）、零外部模型账单耦合、无文件锁竞争、离线逃生不依赖 Node/FKB 代码。
- **代价**：客户端若未来强制 OAuth 2.1，需新建 ADR 引入预注册模式（保持关闭公开动态注册）；单机单进程不追求水平扩展（家庭场景无需多副本）。
