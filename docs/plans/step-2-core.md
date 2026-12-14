# Step 2 执行计划：核心引擎与 10 条安全不变量（`@fkb/core` + `@fkb/eval`）

> **状态**：Done（2026-12-14）
> **目标**：在不接入网络的前提下，完整落地确定性规则引擎、6 个 MCP 工具业务内核、P3 会话回显、P4 冷冻态、P5 批次配额回滚、P6 编码边界与防注入包裹，并在 `@fkb/eval` 中跑通 **INV-01 ~ INV-10 100% 全绿**。

## 交付清单与状态

### 1. `@fkb/core`（确定性核心引擎，零大模型调用）
- [x] `canAccessSpace`（用户权限 ∩ 凭证 `allowed_audiences` ∩ `workspace_whitelist`）
- [x] `wrapUntrustedData`（`packages/core/src/untrusted.ts`：`[[UNTRUSTED_DATA_BEGIN by="{user_id}"]]...[[UNTRUSTED_DATA_END]]` 防注入包裹）
- [x] `SessionEchoCache`（`packages/core/src/session-echo.ts`：v1.1 P3 进程内 ≤ 100 条、AES-256-GCM 临时密钥加密、绑 `user_id + client_id`、TTL 30 分钟到期/驱逐清零、绝不落盘、裁决去重）
- [x] 确定性 L2 熔断检测器（`packages/core/src/l2-detector.ts`：`sensitivity_hint === 'L2'` 或金融/医疗/私密居住/凭证订阅关键词规则）
- [x] 确定性规则引擎 `evaluateProposalRoute`（`packages/core/src/rules-engine.ts`：`SENSITIVITY_FUSE` > `DESTRUCTIVE` > `CONFLICT` > `HIGH_IMPORTANCE` > `QUOTA_CIRCUIT_BREAK` > `DRY_RUN_AUTO` > `AUTO_COMMIT`，含 P4 红线禁冻、P5 配额熔断、P6 `workspace/coding` scope 约束）
- [x] `FkbCoreEngine`（`packages/core/src/engine.ts`）：完整实现 6 工具（`context`、`search`、`get`、`capture`、`propose`、`request_access`）及管理面支撑方法（`approveTicket`、`rollbackBatch`、`adminDeleteEntry`）

### 2. `@fkb/eval`（十条安全不变量自动化验证）
- [x] `assertZeroDiskLeak` 全盘二进制扫描工具（`packages/eval/src/disk-scan.ts`）
- [x] `invariants.test.ts` 完整覆盖 **INV-01 ~ INV-10**（含 10 并发幂等、跨凭证空间隔离、实体 5+1+1 切片投影、票据夹带拒止与审计哈希链、删库无损重建等）

## 阶段验收结果

- `pnpm clean && pnpm typecheck && pnpm test`：全绿（6 个子包编译通过，8 个测试文件 **42/42** 用例 100% 通过，其中 **INV-01 ~ INV-10 全部通过**）。
