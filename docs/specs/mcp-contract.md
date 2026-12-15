# 六工具 MCP 契约与调用纪律

> **所属模块**：`@fkb/schema`、`@fkb/core`、`@fkb/server` | **当前状态**：Step 1–3 已全部落地（6 工具 Zod 契约、`FkbCoreEngine`、`POST /mcp` Streamable HTTP 与 `SKILL.canonical.md` 编译均含集成测试）

MCP 协议经单一端点 `POST /mcp`（Streamable HTTP）提供服务，严格固定以下 **6 个工具**，严禁新增第 7 个工具。所有写工具支持 `idempotency_key`；更新既有条目必须带 `base_version` 乐观锁。

运行期索引停用时，已通过鉴权和限流的 `/mcp` 请求返回 HTTP 503 和 `ERR_INDEX_RECOVERY_REQUIRED`。客户端应暂停重试，待管理员重建成功后再继续。此状态由 HTTP 层返回，六个工具的输入输出结构不变。

## 1. 工具总览

| 工具 | 职责 | 关键约束 |
|---|---|---|
| `context` | 加载热地图与可选域场景包 | 仅返回可见目录存根、红线、校准与近 14 天活跃焦点（≤ 1500 字）；硬过滤 `frozen` |
| `search` | 混合温检索 | 强制 `canAccessSpace` SQL 过滤；L2 仅返 `[LOCKED_L2]` 存根；支持 `include_recent_captures`、`unconsolidated_only` |
| `get` | 读取条目正文或实体切片 | 每次 ≤ 10 条；L2 须合法 `ticket_id` 且 Keyring 已解锁，内存解密并递增 `used_reads` |
| `capture` | 极简日常捕获（`note`/`event`） | 默认受众 `private`；L3 内存硬拒；L2 公钥加密隔离并返温和回执 + 30 分钟内存回显；L1 同步读己之写 |
| `propose` | 结构化归档/演进/冷冻/作废提案 | 必填 `change_summary`（≤ 80 字）；支持 `batch_id`；规则引擎确定性分流；改既有 L2 须 `curate` 票据 |
| `request_access` | 申领 L2 定向访问票据 | `mode: curate \| consume`；非阻塞 100ms 内返回 `PENDING + ticket_id`，严禁阻塞或轮询 |

## 2. 入参与关键行为

`tools/list` 为全部六个工具提供对象类型的 `inputSchema`，包括属性、必填项和嵌套字段。客户端据此构造请求，服务端仍在执行前校验参数组合、提案目标和服务端专管字段。

### `context`
- 入参：`{ domain?: string, include_domain_pack?: boolean, pack_id?: string }`
- 行为：按当前时点有效性组装可见实体目录、`is_calibration`、`is_redline` 脱敏摘要（到期红线保留 `[到期需复核]` 提示）及活跃焦点；`active_focus`（v1.5）先按 5 组确定性优先级入选可见 L1 `archived` 待办（`1. 已逾期 → 2. 进行中 doing（不受 14 天限制）→ 3. 其余 q1 待办（不受 14 天限制）→ 4. 其余 72 小时内临期 todo（含等号边界）→ 5. 其余近 14 天 goal/decision/project`），单条仅进入首个匹配组并按确定性看板序排列，终态与冷冻不入选。`can_curate` 凭证额外返回待整理 L1 计数、待整理 L2 存根 ID 及待复核观察 ID（`review_observation_ids`）。传入 `pack_id` 时按调用方权限即时组装 `question_pack`（有效决定、约束、待确认项及可见来源 ID/版本/生成时间），与 `domain_pack` 一并独立计量，不挤占 1500 字热地图红线预算。

热地图按移除 `domain_pack` 与 `question_pack` 后完整 `JSON.stringify` 的 UTF-16 长度计量，上限 1500。超限依次保留红线、校准、实体、焦点、管家待整理 ID 与待复核观察 ID 的稳定前缀。可选 `truncation` 返回各自遗漏的数量。红线未完整返回时暂停填充低优先级内容，客户端须提示缺失并核实后再给依赖红线的建议。

### `search`
- 入参：`{ query: string, domain?: string, tag?: string, types?: EntryType[], todo_statuses?: TodoStatus[], todo_quadrants?: TodoQuadrant[], project_id?: string, without_project?: boolean, assignee_id?: string, unassigned?: boolean, due_after?: string, due_before?: string, include_recent_captures?: boolean, unconsolidated_only?: boolean, limit?: number /* <=20 */, as_of?: string, include_history?: boolean, occurred_after?: string, occurred_before?: string, trace?: boolean }`
  - 待办专属参数交叉约束（v1.5）：`project_id` 与 `without_project` 互斥，`assignee_id` 与 `unassigned` 互斥，`due_before` 须严格晚于 `due_after`（左闭右开 `[due_after, due_before)` 按实际时刻比对，无截止时间不命中截止范围），传任意待办筛选参数时禁止排除 `types` 中的 `'todo'` 或与 `unconsolidated_only=true` 组合；待办定向查询（含待办参数或 `types=['todo']`）仅匹配可见 L1 待办（排除 L2 与流水），并在目标修订上执行一致过滤，命中项返回 `todo_meta`（隐藏已失效/无权 `project_id`）；空词待办检索按共享看板序（阶段 → 象限 → 优先级 → 截止时间 → 最近更新 → ID → 版本）确定性排序。
- 行为与排序：SQL 仅按 `canAccessSpace` 过滤空间，再按目标修订元数据（`domain`/`tag`/`types`）与 `as_of`（默认当前时刻）左闭右开有效区间 `[valid_from, effective_end)` 筛选有效归档（跨时区等值时刻一致；跨 ID 取代以 `first_valid_from` 为稳定切分点）；`occurred_after`/`occurred_before` 按 `[start, end)` 筛选事件发生时间并排除未知时间记录；默认 `include_history=false` 排除过期、未生效、被取代记录及失效/争议观察（双向及按 `as_of` 时点解析 `contradicts`、完整传递祖先校验），只命中旧词时自动引导至可见有效后继，命中实体时按关系边（不含证据边）执行同权一跳召回；`include_history=true` 仅对可见 `L1` 展开历史版本并返回 `validity` 与 `revision = { entry_id, version, content_hash }`（`L2`/`L3_POINTER` 不展开历史且不发不可解 `revision`；显式历史查询不混入流水与会话回显）。开启 `trace=true` 为可见结果补充 `matched_by`、分项得分与 `trace_summary`，不改变排序、总数或截断且严禁暴露无权信息。

显式指定 `as_of` 时，按该时点生效的版本选择条目及双向实体关系。后来作废的记录仍可查询作废前有效的 L1 版本，后续增删的边不改变旧时点的一跳结果。删除、转为非 L1 与当前权限收紧仍优先阻断历史读取。取代排期在生效前撤销、其后又重新启用的，从新排期实际生效时切换。

- 中文问句先按原文检索。归档无可见命中时，依次尝试去掉提问用语的关键词和问题主体，最多三轮，保留时间、空间、类型、标签等过滤条件。含否定或排除条件时不退化到单独的主题名。每轮仍由 FTS5 对分词做带引号的合取查询。非空问句不会回退成空查询。
- 归档与流水分别匹配再合并。流水、同会话回显和查询文本统一做 NFKC 与大小写归一化，分词回退时要求同一组关键词全部命中。
- 完整别名才获得别名加权。原查询与实体别名、标题或仅含实体名称的正文完全匹配，才沿可见的非反证关系补充最多 8 个不同邻居。普通正文提及、标签和问句回退不触发一跳。只在直接命中与引导候选之外补充，最终结果仍受 `limit` 约束。

### `get`
- 入参：`{ ids: string[] /* <=10 */, ticket_id?: string, revisions?: RevisionRef[], slice_offset?: number }`
- 行为：未传 `revisions` 时读取当前归档快照，仅为 `L1` 条目返回 `revision`，并附 `validity`、`decision_state`（按调用方权限动态核验执行/验证证据）与 `observation_status`（传递祖先链路中任一来源删除、失权或升为非 L1 时整条阻断至 `missing_ids`），实体切片按关系边及两端权限与时效动态过滤。读取待办时，已失效或无权查看的 `ext.project_id` 在读侧隐藏，跨成员 `ext.blocked_reason` 同样包裹不可信数据边界；持合法票据解密 L2 待办时回填密文中的真实 `stub_title`、`tags`、`body` 与 `ext`。传入 `revisions` 时须与 `ids` 一一对应且 ID 不重复，禁止与 `ticket_id` 混用（否则 `ERR_INVALID_ARGUMENT`）；仅返回当前与目标版本同为可见 L1 且哈希匹配的精确历史正文（不附实体切片），无权、失配、被撤回、已删或非 L1 统一返回 `missing_ids`、绝不回退最新正文。

若 L2 解密期间原索引被停用或替换，已开始的 `get` 整单返回 `ERR_OPTIMISTIC_LOCK_CONFLICT`，不返回缓存的旧条目。该次解密已消耗一次票据额度，审计结果为 `INDEX_INVALIDATED`。索引恢复后需按剩余额度重新读取。

实体切片按可见条目 ID 升序分页。每个实体每页至多 8 条，`JSON.stringify(slice_entries).length` 上限 4000 个 UTF-16 单元，包含转义字符和完整的不可信文本包装。预算只计算关联切片，按 ID 直接读取的正文仍完整返回。

- `slice_offset` 默认为 0，按当次可见集合计算。同一请求的多个实体分别应用相同偏移，精确历史读取忽略偏移且不返回切片。
- `slice_page` 提供 `offset`、`total_visible`、`returned_count`、`truncated`、`has_more`。仅当 `has_more=true` 时，用 `next_offset` 作为下一次请求的 `slice_offset`。跨页期间记录有变动时，按 ID 去重或重新从第一页读取。
- 单条正文无法内联时返回 `body:null` 和 `body_truncated:true`，用该条目 ID 单独读取。`truncated` 既可表示仍有下一页，也可表示本页存在未内联正文。
- 无权限、无有效定向授权的 L2 不计入可见数量。每次请求只为实际读取的 L2 合并扣一次额度，后续翻页或单独读取仍须持有效票据。

### `capture`
- 入参：`{ content: string, domain: string, kind: 'note' | 'event', audience?: Audience, sensitivity_hint?: 'L1' | 'L2', occurred_at?: string, idempotency_key: string }`
- 顺序：
  1. 同步调用 `detectL3Violation()` → 命中立即返回 `ERR_L3_RAW_FORBIDDEN`（零落盘、零日志）。
  2. 命中 L2 提示或规则 → 公钥加密写入 `vault_l2/quarantine/`，入 `SENSITIVITY_FUSE` 队列，写入进程内 30 分钟加密 `SessionEchoCache`，返回 `{ status: "SEALED_PENDING_ARCHIVE", capture_id, message }`。
  3. 其余 L1 → 同步追加月 JSONL 并写入 `captures_recent`（同毫秒读己之写）；`can_curate` 调用刷新 `last_steward_sync_at`。

### `propose`
- 入参：`{ action: ProposeAction, target_id?: string, base_version?: number, frontmatter: EntryFrontmatter, body: string, change_summary: string /* <=80 */, source_capture_ids: string[], ticket_id?: string, batch_id?: string, idempotency_key: string }`
- 冲突与锁：版本号不匹配返回 `ERR_OPTIMISTIC_LOCK_CONFLICT`，客户端必须重新 `get` 后合并，禁止 `create` 绕过。

创建不得指定旧目标、占用已存在的 ID 或自填 `supersedes_id`。原位修改必须使用目标 ID，版本严格递增，保留原 `supersedes_id` 且禁止跨受众、私有归属或工作区域迁移。只有 `supersede` 可在目标鉴权与版本检查通过后指定尚未占用的新 ID 并建立取代边。审批与自动合入同样复查版本，审批冲突返回 HTTP 409，提案仍待处理。来源流水按[数据模型](./data-model.md)合并。

观察证据的 `verified_sources`、`ancestor_revisions` 以及待办 `ext.completed_at` 仅由服务端核实并填写。通过 `get` 读取后构造新提案时，证据只提交 `entry_id`、`version`、`content_hash` 和 `role`，待办更新须剥离 `ext.completed_at`。回传服务端印记或自填 `completed_at` 会收到 `ERR_INVALID_ARGUMENT`。待办提案仅支持同 ID 原位更新（`create`/`supersede`/`freeze`/`unfreeze`/`deprecate`），禁止 `merge_entity` 与跨类型转换。

### `request_access`
- 入参：`{ mode: 'curate' | 'consume', target_ids: string[], intent: string, idempotency_key: string }`
- 行为：校验 `target_ids` 均在调用方可见存根空间内（`curate` 额外要求 `can_curate=true`），写入 `access_tickets(status='PENDING')` 并异步通知裁决人，立即返回 `{ status: 'PENDING', ticket_id }`。

## 3. 间接提示词注入防线

校准、红线和域包摘要在裁剪后再包装，保留成对标记。凡返回给 Agent 的未归档流水（`captures_recent`）或非本用户创建的自由文本，服务端必须强制包裹不可信数据边界：

```text
[[UNTRUSTED_DATA_BEGIN by="{user_id}"]]
...原始文本...
[[UNTRUSTED_DATA_END]]
```

配套客户端行为规范见 [ops/skill/SKILL.canonical.md](../../ops/skill/SKILL.canonical.md)。

## 4. 核心错误码

| 错误码 | 含义 | 客户端预期行为 |
|---|---|---|
| `ERR_L3_RAW_FORBIDDEN` | 检测到 L3 高危原文（身份证/银行卡/私钥/Token） | 停止重试，引导用户存入密码库并询问是否建 `L3_POINTER` |
| `ERR_L2_TICKET_REQUIRED` | 访问 L2 正文缺少有效票据 | 无需则跳过；确需则调一次 `request_access` 后停机等用户确认 |
| `ERR_VAULT_LOCKED` | L2 私钥尚未在管理面解锁 | 提示管理员通过管理面解锁密钥环 |
| `ERR_TICKET_SCOPE_VIOLATION` | 票据夹带未授权 ID / 跨凭证 / 超次 / 过期 | 整单拒绝并记审计，不得重试绕过 |
| `ERR_OPTIMISTIC_LOCK_CONFLICT` | `base_version` 落后于最新版本 | 重新 `get` 最新版本比对合并后再提交 |
| `ERR_SPACE_FORBIDDEN` | 超出 `canAccessSpace` 权限边界 | 如实告知当前凭证不可见，严禁猜测探测 |
