# 内容模型、生命周期与治理规则

> **所属模块**：`@fkb/schema`、`@fkb/core` | **当前状态**：Step 2 已全部落地（`EntryFrontmatterSchema`、L2 熔断检测与确定性规则引擎均含单测）

## 1. 核心维度与 Frontmatter 契约

契约真源位于 [packages/schema/src/entry.ts](../../packages/schema/src/entry.ts)：

- **受众（`audience`）**：`private`（必填 `owner_id`）、`family`、`workspace`（对应 `domain`）。`capture` 默认 `private`，`family` 必须显式指定。
- **敏感度（`sensitivity`）**：`L1`（普通明文）、`L2`（存根明文 + 正文/ext age 密文分离）、`L3_POINTER`（高危资产脱敏指针卡，原文永不入库）。
- **重要度（`importance`）**：`routine`、`high`、`critical`。
- **阶段（`stage`）**：`archived`、`frozen`（v1.1 P4 冷冻退热地图，红线禁冻）、`superseded`、`deprecated`、`deleted`。
- **类型（`type`）**：`fact`、`preference`、`decision`、`ledger`、`goal`、`project`、`entity`、`procedure`。
- **知识性质与发言主体（v1.2）**：可选 `knowledge_kind`（`assertion`、`reference`、`suggestion`、`observation`）与 `speaker_id`。旧条目缺省保留未知，不批量推断；禁止把 `suggestion`/`reference`/`observation` 标为 `decision`，禁止客户端自填确认、执行状态、衍生或作废时间戳等服务端治理字段。
- **领域与主题标签（`domain` / `tags`）**：`domain` 保持单选，承担工作区权限隔离与域包加载边界。`tags` 为可选轻量主题标签数组（最多 5 个，自动去重），用于横向主题聚合与检索，不进入热地图。写入和检索过滤统一去除前导 `#` 及其间空白，转为小写，重复校验不会再次改变标签值。
- **双时间轴与事件时间**：`recorded_at`（记录时刻）、可选 `occurred_at`（事件发生时刻，未知留空不用 `recorded_at` 替代）、`valid_from` / `valid_until`（左闭右开有效区间，结束时间严格晚于开始时间）及服务端写入的 `deprecated_at`（`deprecated_at < valid_from` 区分生效前取消排期与生效后作废），统一采用带时区的 ISO 8601 字符串并按实际时刻比较。
- **观察证据与关系类型（v1.3/v1.4）**：`relations[].rel` 支持 `belongs_to`、`blocks`、`relates_to`、`derived_from`、`contradicts`。`knowledge_kind="observation"` 仅限 `can_curate=true` 提交至单一 L1 空间，必须附带匹配当前有效版本与内容摘要的 `evidence[]`（`supports`/`contradicts`，禁正反双报、禁观察互证），服务端固定 `confidence="inferred"`、记录 `derived_by`/`derived_at` 与 `verified_sources`，按原始来源传递闭包计算 `proof_count`。
- **结构化扩展（`ext`）**：按 `sensitivity × type` 判别校验：
  - `sensitivity === 'L3_POINTER'` → 必须满足 `L3PointerExtSchema`（`asset_name`、`holder_label`、`masked_hint`、`vault_pointer`、`expires_at?`、`alert_days_before`）。
  - `type === 'goal'` → 必须满足 `GoalExtSchema`（`horizon: short|mid|long`、`status: draft|active|blocked|completed|dropped`、`parent_goal_id?`、`review_at?`、`progress_summary?`）。
- **红线与校准**：`is_redline=true` 必须提供脱敏 `redline_l1_summary`（≤ 120 字）供热地图常驻展示；`is_calibration=true` 用于行为校准规则。

### 观察的历史来源

- 新观察的每项证据都由服务端写入 `ancestor_revisions`。它保存传递来源的 `entry_id`、`version`、`content_hash`，直接来源仍由证据自身标识。客户端不得提交该字段或 `verified_sources`。审批时来源版次变化须重新取证。
- 支持票以所问时点的修订、知识性质和已核实来源计算，来源降级为建议、失效或形成循环后不再计票。取代链中的前版保留溯源作用，无须与后继同时生效。压实过的流水可保留既有核实结果，不能仅凭墓碑新增一票。
- 无祖先快照的旧观察先核对直接证据的版本与摘要，再保守合并上游历史依赖。该集合仅用于可见性和删除传播，不用于扩大计票。无法区分历史分支时，旧观察可能被隐藏，重新取证并归档后按新快照复核。

### 来源、附件与版本

- 归档先校验两处引用的活跃流水是否对凭证可见，再将 `frontmatter.source.capture_ids` 和 `source_capture_ids` 取并集去重，原位更新保留旧版来源流水。在线整理标记与索引重建都以持久化的 `source.capture_ids` 为准。来源及附件哈希属于公开存根元数据，不得夹带敏感正文。
- 同一 ID 的受众、私有空间归属和工作区 `domain` 固定，原位更新需要版本递增。跨 ID 取代在一个 Git 提交内保存旧版 `superseded` 与新版，保留旧版来源及附件。已取代或删除的目标不接受过期提案。
- [热地图](./mcp-contract.md)中 `truncation` 仅描述本次输出遗漏数量，不改变条目状态。

## 2. L2 / L3 领域切分标准

| 领域 | L3（原文永不入库，仅 `L3_POINTER` 指针卡） | L2（加密存储，单次定向批准可读/整理） |
|---|---|---|
| 身份证件 | 身份证/护照/驾照号、户口本页、证件扫描件 | 真实姓名与出生年月、证件到期日、签发地、尾号后四位 |
| 财务资产 | 银行卡号、支付/网银密码、私钥、完整账单、精确净资产 | 月/年预算区间、大额支出/装修资金计划、房贷量级、消费约束 |
| 健康医疗 | 完整病历、化验单影像原图、医保卡号、敏感诊断原件 | 过敏原清单、长期忌口、常用药剂量习惯、关键既往史摘要 |
| 居住出行 | 精确门牌、门锁/门禁密码、访客码、实时精确行踪 | 城市/片区、户型家电状况、出行计划偏好 |
| 账号凭证 | 所有密码、API Key、私钥、助记词 | 订阅清单（名称、续费日、密码库分组路径） |
| 法律人际 | 合同原文、纠纷证据、极私密情绪原文 | 保单保障与理赔电话、人际忌讳、重大决策权衡 |

## 3. 生命周期与确定性规则引擎

服务端不调用大模型，由确定性规则引擎决定 `propose` 的流转去向：

1. **捕获（`capture`）**：极简默认追加。L3 强特征内存硬拒绝；L2 疑似公钥加密入 `vault_l2/quarantine/` 并入 `SENSITIVITY_FUSE` 队列；L1 同步写月分片 JSONL + `captures_recent`（读己之写）。
2. **整理（管家 `can_curate`）**：外部管家定期拉取未整理流水，对齐实体 `aliases` 防裂变，通过 `propose` 提交结构化变更。
3. **规则引擎分流（优先级自上而下）**：
   ```text
   1. 触及 L2（新或旧为 L2）                     → SENSITIVITY_FUSE（强制入队，密文落 quarantine）
   2. 破坏性操作（deprecate / merge_entity）      → DESTRUCTIVE（入队）
   3. 跨成员改 decision/高优 fact 或含反证观察    → CONFLICT（入队，不覆盖）
   4. importance !== 'routine' 或 is_calibration  → HIGH_IMPORTANCE（入队）
   5. 所有 decision 新建/修改/取代（含 routine）  → DECISION_CONFIRM（强制人工确认，不受 dry_run 关闭豁免）
   6. 管家自动合入配额超限（单批>8 或 24h>12）    → QUOTA_CIRCUIT_BREAK（入队 + 告警）
   7. 其余常规流转：
        - dry_run = true                         → DRY_RUN_AUTO（入队观察）
        - dry_run = false                        → 自动写 Markdown → Git Commit → 更新 index.sqlite → 标记源流水已整理
   ```
4. **确认队列与超时催办**：审批卡固定三行（旧内容 → `change_summary` 建议修改 → 来源对话），附服务端 Diff 折叠兜底，同意/拒绝两键。队列超 15 条或最老项超 7 天触发催办告警，**只催办、永不自动批驳**。
5. **归档压实与冷冻**：
   - 流水 JSONL 按月分片，满 12 个月整片压实为 `.tombstone.jsonl`（仅保留 ID、时间戳、主体与审计哈希）。
   - 完结超过 90 天无新流水的 `project`/`goal` 可流转为 `frozen`，退出热地图、检索降权至 `0.6`。
