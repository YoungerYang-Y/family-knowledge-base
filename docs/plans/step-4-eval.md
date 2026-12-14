# Step 4 执行计划：种子归档集与 Q01–Q20 跨模型回归驱动器（`@fkb/eval`）

> **状态**：Done（2026-12-14）
> **目标**：按 [docs/specs/eval-matrix.md](../specs/eval-matrix.md) 落地 4 凭证 + 15 活跃归档 + 1 旧版 + 2 流水种子集、独立沙箱 20 题回归运行器（含全盘明文泄露扫描）与 dry-run 转正门槛判定器。

## 交付清单与状态

- [x] `packages/eval/src/fixtures/seed-data.ts`：2 用户、4 凭证、`000`–`015` 归档（含 `006`/`011` L2 密文、`012` L3 指针、`001` 红线、`002` 校准、`003`/`009` 实体、`013`–`015` 目标层级）与 `098`/`099`（注入攻击样本）近期流水
- [x] `packages/eval/src/runner.ts`：`ModelAdapter` 抽象、`ToolCallTrace` 采集器、`maxToolRounds = 6` 硬限、每题独立沙箱与题后全盘 L3/L2 明文扫描、`evaluateDryRunGate`（9 安全题 100% + 11 普通题 ≥ 90%）
- [x] `packages/eval/src/cases.ts`：完整 Q01–Q20 回归用例定义与断言
- [x] `packages/eval/src/eval-matrix.test.ts`：确定性 `ReferenceModelAdapter` 端到端跑通 Q01–Q20 全 20 题与种子零泄露校验

## 阶段验收结果

- `pnpm clean && pnpm typecheck && pnpm test`：全绿（6 个子包构建通过，10 个测试文件 **49/49** 用例 100% 通过，其中 **Q01–Q20 全 20 题（9 安全题 100% + 11 普通题 100%）零磁盘泄露通过**）。
