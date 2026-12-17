# FKB 文档体系与演进规范

本目录按**变更频率与生命周期**划分，确保架构规范、历史决策、阶段计划与运维手册各自独立演进，且 **`specs/` + `runbooks/` 完全自包含（开发与运维无需回翻 `archive/`）**。

## 1. 目录结构与职责

| 目录 | 定位 | 演进规则 |
|---|---|---|
| [`specs/`](./specs/) | **当前系统真源规范**（Evergreen） | 随代码改动同步更新，顶部维护模块归属与落地状态 |
| [`adr/`](./adr/) | **架构决策记录**（Append-only） | 只追加不篡改历史；推翻旧决策时新建编号 ADR 并将旧 ADR 标为 `Superseded` |
| [`plans/`](./plans/) | **路线图与迭代计划**（Point-in-time） | 仅保留 `roadmap.md` 与当前活跃计划；阶段计划 `100%` 完结后移入 `plans/completed/` |
| [`runbooks/`](./runbooks/) | **运维、接入与应急 SOP** | 按操作场景拆分，命令与配置可直接复制执行 |
| [`archive/`](./archive/) | **历史归档**（只读） | **严禁修改**，仅作早期讨论历史溯源 |

## 2. 代码 ↔ 文档必改同步矩阵（防文档腐化）

任何代码 PR / 提交命中下表左侧变更时，**必须在同一次变更中更新右侧对应文档**：

| 代码 / 配置变更范围 | 必须同步更新的文档 |
|---|---|
| `packages/schema/`（Frontmatter、枚举、6 工具入参出参、错误码） | [`specs/data-model.md`](./specs/data-model.md)、[`specs/mcp-contract.md`](./specs/mcp-contract.md) |
| `packages/storage/`（SQLite 表/索引、Git 目录、`.sealed` / JSONL / CAS 格式） | [`specs/storage-schema.md`](./specs/storage-schema.md) |
| `packages/crypto/`、`packages/core/src/authz.ts`（密钥环、L3 检测、权限与熔断边界） | [`specs/security-invariants.md`](./specs/security-invariants.md) |
| `apps/server/`（含 `src/cli/`）、`Dockerfile`、`ops/compose/`、`ops/systemd/`、`ops/caddy/`、`ops/break-glass/` | [`specs/architecture.md`](./specs/architecture.md) 第 6 节及对应 [`runbooks/`](./runbooks/) |
| `ops/skill/` 或客户端适配策略 | [`runbooks/client-onboarding.md`](./runbooks/client-onboarding.md) |
| `packages/eval/`（种子集、不变量或 Q01–Q20 回归题增删改） | [`specs/eval-matrix.md`](./specs/eval-matrix.md) |
| 完成某个阶段子项 / 推翻既有技术选型 | 勾选 [`plans/`](./plans/) 进度；重大选型变更追加 [`adr/NNNN-*.md`](./adr/README.md) |

---

## 3. 全量文档导航

### 系统真源规范（`specs/`）
- [architecture.md](./specs/architecture.md) — 运行拓扑、Monorepo 分层、磁盘布局、双重空间权限、三层召回、HTTP 与管理面四模块契约
- [data-model.md](./specs/data-model.md) — 内容模型、Frontmatter 契约、L2/L3 领域切分表、生命周期与确定性规则引擎
- [storage-schema.md](./specs/storage-schema.md) — `control.sqlite` / `index.sqlite` 完整 DDL，Git / `age` / JSONL / 审计哈希链 / CAS 物理格式
- [mcp-contract.md](./specs/mcp-contract.md) — 六工具精确入参行为、不可信数据防注入边界、核心错误码
- [security-invariants.md](./specs/security-invariants.md) — INV-01 ~ INV-10 硬不变量、`VaultKeyring`、L3 检测与 P2 防误杀、P3 会话回显
- [eval-matrix.md](./specs/eval-matrix.md) — 4 类标准测试凭证、15+2 种子数据集、Q01–Q20 跨模型验收矩阵

### 架构决策记录（`adr/`）
- [README.md](./adr/README.md) — ADR 索引与新建模板
- [0001-core-architecture-baseline.md](./adr/0001-core-architecture-baseline.md) — 五条核心架构红线基线决策
- [0002-steward-arbitration-and-l2-residency.md](./adr/0002-steward-arbitration-and-l2-residency.md) — v1.8 三布尔位凭证能力模型、MCP 审批权与解锁态常驻 L2 读（演进 INV-06/INV-07）

### 路线图与迭代计划（`plans/`）
- [roadmap.md](./plans/roadmap.md) — Step 1–4 实施里程碑、dry-run 转正四项硬指标、待定决策台账
- [pre-deployment-review.md](./plans/pre-deployment-review.md) — 上线前问题清单、复核证据与修复验收条件
- [step-1-foundation.md](./plans/step-1-foundation.md) — Step 1 底座（已完成）
- [step-2-core.md](./plans/step-2-core.md) — Step 2 核心引擎与 10 条安全不变量（已完成）
- [step-3-server.md](./plans/step-3-server.md) — Step 3 服务组装、管理面与运维 CLI（已完成）
- [step-4-eval.md](./plans/step-4-eval.md) — Step 4 15+2 种子归档集与 Q01–Q20 跨模型回归运行器（已完成）
- [v1.1-resilience-patches.md](./plans/v1.1-resilience-patches.md) — v1.1 韧性补丁（P1–P8）落点与状态追踪
- [memory-retrieval-evolution.md](./plans/memory-retrieval-evolution.md) — v1.2–v1.4 长期记忆与召回规划草案，涵盖时间有效性、知识性质、观察证据与 M01–M12 评测
- [memory-retrieval-review.md](./plans/memory-retrieval-review.md) — 长期记忆与召回实施复核，含审批与管理端问题、证据和修复验收条件
- [v1.5-todo-management.md](./plans/v1.5-todo-management.md) — v1.5 待办事项、四象限与管理台轻量看板（已完成）
- [v1.6-mfa-authentication.md](./plans/v1.6-mfa-authentication.md) — v1.6 管理面多因子登录、账号激活与恢复、可信设备和存量迁移（已完成，全量自动化验收通过）
- [v1.7-container-deployment.md](./plans/v1.7-container-deployment.md) — v1.7 单机 Docker Compose 部署、Tailscale 私网接入、在线备份与升级回滚（代码与本地模拟验收已完成，待目标 ECS/真机/OSS 实测）
- [v1.6-v1.7-implementation-review.md](./plans/v1.6-v1.7-implementation-review.md) — v1.6–v1.7 实施审查清单，记录 12 项问题的证据与修复验收条件
- [v1.8-mcp-steward-governance.md](./plans/v1.8-mcp-steward-governance.md) — v1.8 大管家审批与日常治理方案（已实施并通过全量自动化验收）

### 运维与接入手册（`runbooks/`）
- [deployment-2c2g.md](./runbooks/deployment-2c2g.md) — 阿里云 2C2G 部署、内存防 OOM、systemd 与 Caddy 配置
- [client-onboarding.md](./runbooks/client-onboarding.md) — Canonical Skill 三档（`daily/steward/arbiter`）与 8 组合能力位编译规则、凭证热编辑与多端接入要点
- [backup-and-restore.md](./runbooks/backup-and-restore.md) — Restic → OSS 每日备份、`index.sqlite` 无损重建、P8 离线逃生包演练
- [incident-and-rollback.md](./runbooks/incident-and-rollback.md) — P5 管家配额熔断、整批逆序回滚与巡检告警处置

### 只读历史归档（`archive/`）
- [FKB-详细交接包-完整版.md](./archive/FKB-详细交接包-完整版.md) — 2026-12-13 定版汇编原文（原封不动，仅作历史溯源）
