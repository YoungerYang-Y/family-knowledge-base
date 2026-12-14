# 六工具 MCP 契约与调用纪律

> **所属模块**：`@fkb/schema`、`@fkb/core`、`@fkb/server` | **当前状态**：Step 1–3 已全部落地（6 工具 Zod 契约、`FkbCoreEngine`、`POST /mcp` Streamable HTTP 与 `SKILL.canonical.md` 编译均含集成测试）

MCP 协议经单一端点 `POST /mcp`（Streamable HTTP）提供服务，严格固定以下 **6 个工具**，严禁新增第 7 个工具。所有写工具支持 `idempotency_key`；更新既有条目必须带 `base_version` 乐观锁。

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

### `context`
- 入参：`{ domain?: string, include_domain_pack?: boolean }`
- 行为：字典序稳定前缀输出实体目录、`is_calibration`、`is_redline` 脱敏摘要及动态焦点；`can_curate` 凭证额外返回待整理 L1 计数与待整理 L2 存根 ID。

热地图按移除 `domain_pack` 后完整 `JSON.stringify` 的 UTF-16 长度计量，上限 1500。超限依次保留红线、校准、实体、焦点、管家待整理 ID 的稳定前缀。可选 `truncation` 返回 `redlines`、`calibrations`、`entities_directory`、`active_focus`、`pending_l2_stub_ids` 各自遗漏的数量。红线未完整返回时暂停填充低优先级内容，客户端须提示缺失并核实后再给依赖红线的建议。

### `search`
- 入参：`{ query: string, domain?: string, tag?: string, types?: EntryType[], include_recent_captures?: boolean, unconsolidated_only?: boolean, limit?: number /* <=20 */ }`
- 排序：FTS5 BM25（`Intl.Segmenter` 预分词 + 双引号防注入）+ `aliases`/`tags` 精确加权 + 阶段衰减（`archived: 1.0`, `captures_recent: 0.7`, `frozen: 0.6`, `superseded: 0.25`）。

归档候选先以 SQL 限定空间、领域、主题标签（`entry_tags`）、类型和阶段，再按 `canAccessSpace` 复核。BM25 原始值越小越相关，转换成正向分数后叠加别名/标签和阶段权重。按未舍入分数降序、ID 升序取前 `limit` 条，输出分数保留至多四位小数，结果附带 `tags`。

### `get`
- 入参：`{ ids: string[] /* <=10 */, ticket_id?: string }`
- 实体切片：读取 `entity` 类型条目时，动态聚合调用方有权的关联 L1 条目；仅持有效票据时在内存中并入对应 L2 条目，不落盘。

直接读取与切片按条目 ID 合并解密，一次请求只扣一次额度。对需要解密的目标先校验并原子扣次，解密失败不退还额度且记审计。返回的 `source` 和 `attachments` 保留归档引用。

### `capture`
- 入参：`{ content: string, domain: string, kind: 'note' | 'event', audience?: Audience, sensitivity_hint?: 'L1' | 'L2', idempotency_key: string }`
- 顺序：
  1. 同步调用 `detectL3Violation()` → 命中立即返回 `ERR_L3_RAW_FORBIDDEN`（零落盘、零日志）。
  2. 命中 L2 提示或规则 → 公钥加密写入 `vault_l2/quarantine/`，入 `SENSITIVITY_FUSE` 队列，写入进程内 30 分钟加密 `SessionEchoCache`，返回 `{ status: "SEALED_PENDING_ARCHIVE", capture_id, message }`。
  3. 其余 L1 → 同步追加月 JSONL 并写入 `captures_recent`（同毫秒读己之写）；`can_curate` 调用刷新 `last_steward_sync_at`。

### `propose`
- 入参：`{ action: ProposeAction, target_id?: string, base_version?: number, frontmatter: EntryFrontmatter, body: string, change_summary: string /* <=80 */, source_capture_ids: string[], ticket_id?: string, batch_id?: string, idempotency_key: string }`
- 冲突与锁：版本号不匹配返回 `ERR_OPTIMISTIC_LOCK_CONFLICT`，客户端必须重新 `get` 后合并，禁止 `create` 绕过。

创建不得指定旧目标或占用已存在的 ID。原位修改必须使用目标 ID，版本严格递增，同一 ID 禁止跨受众、私有归属或工作区域迁移。只有 `supersede` 可指定尚未占用的新 ID。审批与自动合入同样复查版本，审批冲突返回 HTTP 409，提案仍待处理。来源流水按[数据模型](./data-model.md)合并。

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
