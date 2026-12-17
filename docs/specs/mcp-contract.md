# 六工具 MCP 契约与调用纪律

> **所属模块**：`@fkb/schema`、`@fkb/core`、`@fkb/server` | **当前状态**：Step 1–4 与 v1.8 大管家审批与日常治理已全部落地（6 工具扁平 Zod 契约、`FkbCoreEngine`、`POST /mcp` Streamable HTTP 与 `SKILL.canonical.md` 8 组合能力位编译均含集成测试）

MCP 协议经单一端点 `POST /mcp`（Streamable HTTP）提供服务，严格固定以下 **6 个工具**，严禁新增第 7 个工具。所有写工具支持 `idempotency_key`；更新既有条目必须带 `base_version` 乐观锁。

运行期索引停用时，已通过鉴权和限流的 `/mcp` 请求返回 HTTP 503 和 `ERR_INDEX_RECOVERY_REQUIRED`。客户端应暂停重试，待管理员重建成功后再继续。此状态由 HTTP 层返回，六个工具的输入输出结构不变。

## 1. 工具总览

| 工具 | 职责 | 关键约束 |
|---|---|---|
| `context` | 加载热地图、域包与可选审批队列 | 纯只读零写库（不刷心跳）；热地图 ≤ 1500 字（红线优先，不足时预留 `steward_summary_omitted`）；`approval_queue` 独立计量 ≤ 20 条 / ≤ 3000 字并支持 `approval_cursor` |
| `search` | 混合温检索 | 强制 `canAccessSpace` SQL 过滤；L2 仅返 `[LOCKED_L2]` 存根；支持已合并实体归并映射与 `include_recent_captures`、`unconsolidated_only` |
| `get` | 读取条目、待审提案 Diff 与待批票据 | `ids / proposal_ids / ticket_ids` 合并去重 1..10 条；`proposal_view: "summary" \| "full"`；解锁态管理员 `can_read_l2=1` 可在管辖空间常驻免票读 L2，其余 L2 须持有效票据 |
| `capture` | 极简日常捕获（`note`/`event`） | 默认受众 `private`；L3 内存硬拒；L2 公钥加密隔离（落库 `proposed_action='capture_fuse'`）并返温和回执 + 30 分钟内存回显；L1 同步读己之写 |
| `propose` | 结构化提案与 4 类治理写动作 | 顶层仅 `action`、`idempotency_key` 必填；覆盖 6 内容动作（含双实体 `merge_entity`、`replaces_proposal_id`、禁 `approve-batch-`）+ 4 治理动作（`withdraw / approve_proposals / reject_proposals / update_decision_execution`） |
| `request_access` | 申领与批驳 L2 访问票据 | 顶层仅 `idempotency_key` 必填；`action: "request" \| "approve" \| "deny"`（默认 `request` 保持旧 4 键 `req_hash` 兼容）；`approve` 强制模式 B TOTP，支持单码批量（`1..1440` 分钟、`1..50` 次） |

## 2. 入参与关键行为

`tools/list` 为全部六个工具提供对象类型的 `inputSchema`，包括属性、必填项和嵌套字段。客户端据此构造请求，服务端仍在执行前校验参数组合、提案目标和服务端专管字段。

### `context`
- 入参：`{ domain?: string, include_domain_pack?: boolean, pack_id?: string, include_approval_queue?: boolean, approval_cursor?: string }`
- 行为：100% 纯只读零写库（不刷新 `last_steward_sync_at`）；按当前时点有效性组装可见实体目录、`is_calibration`、`is_redline` 脱敏摘要（到期红线保留 `[到期需复核]` 提示）及活跃焦点；`active_focus`（v1.5）按 5 组确定性优先级入选可见 L1 `archived` 待办与近 14 天活跃项。`steward_summary` 按凭证能力位按需填充（`can_curate` 填待整理 L1/L2 与待复核观察；`can_curate || can_arbitrate` 填可裁决待审提案计数；有效管理员 `can_arbitrate` 填可裁决待批票据计数）。
- 热地图 1500 字零超限预算：移除 `domain_pack`、`question_pack` 与 `approval_queue` 后计量 `JSON.stringify` UTF-16 长度上限 1500；触发裁剪时预置 `truncation.steward_summary_omitted: true`，优先完整保留红线后再尝试挂载 `steward_summary`，绝不挤掉红线或超限。
- 审批队列分页（v1.8）：`include_approval_queue=true` 且具备 `can_curate || can_arbitrate` 时返回 `approval_queue`（独立计量，每页 ≤ 20 条且 `JSON.stringify(approval_queue).length <= 3000`，票据优先前 5 槽位、他人 `private` 目标脱敏为 `[成员私有 L2 条目]`，预算紧张时允许队首退化为 `{ proposal_id | ticket_id, summary_omitted: true }` 并推进游标）。`next_cursor` 绑定当前用户、凭证与可见集合版本，集合变动后旧游标返回 `ERR_OPTIMISTIC_LOCK_CONFLICT`。

### `search`
- 入参：`{ query: string, domain?: string, tag?: string, types?: EntryType[], todo_statuses?: TodoStatus[], todo_quadrants?: TodoQuadrant[], project_id?: string, without_project?: boolean, assignee_id?: string, unassigned?: boolean, due_after?: string, due_before?: string, include_recent_captures?: boolean, unconsolidated_only?: boolean, limit?: number /* <=20 */, as_of?: string, include_history?: boolean, occurred_after?: string, occurred_before?: string, trace?: boolean }`
  - 待办专属参数交叉约束（v1.5）：`project_id` 与 `without_project` 互斥，`assignee_id` 与 `unassigned` 互斥，`due_before` 须严格晚于 `due_after`（左闭右开 `[due_after, due_before)` 按实际时刻比对，无截止时间不命中截止范围），传任意待办筛选参数时禁止排除 `types` 中的 `'todo'` 或与 `unconsolidated_only=true` 组合；待办定向查询（含待办参数或 `types=['todo']`）仅匹配可见 L1 待办（排除 L2 与流水），并在目标修订上执行一致过滤，命中项返回 `todo_meta`（隐藏已失效/无权 `project_id`）；空词待办检索按共享看板序（阶段 → 象限 → 优先级 → 截止时间 → 最近更新 → ID → 版本）确定性排序。
- 行为与排序：SQL 仅按 `canAccessSpace` 过滤空间，再按目标修订元数据（`domain`/`tag`/`types`）与 `as_of`（默认当前时刻）左闭右开有效区间 `[valid_from, effective_end)` 筛选有效归档（跨时区等值时刻一致；跨 ID 取代以 `first_valid_from` 为稳定切分点）；`occurred_after`/`occurred_before` 按 `[start, end)` 筛选事件发生时间并排除未知时间记录；默认 `include_history=false` 排除过期、未生效、被取代记录及失效/争议观察（双向及按 `as_of` 时点解析 `contradicts`、完整传递祖先校验），只命中旧词时自动引导至可见有效后继，命中实体时按关系边（不含证据边）执行同权一跳召回；`include_history=true` 仅对可见 `L1` 展开历史版本并返回 `validity` 与 `revision = { entry_id, version, content_hash }`（`L2`/`L3_POINTER` 不展开历史且不发不可解 `revision`；显式历史查询不混入流水与会话回显）。开启 `trace=true` 为可见结果补充 `matched_by`、分项得分与 `trace_summary`，不改变排序、总数或截断且严禁暴露无权信息。

显式指定 `as_of` 时，按该时点生效的版本选择条目及双向实体关系。后来作废的记录仍可查询作废前有效的 L1 版本，后续增删的边不改变旧时点的一跳结果。删除、转为非 L1 与当前权限收紧仍优先阻断历史读取。取代排期在生效前撤销、其后又重新启用的，从新排期实际生效时切换。

- 中文问句先按原文检索。归档无可见命中时，依次尝试去掉提问用语的关键词和问题主体，最多三轮，保留时间、空间、类型、标签等过滤条件。含否定或排除条件时不退化到单独的主题名。每轮仍由 FTS5 对分词做带引号的合取查询。非空问句不会回退成空查询。
- 归档与流水分别匹配再合并。流水、同会话回显和查询文本统一做 NFKC 与大小写归一化，分词回退时要求同一组关键词全部命中。
- 完整别名才获得别名加权。原查询与实体别名、标题或仅含实体名称的正文完全匹配，才沿可见的非反证关系补充最多 8 个不同邻居。普通正文提及、标签和问句回退不触发一跳。只在直接命中与引导候选之外补充，最终结果仍受 `limit` 约束。

### `get`
- 入参：`{ ids?: string[], proposal_ids?: string[], ticket_ids?: string[], ticket_id?: string, revisions?: RevisionRef[], slice_offset?: number, proposal_view?: 'summary' | 'full' }`（`ids / proposal_ids / ticket_ids` 至少传一项且合并去重总数 `1..10`；`proposal_view: 'full'` 仅允许单条 `proposal_ids` 且不混传其他 ID）。
- 条目读取与常驻 L2 读（v1.8）：有效管理员开启 `can_read_l2=1` 且处于非受限态、`UNLOCKED` 时，可在 `canResidentReadL2Space` 管辖范围内免票读取直读 L2 及实体切片 L2 邻居并记录 `STEWARD_L2_READ` 审计（混合批次若含无常驻读权 L2 则在任何解密前整单拒为 `ERR_L2_TICKET_REQUIRED`；解锁态归档/隔离 `.sealed` 缺失损坏统一抛 `ERR_STORAGE_FAILURE`；`LOCKED` 态直读返 `locked_l2: true` 且切片省略 L2；受限态直读 L2 抛 `ERR_UNAUTHORIZED { reason: 'management_restricted' }`）。显式传入 `ticket_id` 维持验票扣次语义。
- 待审提案与票据详情（v1.8）：
  - `proposal_ids` 仅对同用户同客户端自提单或 `(can_curate || can_arbitrate) && canUserArbitrateSpace` 可见；`summary` 视图对全部未决提案可控自由文本（含 `ProposalFrontmatterViewSchema` 字段、深度 6 递归清洗的开放 `ext` 及深度 `>= 6` 子树 fail-closed 序列化截断）无条件包裹不可信标记，凡存在裁剪/折叠/锁态/熔断原单/受限态则置 `preview_complete: false`、`review_digest: null` 并输出 `truncated_fields`；单条 `proposal_view: 'full'` 去除展示裁剪并通过 `full_fields` 无损承载深层/冲突原值，仅完整可见且具备裁决权时签发 16 位十六进制 `review_digest` 防盲批。
  - `ticket_ids` 支持同端自查或有效管理员 `can_arbitrate=1` 按 `canArbitrateTicket(..., 'read_or_deny')` 查看完整目标列表，他人 `private` 目标脱敏为 `[成员私有 L2 条目]`。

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
- MCP 传输层仅将 `action` 与 `idempotency_key` 声明为顶层必填，且 `totp` 无正则无长度限制、`reason` / `validation_scope` 不前置截断，确保所有 L3 秘文均先进入引擎 Step 1 返回 `ERR_L3_RAW_FORBIDDEN` 而非 `-32602`。
- **内容提案动作（6 项）**：`create / supersede / freeze / unfreeze / deprecate / merge_entity`，新增可选 `merge_source_id / merge_source_version`（`merge_entity` 双实体合并必填）与 `replaces_proposal_id`（原子核销同端未决单或管家/审批端替换 `[L2 熔断捕获]`，降敏经 `forceSensitivityFuse` 强制入 `SENSITIVITY_FUSE`）。禁止客户端自填 `approve-batch-` 前缀 `batch_id`、禁止对既有 L2 降敏、全类型禁止非法 `stage`。
- **治理动作（4 项，v1.8）**：
  - `withdraw`：`{ action: 'withdraw', proposal_ids, idempotency_key }`（豁免日写配额；支持同端自撤非熔断单或审批端撤回管辖单）。
  - `approve_proposals`：`{ action: 'approve_proposals', approvals: [{ proposal_id, review_digest }], totp?, idempotency_key }`（两阶段零 TOCTOU 发布、批内写集与观察传递祖先冲突检测、`DRY_RUN_AUTO / QUOTA_CIRCUIT_BREAK` 以 `commit_source='approve'` 记入独立 `approve-batch-*` 批次；含既有 L2 `deprecate/merge_entity` 时强制模式 B 个人 TOTP 且首单事务内原子消费时间步；中途或收尾失败返回 `ERR_STORAGE_FAILURE` 附 `committed_proposal_ids / results` 并由 `approval_cleanup` 重启自愈）。
  - `reject_proposals`：`{ action: 'reject_proposals', proposal_ids, reason?, idempotency_key }`（豁免日写配额；`reason` 仅以 `age` 公钥密封写入审计 `sealed_detail`，零明文落盘）。
  - `update_decision_execution`：`{ action: 'update_decision_execution', target_id, execution_status, implementation_evidence?, validation_evidence?, validation_scope?, idempotency_key }`（空间权限校验前置到 `type !== 'decision'` 之前防跨空间类型侧信道）。

### `request_access`
- MCP 传输层仅将 `idempotency_key` 声明为顶层必填；新增 `action: 'request' | 'approve' | 'deny'`（默认 `'request'`）。
- `action: 'request'`：校验 `target_ids` 均在调用方可见空间内且 `l2_arbiter_user_id` 对应有效管理员（否则 `ERR_INVALID_ARGUMENT { reason: 'arbiter_unavailable' }`），幂等 `req_hash` 保持旧 4 键 `{ mode, target_ids, intent, idempotency_key }` 字节级一致（`INV-09`），写入 `PENDING` 票据并立即返回 `{ status: 'PENDING', ticket_id, instruction }`。
- `action: 'approve'`：需有效管理员 `can_arbitrate=1`、逐张通过 `canArbitrateTicket(..., 'approve')` 与模式 B 个人 6 位 TOTP，单事务内原子消费时间步并 CAS 更新 `access_tickets`（`ttl_minutes` `1..1440` 默认 30、`max_reads` `1..50` 默认 5），返回 `{ status: 'TICKETS_UPDATED', action: 'approve', tickets }`。
- `action: 'deny'`：免 TOTP、豁免日写配额；逐张通过 `canArbitrateTicket(..., 'read_or_deny')` 并 CAS 拒绝，严禁将 `reason` 明文写入 SQLite 或审计流，追加 `TICKET_DENIED` 审计并刷新心跳。

- **日写配额（v1.8）**：`withdraw / reject_proposals / request_access(deny)` 豁免配额；其余写动作在完成 Step 1–4 预检且首次落盘前同步扣减 1 次（同键重放、并发归并与预检失败均不扣额）。

## 3. 间接提示词注入防线

校准、红线和域包摘要在裁剪后再包装，保留成对标记。凡返回给 Agent 的未归档流水（`captures_recent`）、非本用户创建的自由文本，以及一切待审提案自由文本（含 `stub_title`、`body`、`change_summary`、`aliases`、`tags`、`ext` 等）与访问票据 `intent`（无论创建者 `user_id` 是否为调用方本人），服务端必须强制包裹不可信数据边界：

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
| `ERR_MFA_REQUIRED` | 模式 B 高危审批（批票或既有 L2 作废/合并）缺少 `totp`（HTTP 403） | 停止调用，展示摘要，经宿主私密输入或转 `:8788` 审批 |
| `ERR_MFA_INVALID` | 模式 B TOTP 失败，含 `details.reason: 'mfa_not_bound' \| 'invalid_code' \| 'reused_step'`（HTTP 403） | 提示绑定 MFA、核对动态码或等待下一枚 30 秒新码 |
| `ERR_MFA_RATE_LIMITED` | `'MCP_MFA'` 连续 5 次错码封禁 15 分钟，含 `details.banned_until`（HTTP 429） | 告知冷却截止时间，不重复试探 |
| `ERR_STORAGE_FAILURE` | 批量审批底层 I/O / 提交后收尾故障（含 `committed_proposal_ids / results`）或解锁态 L2 `.sealed` 缺失损坏（HTTP 500） | 汇报已提交与未提交单号，仅对未提交项用新键重试 |
