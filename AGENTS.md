# AGENTS.md — FKB 工程协作与约束指南

本文件为所有参与 `fkb` 仓库开发的 AI Agent 与人类开发者提供最高优先级的工程约束、架构红线与验证流程。改动任何代码前请先阅读本文件与对应的 `docs/` 文档。

## 1. 不可逾越的架构红线

1. **禁止新增第 7 个 MCP 工具**：MCP 暴露面严格固定为 `context`、`search`、`get`、`capture`、`propose`、`request_access`。新能力只能收敛进既有工具参数或服务端管理面/离线脚本。
2. **服务端零大模型调用**：`packages/*` 与 `apps/server` 内严禁接入任何 LLM SDK 或发起隐式大模型 HTTP 请求。所有流转决策必须由确定性规则引擎完成。
3. **纯 Bearer 鉴权**：不引入 OAuth 2.1 AS / PKCE / `/.well-known/*`。Token 仅存 SHA-256 摘要，比对必须使用常量时间比较（`timingSafeEqual`）。
4. **单向依赖拓扑**：严禁循环依赖或越层导入：
   ```text
   @fkb/schema (零 IO)
   @fkb/crypto (零业务)
        ↓
   @fkb/storage (依赖 schema, crypto)
        ↓
   @fkb/core    (依赖 schema, crypto, storage)
        ↓
   @fkb/server / @fkb/eval
   ```
5. **文档演进分层与归档只读**：`docs/archive/` 下的历史交接包为只读归档，**严禁修改**。架构或契约演进请按职责更新：`docs/specs/`（同步最新规范）、`docs/adr/`（追加决策记录，不篡改旧 ADR）、`docs/plans/`（阶段/版本计划）、`docs/runbooks/`（运维 SOP）。

## 2. 安全与隐私硬不变量（改代码必查）

任何涉及存储、检索、日志、缓存、鉴权的改动都不得破坏以下底线（详见 [docs/specs/security-invariants.md](./docs/specs/security-invariants.md)）：

- **INV-01（L3 零落盘）**：`detectL3Violation` 必须在任何磁盘写入、SQLite 插入、审计/应用日志打印**之前**同步执行；命中即内存硬拒，全盘零字节残留。
- **INV-02（锁态可写）**：`VaultKeyring` 在 `LOCKED` 状态下必须仍能调用 `sealToArmored()` 使用公钥加密落盘 L2 熔断/提案，不阻塞日常写入。
- **INV-03（索引零泄露）**：`index.sqlite` 的 `entries_meta.body_plain`、`ext_json` 及 `entries_fts` 中严禁出现任何 L2 明文；`idempotency_store` 严禁缓存 L2 明文响应，`req_hash` 使用 HMAC。
- **INV-04（双重空间隔离）**：所有读写路径必须经过 `canAccessSpace(ctx, target)` 求值（用户权限 ∩ 凭证 `allowed_audiences` ∩ `workspace_whitelist`）。日常接口中 admin 同样不得跨读他人 `private`。
- **INV-05（实体切片投影）**：实体页按调用方权限动态过滤组装 L1 条目；禁止因关联了 L2 或他人私有条目导致整页不可见。
- **INV-06（票据防越权复用与常驻 L2 边界）**：持票 L2 `get` 必须同时校验票据 `APPROVED`、未过期、`client_id` 匹配、`target_ids` 白名单覆盖全部请求 ID、`used_reads < max_reads` 及 Keyring 已解锁，夹带任一未授权 ID 整单拒绝并记审计；按 [ADR-0002](./docs/adr/0002-steward-arbitration-and-l2-residency.md)，仅有效管理员显式开启 `can_read_l2=1` 的凭证在 `UNLOCKED` 且非受限态下可在管辖裁决空间免票读取 L2（记 `STEWARD_L2_READ` / `PROPOSAL_L2_PREVIEWED` 审计，严禁触达他人 `private`）。
- **INV-07（三布尔位分级与模式 B 强验证）**：按 [ADR-0002](./docs/adr/0002-steward-arbitration-and-l2-residency.md)，普通整理端（`can_curate=1, can_arbitrate=0`）仍无审批、无删除、无常驻 L2 读；仅有效管理员显式授予 `can_arbitrate=1` 的凭证可通过 `propose` / `request_access` 审批管辖空间内提案与本人裁决票据（防盲批 `review_digest` 校验），批票与既有 L2 `deprecate`/`merge_entity` 强制执行模式 B 个人 6 位 TOTP；密钥、账号、凭证、灾备与 Git 回滚控制面永不走 MCP。
- **INV-08 / INV-09 / INV-10**：删除/回滚传播清理索引与切片；幂等 + 读己之写；删除 `index.sqlite` 后可无损重建且不影响 `control.sqlite`。

## 3. 编码与技术栈规范

- **运行时与模块**：Node 22 LTS、纯 ESM（`"type": "module"`、`moduleResolution: "NodeNext"`，相对导入必须带 `.js` 后缀）。
- **TypeScript 严格模式**：继承 `tsconfig.base.json`（`strict: true`、`noUncheckedIndexedAccess: true`、`composite: true`）。
- **契约先行**：所有外部入参、frontmatter、工具载荷均在 `@fkb/schema` 用 Zod 定义；时间字段统一 `z.string().datetime({ offset: true })`（保留时区）；`ext` 必须按 `sensitivity × type` 判别校验。
- **SQLite 与分词**：使用 `better-sqlite3`（WAL 模式、`synchronous=NORMAL`、`foreign_keys=ON`）；中文全文检索统一通过 `@fkb/storage` 的 `tokenizeForFtsIndex` / `buildSafeFtsMatchQuery`（基于 `Intl.Segmenter('zh-CN')`）。
- **防注入边界**：向 Agent 返回未归档流水或非本用户自由文本时，必须包裹 `[[UNTRUSTED_DATA_BEGIN by="{user_id}"]]...[[UNTRUSTED_DATA_END]]`。
- **2C2G 友好**：禁止引入重量级原生 C++ 编译依赖或本地 embedding 推理库。
- **模块化与单文件体量控制**：按职责边界拆分高内聚子模块，禁止将多组正交职责堆叠为上千行的大单文件（新增或重构的业务源码与测试文件建议控制在 400–500 行以内，超出时按领域/流程拆分子模块并保持单向无环导入）。
- **目录物理边界**：
  - `ops/` 仅存放纯静态部署配置与零 Node 依赖的 POSIX Shell 脚本（`systemd/`、`caddy/`、`break-glass/`、`skill/SKILL.canonical.md`），**禁止在 `ops/` 下放 `.ts` 代码**。
  - 所有 TypeScript 运维命令行（`reconcile`、`bootstrap`、`init-vault`、`compile-skill`、`admin-auth`、`backup-request`）统一放在 `apps/server/src/cli/`，随服务编译至 `dist/cli/*.js` 供生产环境直接用 `node` 执行。
  - 所有子包严格保持 `src/` 单根结构（如测试种子统一放在 `packages/eval/src/fixtures/`，禁止建在 `src/` 之外破坏 `rootDir`）。

## 4. 变更后的必跑验证

每次提交或交付前，必须确保以下命令全部通过：

```bash
pnpm build      # 校验全仓 TypeScript 编译与项目引用
pnpm test       # 运行 Vitest 单元测试与不变量测试
```

如改动了代码、存储格式、工具契约或运维配置，必须按 [docs/README.md 第 2 节（代码 ↔ 文档必改同步矩阵）](./docs/README.md) 同步更新对应文档与测试用例。

## 5. 文档与代码索引

- 文档演进规范与代码同步矩阵：[docs/README.md](./docs/README.md)
- 系统真源规范（`docs/specs/`）：[architecture.md](./docs/specs/architecture.md) · [data-model.md](./docs/specs/data-model.md) · [storage-schema.md](./docs/specs/storage-schema.md) · [mcp-contract.md](./docs/specs/mcp-contract.md) · [security-invariants.md](./docs/specs/security-invariants.md) · [eval-matrix.md](./docs/specs/eval-matrix.md)
- 架构决策记录（`docs/adr/`）：[ADR 索引](./docs/adr/README.md) · [ADR-0001](./docs/adr/0001-core-architecture-baseline.md) · [ADR-0002](./docs/adr/0002-steward-arbitration-and-l2-residency.md)
- 路线图与迭代计划（`docs/plans/`）：[roadmap.md](./docs/plans/roadmap.md) · [step-1-foundation.md](./docs/plans/step-1-foundation.md) · [v1.1-resilience-patches.md](./docs/plans/v1.1-resilience-patches.md) · [v1.8-mcp-steward-governance.md](./docs/plans/v1.8-mcp-steward-governance.md)
- 运维与接入手册（`docs/runbooks/`）：[deployment-2c2g.md](./docs/runbooks/deployment-2c2g.md) · [client-onboarding.md](./docs/runbooks/client-onboarding.md) · [backup-and-restore.md](./docs/runbooks/backup-and-restore.md) · [incident-and-rollback.md](./docs/runbooks/incident-and-rollback.md)
- Canonical Skill 母版：[ops/skill/SKILL.canonical.md](./ops/skill/SKILL.canonical.md)
