# Family Knowledge Base (FKB)

家庭私有、跨模型、自托管知识库 MCP 服务。面向多 Agent 客户端（Codex、Gemini、WorkBuddy、DeepSeek harness、Muse 等），解决切换模型时反复同步家庭事实、偏好、决策、台账与目标的痛点。

## 核心约束（不可违背）

- **仅 6 个 MCP 工具**：`context`、`search`、`get`、`capture`、`propose`、`request_access`（严禁新增第 7 个工具）。
- **服务端 100% 零大模型调用**：所有整理与摘要由外部管家 Agent（如 Muse）发起，服务端仅执行确定性规则引擎、权限过滤、加密与索引。
- **纯 Bearer 鉴权**：不自建 OAuth 授权服务器；每客户端独立高熵 Token（仅存 SHA-256 摘要），支持独立限流、空间收窄与即时吊销。
- **单进程独占写主权**：Node 22 LTS 单进程独占读写数据目录（本地 Git 真源 + `age` 加密区 + 月分片 JSONL + 双 SQLite + CAS 附件），不推 GitHub，每日 Restic 异地加密备份至阿里云 OSS。
- **低资源稳态运行**：针对阿里云 2C2G 环境优化（无 C++ 重编译依赖、无本地 embedding 模型、内存上限管控）。

## 目录结构

```text
fkb/
├── packages/
│   ├── schema/    # 零 IO：Zod 数据契约、6 工具入参出参、错误码
│   ├── crypto/    # 零业务：age 密钥环（公钥常驻写/私钥内存解）、L3 强特征拒止
│   ├── storage/   # Git 原子事务、JSONL 月分片压实、双 SQLite、CAS 附件、中文预分词
│   ├── core/      # RBAC + 凭证空间收窄、熔断、80% 自动流转、实体切片、三层召回
│   └── eval/      # 10 条安全不变量测试 + 种子集 (src/fixtures/) + 20 题回归驱动器
├── apps/
│   └── server/    # 极薄宿主：Hono (/mcp、附件上传、SSR + Tailwind Admin UI) + 运维 CLI (src/cli/)
├── ops/           # 纯静态配置与零 Node 依赖脚本：compose、systemd、caddy、Canonical SKILL、离线逃生包
├── docs/          # 项目文档体系（含未改动的原始归档交接包）
├── Dockerfile     # 多阶段 Node 22 容器构建镜像
└── CHANGELOG.md   # 版本变更日志（v1.8.0 起）
```

## 快速开始

环境要求：Node.js `>= 22.0.0`、pnpm。

```bash
# 安装依赖
pnpm install

# 全仓编译（按依赖拓扑排序）
pnpm build

# 类型检查
pnpm typecheck

# 运行单元测试
pnpm test

# 启动开发服务（MCP 默认 127.0.0.1:8787，管理控制台默认 127.0.0.1:8788）
pnpm --filter @fkb/server dev
```

生产单机部署支持原生 `systemd` 与硬加固 Docker Compose（`Dockerfile` + `ops/compose/compose.yaml`），包含多因子个人账号登录（TOTP + 可信设备）、只读启动预检、优雅停机排空与 Restic 异地加密备份，详见 [2C2G 部署与容器化手册](./docs/runbooks/deployment-2c2g.md)。

## 文档导航

- **Agent / 贡献者开发指南**：[AGENTS.md](./AGENTS.md) · **版本变更日志**：[CHANGELOG.md](./CHANGELOG.md)
- **文档体系与代码同步规范**：[docs/README.md](./docs/README.md)
  - `docs/specs/`（当前真源规范）：[架构与管理面](./docs/specs/architecture.md) · [数据模型](./docs/specs/data-model.md) · [双 SQLite 与存储格式](./docs/specs/storage-schema.md) · [MCP 六工具契约](./docs/specs/mcp-contract.md) · [安全不变量](./docs/specs/security-invariants.md) · [种子与 20 题验收矩阵](./docs/specs/eval-matrix.md)
  - `docs/adr/`（架构决策记录）：[ADR 索引](./docs/adr/README.md) · [ADR-0001 核心基线](./docs/adr/0001-core-architecture-baseline.md) · [ADR-0002 大管家三能力位与常驻 L2 读](./docs/adr/0002-steward-arbitration-and-l2-residency.md)
  - `docs/plans/`（路线图与迭代计划）：[总路线图](./docs/plans/roadmap.md) · [Step 1 底座](./docs/plans/step-1-foundation.md) · [v1.1 韧性补丁](./docs/plans/v1.1-resilience-patches.md) · [v1.5 待办看板](./docs/plans/v1.5-todo-management.md) · [v1.6 多因子认证](./docs/plans/v1.6-mfa-authentication.md) · [v1.7 容器化部署](./docs/plans/v1.7-container-deployment.md) · [v1.8 大管家治理](./docs/plans/v1.8-mcp-steward-governance.md)
  - `docs/runbooks/`（运维与接入 SOP）：[2C2G 部署](./docs/runbooks/deployment-2c2g.md) · [客户端接入与 Skill 编译](./docs/runbooks/client-onboarding.md) · [备份与离线逃生](./docs/runbooks/backup-and-restore.md) · [熔断与整批回滚](./docs/runbooks/incident-and-rollback.md)
  - `docs/archive/`（只读归档）：[原始交接包](./docs/archive/FKB-详细交接包-完整版.md)
