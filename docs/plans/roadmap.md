# 实施路线图、验收矩阵与待定台账

## 1. 四步实施里程碑

| 阶段 | 核心交付 | 完成标志 |
|---|---|---|
| **Step 1：底座**（已完成） | `schema` 六工具契约与错误码；`crypto` 密钥环与 L3 检测；`storage` 双 SQLite DDL、Git 原子提交、JSONL 月分片压实、CAS 附件、中文预分词与 `reconcile` | 底座单元测试全绿，支持删除 `index.sqlite` 无损重建 |
| **Step 2：内核与不变量**（已完成） | `core` 完整规则引擎、RBAC+凭证求值、L2 熔断与 `SessionEchoCache`、实体动态切片、三层召回、批次配额与回滚；`eval` 10 条不变量测试 | 接入网络前 **INV-01 ~ INV-10 100% 全绿** |
| **Step 3：服务组装与部署**（代码已完成，待上机部署） | `apps/server` 挂载 `/mcp`、Bearer 网关、`/api/attachments`、Hono SSR Admin UI、守护巡检与 Webhook；Caddy/systemd/Restic 上线并开启 `dry_run=true` | 生产环境稳定运行，上线当天完成 P1 创世导入与 P8 逃生包冷备 |
| **Step 4：种子、20 题与转正**（代码已完成，待实机 14 天 dry-run 观察） | `packages/eval` 15 归档 + 2 流水种子集、20 题跨模型回归运行器（Q01–Q20）、各端 Skill 编译脚本；连续 14 天 `dry_run` 观察 | 满足转正四项硬指标后将 `auto_archive_dry_run` 切为 `false` |

后续版本演进进展：
- **v1.2–v1.4**：已按[长期记忆与召回演进方案](./memory-retrieval-evolution.md)完成全量工程代码与 M01–M12 独立评测落地（v1.2 时点有效性/历史精确读取/知识性质与多用户会话决定确认/检索诊断，v1.3 带证据观察与来源去重计票，v1.4 实体一跳关系类型与问题场景域包）。
- **v1.5**：已按[待办事项与四象限看板方案](./v1.5-todo-management.md)完成核心引擎、管理台双视图与 AC1–AC13 验收落地。
- **v1.6**：已按[管理面多因子登录方案](./v1.6-mfa-authentication.md)完成个人账号两步登录、管理员强制 TOTP、成员可选 MFA 与 30 天可信设备、8 小时服务端会话、恢复码/换绑/CLI 应急恢复与控制库灾备清理及全部 10 项验收测试。
- **v1.7**：已按[单机容器化部署与私网接入方案](./v1.7-container-deployment.md)完成多阶段 `Dockerfile`、`ops/compose/*`、容器安全首装交付、只读启动预检、优雅停机排空与 `systemd`/`compose` 双模式备份脚本及本地契约/模拟验收；目标 2C2G ECS 镜像构建、Tailscale/Android 真机与线上阿里云 OSS 实测待上机执行。
- **v1.8**：已按[大管家审批与日常治理方案](./v1.8-mcp-steward-governance.md)与 [ADR-0002](../adr/0002-steward-arbitration-and-l2-residency.md) 完成三布尔位能力模型（`can_curate / can_arbitrate / can_read_l2`）、四级授权（L0 / 模式 A 防盲批 / 模式 B 个人 TOTP / L3 物理禁区）、两阶段零 TOCTOU 批量审批与 `approval_cleanup` 重启自愈、双实体合并（`merged_into_id`）、`:8788` 凭证热编辑与裁决交接、`admin-auth` / `compile-skill` CLI 扩展、Skill 8 组合能力位编译与三层全量自动化验收。

现有 Q01–Q20 与 14 天 dry-run 转正条件保持不变。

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
