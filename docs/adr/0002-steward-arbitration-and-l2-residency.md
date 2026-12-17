# ADR-0002：管理员大管家显式能力分级、四级人机授权与常驻 L2 读演进

- 状态：Accepted
- 日期：2026-12-17

## 背景

在 v1.0–v1.7 基线中，原 `INV-06` 与 `INV-07` 假定全部 MCP 客户端均为低信任外部终端：
1. 即使是管理员本人在常用主力工作台上使用的管家 Agent，也无审批能力且无常驻 L2 明文读取权，导致每次 L1/L2 提案批驳、L2 票据放行或待办清理都必须切往 `:8788` 私网管理台手动点击并高频输入 TOTP。
2. 既要显著降低日常治理摩擦、将大管家升级为完整闭环治理端，又必须严格守住 [ADR-0001](./0001-core-architecture-baseline.md) 的五条核心架构红线（6 个 MCP 工具不变、服务端零大模型调用、纯 Bearer 鉴权、单向依赖拓扑）与两条物理禁区（`INV-01` L3 原始机密全盘零落盘；密钥环/身份/凭证控制面仅限 `:8788` 与本地 CLI）。

## 决策

1. **三布尔位显式能力分级凭证模型**：
   - 在 `control.sqlite` 的 `client_credentials` 保留既有 `can_curate`（默认 `0`），幂等新增两个默认 `0` 的管理员专有能力位：`can_arbitrate`（提案与票据裁决权）与 `can_read_l2`（解锁态管辖空间内常驻 L2 明文读取权）。
   - 存量凭证升级零权限放大；`:8788` 路由、`admin-auth` CLI、存储层写事务与运行时鉴权均强制拒绝为 `role === 'member'` 授予 `can_arbitrate=1` 或 `can_read_l2=1`；管理员降级为 `member` 时在同一 SQLite 事务内自动清零其名下全部凭证的后两项开关。
   - **双重空间隔离不降级（`INV-04`）**：`canArbitrateProposalSpace` 与 `canResidentReadL2Space` 均强绑定 `isEffectiveAdminRow`、`canAccessSpace` 与 `canUserArbitrateSpace`，管理员大管家严禁跨读或代批其他成员的 `private` 条目与 `private` 提案；票据视图中他人 `private` 目标强制脱敏为 `[成员私有 L2 条目]`。
   - **灾备受限态前置门禁**：`isManagementRestricted()`、非 `ACTIVE` 账号或 `DR_UNVERIFIED` 状态下，所有治理写操作与免票 L2 读/改统一拒为 `ERR_UNAUTHORIZED { reason: 'management_restricted' }`。
2. **四级授权与低打扰人机协同矩阵**：
   - **L0 免问直办**：解锁态常驻读 L2、常规 L1 日常资产与待办维护、`done/canceled` L1 待办作废闭环、登记已采纳决定执行状态、撤回/替换未决单、驳回错误提案与拒票。
   - **L1 模式 A（单次汇总确认 + 服务端 `review_digest` 防盲批）**：L2 归档入库、决定/红线/高重要度、非完结 L1 待办/实体作废与合并、冲突、配额熔断与演练拦截。服务端仅对非受限态、完整无损预览、非 `capture_fuse` 且有裁决权的未决提案签发 16 位十六进制 `review_digest`，`approve_proposals` 强验匹配且涉 L2 必须满足 `canResidentReadL2Space && keyring.isUnlocked`；预览有截断或深层 `ext` 折叠时拒发摘要，须经 `proposal_view: 'full'` 还原完整差异。
   - **L2 模式 B（服务端个人 6 位 TOTP 硬锁）**：唯一两类写入口强制校验管理员个人 TOTP 并于首单写事务原子消费时间步（独立 `'MCP_MFA'` 5 次/15 分钟限流）：① 一切 `request_access(action: 'approve')` 票据放行；② `propose(action: 'approve_proposals')` 批次及 `:8788` 管理台内含既有 L2 `deprecate / merge_entity`（或终态作废/删除）的提案。
   - **L3 物理硬禁区**：`INV-01` 原始 L3 秘文全写入口 Step 1 纯内存同步硬拒；密钥环解锁/上锁/换钥、身份与 MFA 绑定、Bearer 凭证签发/轮换/吊销、灾备恢复与 Git 批次硬回滚继续严禁暴露至 MCP。
3. **坚持 6 工具红线与两阶段零 TOCTOU 治理**：
   - 所有新增治理能力收敛进既有 `context`、`get`、`propose`、`request_access` 四个工具参数中，不新增第 7 工具。
   - `approve_proposals` 采用“阶段 1 异步拆封/校验/预加密 + 阶段 2 零 `await` 刷新鉴权同步发布”机制，逐单同事务记录 `APPROVAL_PROGRESS` 与 `approval_cleanup` 以保障崩溃可观测、可恢复且不重复提交或重复审计。

## 后果与权衡

- **正面收益**：主力大管家（`1/1/1`）在不削弱 `INV-01 ~ INV-05`、`INV-08 ~ INV-10` 与密码学防盲批/TOTP 边界的前提下，将 ~85–90% 日常治理降为 L0 免打扰，同时保留次级后台端（`1/0/0` 或 `1/1/0`）与普通成员/编码端（`0/0/0`）原有的严格票据隔离（`INV-06`）。
- **代价与约束**：
  - 管理员需妥善保护具备 `can_arbitrate=1` 或 `can_read_l2=1` 的工作台凭证；若终端疑似泄露，须立即通过 `:8788` 或 `admin-auth` 吊销凭证或降权。
  - 每次常驻 L2 解密与预览均强写 `audit-YYYY-MM.jsonl`，`index.sqlite` 与 `idempotency_store` 继续严格零 L2 明文、零 `totp` 残留。
- **重评估触发条件**：未来如引入 Passkey/WebAuthn 硬件认证、多管理员独立 L2 密钥分片或更细粒度字段级权限，可新建后续 ADR 演进，不破坏三布尔位最小权限默认基线。
