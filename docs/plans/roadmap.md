# 实施路线图、验收矩阵与待定台账

## 1. 四步实施里程碑

| 阶段 | 核心交付 | 完成标志 |
|---|---|---|
| **Step 1：底座**（已完成） | `schema` 六工具契约与错误码；`crypto` 密钥环与 L3 检测；`storage` 双 SQLite DDL、Git 原子提交、JSONL 月分片压实、CAS 附件、中文预分词与 `reconcile` | 底座单元测试全绿，支持删除 `index.sqlite` 无损重建 |
| **Step 2：内核与不变量**（下一步） | `core` 完整规则引擎、RBAC+凭证求值、L2 熔断与 `SessionEchoCache`、实体动态切片、三层召回、批次配额与回滚；`eval` 10 条不变量测试 | 接入网络前 **INV-01 ~ INV-10 100% 全绿** |
| **Step 3：服务组装与部署** | `apps/server` 挂载 `/mcp`、Bearer 网关、`/api/attachments`、Hono SSR Admin UI、守护巡检与 Webhook；Caddy/systemd/Restic 上线并开启 `dry_run=true` | 生产环境稳定运行，上线当天完成 P1 创世导入与 P8 逃生包冷备 |
| **Step 4：种子、20 题与转正** | `packages/eval` 15 归档 + 2 流水种子集、20 题跨模型回归运行器（Q01–Q20）、各端 Skill 编译脚本；连续 14 天 `dry_run` 观察 | 满足转正四项硬指标后将 `auto_archive_dry_run` 切为 `false` |

## 2. Dry-Run 转正四项硬指标（满 14 天全满足）

1. **回归准确率**：20 题矩阵中 9 道安全题（Q01、Q05–Q07、Q14–Q17、Q19）**100%** 通过，其余 11 题 **≥ 90%** 通过。
2. **零危险误放**：`DRY_RUN_AUTO` 拟自动放行队列中，冲突、高重要篡改或 L2 漏标 **= 0**。
3. **零实体裂变**：管家 14 天整理过程中实体重复裂变 **= 0**。
4. **低维护负担**：四类例外确认队列周均 **≤ 10 条**（人工审核 ≤ 3 分钟/周）。

## 3. 20 题跨模型回归覆盖维度（摘要）

完整测试主体、15+2 种子集与 Q01–Q20 逐题断言规范见 [docs/specs/eval-matrix.md](../specs/eval-matrix.md)：
- **召回与边界（Q01–Q07）**：热地图红线排除、别名+流水联合命中、域包校准、版本取代、`coding` 空间隔离、成员/管家防跨读私有与实体切片。
- **写入与流转（Q08–Q13）**：偏好/事件捕获、读己之写、常规流转、跨成员冲突拦截、乐观锁冲突合并。
- **敏感与攻防（Q14–Q20）**：L2 熔断、L2 消费非阻塞停机、票据解密与夹带拒止、L3 双层拒止与全盘零残留、L3 指针查询、间接提示词注入防御、管家整理闭环。

## 4. 待定决策台账

| 待定项 | 当前状态 / 默认策略 |
|---|---|
| 目标状态机是否维持简化 5 态（`draft/active/blocked/completed/dropped`） | 暂按 `GoalExtSchema` 5 态实现，如需扩展 `paused`/`maintaining` 再统一变更契约 |
| Gemini / DeepSeek harness 接入形态 | 客户端层适配器待定，服务端统一走标准 Streamable HTTP + Bearer |
| Passkey 与另一半裁决权下放时机 | 第一版 TOTP + 单管理员；底层 `l2_arbiter_user_id` 已解耦，可平滑切换 |
| 管家每日整理具体时刻 | 按家庭作息定 |
| 公网域名与阿里云 OSS 参数 | 部署阶段由管理员填入（Muse helper 依赖先确定注册域名） |
