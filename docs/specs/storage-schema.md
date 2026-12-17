# 存储层 Schema 与物理文件格式规范

> **所属模块**：`@fkb/storage` | **当前状态**：已落地（双 SQLite / v1.6 多因子认证 / v1.7 只读启动预检 / v1.8 凭证三能力位、`approval_cleanup` 与 `merged_into_id` 幂等迁移 / Git 事务 / `vault_l2` / 月分片 JSONL 与哈希链审计 / CAS / `fts-segmenter` / `rebuildIndex` 及 CLI）

本规范定义 `/var/lib/fkb` 下双 SQLite 数据库的精确 DDL，以及 Git Markdown、`age` 密文文件、月分片 JSONL 与 CAS 附件的落盘格式契约。

---

## 1. 控制面数据库（`state/control.sqlite`）

承载账号、Bearer 凭证、审批队列、访问票据、幂等缓存、自动合入批次与系统状态。**不可删除**，每日备份前通过 `VACUUM INTO` 生成一致快照。

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE users (
  user_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  allowed_workspaces_json TEXT NOT NULL DEFAULT '[]',
  l2_arbiter_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at TEXT NOT NULL,
  admin_password_hash TEXT,              -- scrypt 个人管理面口令摘要
  totp_secret TEXT,                      -- v1.2 旧明文字段（v1.6 迁移加密后置 NULL 并停用）
  web_state TEXT NOT NULL DEFAULT 'UNPROVISIONED' CHECK (
    web_state IN ('UNPROVISIONED', 'PENDING_ACTIVATION', 'PENDING_MFA_BIND', 'ACTIVE', 'DR_UNVERIFIED')
  ),
  totp_secret_enc TEXT,                  -- v1.6 AES-256-GCM(authKey, AAD=fkb-totp-v1:<user_id>) 加密的个人 TOTP 密钥
  totp_binding_id TEXT,                  -- v1.6 当前有效 TOTP 绑定 ULID（换绑时轮换）
  totp_confirmed_at TEXT,                -- v1.6 首个动态码确认时间戳
  mfa_ever_bound INTEGER NOT NULL DEFAULT 0 CHECK (mfa_ever_bound IN (0, 1)),
  recovery_codes_pending_claim INTEGER NOT NULL DEFAULT 0 CHECK (recovery_codes_pending_claim IN (0, 1)),
  dr_reconfirm_allowed INTEGER NOT NULL DEFAULT 0 CHECK (dr_reconfirm_allowed IN (0, 1))
);

CREATE TABLE client_credentials (
  client_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  label TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'bearer' CHECK (auth_type IN ('bearer')),
  secret_hash TEXT NOT NULL,             -- SHA-256 hex，比对必须使用 timingSafeEqual
  allowed_audiences_json TEXT NOT NULL,  -- JSON Array: ['private','family','workspace'] 子集
  workspace_whitelist_json TEXT,         -- NULL 表示继承用户 allowed_workspaces；[] 表示拒绝全部工作区
  can_curate INTEGER NOT NULL DEFAULT 0 CHECK (can_curate IN (0, 1)),
  can_arbitrate INTEGER NOT NULL DEFAULT 0 CHECK (can_arbitrate IN (0, 1)), -- v1.8 审批与票据裁决权（仅限 admin）
  can_read_l2 INTEGER NOT NULL DEFAULT 0 CHECK (can_read_l2 IN (0, 1)),     -- v1.8 解锁态常驻 L2 读权（仅限 admin）
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
  daily_write_quota INTEGER NOT NULL DEFAULT 300,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE proposals_queue (
  proposal_id TEXT PRIMARY KEY,
  proposer_user_id TEXT NOT NULL,
  proposer_client_id TEXT NOT NULL,
  exception_type TEXT NOT NULL CHECK (
    exception_type IN (
      'CONFLICT',
      'HIGH_IMPORTANCE',
      'SENSITIVITY_FUSE',
      'DESTRUCTIVE',
      'DECISION_CONFIRM',
      'QUOTA_CIRCUIT_BREAK',
      'DRY_RUN_AUTO'
    )
  ),
  target_entry_id TEXT,
  target_audience TEXT,                  -- 脱敏持久化空间受众（P0-02，供锁态/拒批权校验）
  target_owner_id TEXT,                  -- 脱敏持久化私有空间归属 user_id
  target_domain TEXT,                    -- 脱敏持久化目标域
  base_version INTEGER,
  old_summary_line TEXT,                 -- 审批卡第 1 行：旧内容摘要
  new_summary_line TEXT NOT NULL,        -- 审批卡第 2 行：change_summary（<=80 字）
  source_line TEXT NOT NULL,             -- 审批卡第 3 行：来源用户/客户端/流水引用
  payload_ref TEXT NOT NULL,             -- L2 指向 vault_l2/quarantine/{id}.sealed；L1 指向暂存提案载荷
  proposed_action TEXT CHECK (           -- v1.8 脱敏动作列（存量密文未回填留 NULL）
    proposed_action IS NULL OR proposed_action IN (
      'create', 'supersede', 'freeze', 'unfreeze', 'deprecate', 'merge_entity', 'capture_fuse'
    )
  ),
  arbiter_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE access_tickets (
  ticket_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('curate', 'consume')),
  target_ids_json TEXT NOT NULL,         -- 授权访问的 ULID 白名单数组
  intent TEXT NOT NULL,
  arbiter_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'CONSUMED')
  ),
  max_reads INTEGER NOT NULL DEFAULT 3,
  used_reads INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT                        -- 批准后默认签发 15 分钟有效期
);

-- 红线（INV-03）：严禁缓存任何含 L2 明文的读响应；仅用于写工具幂等回放，req_hash 采用服务端密钥 HMAC-SHA256
CREATE TABLE idempotency_store (
  idem_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  req_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (idem_key, client_id)
);

-- 关键键：last_steward_sync_at | auto_archive_dry_run | last_reconciled_git_head | idempotency_key_check
-- v1.6 键：admin_auth_key_check | admin_bootstrap_login_required | v16_auth_migrated_at | dr_state | last_dr_batch_id
CREATE TABLE system_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- v1.1 P5 & v1.8：自动合入与批量审批批次追踪与逆序回滚索引（commit_source='auto' 计入 P5 24h 配额，'approve' 独立回滚且不计配额）
CREATE TABLE auto_commit_batches (
  commit_sha TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  previous_entry_id TEXT,
  client_id TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  reverted_at TEXT,
  commit_source TEXT NOT NULL DEFAULT 'auto' CHECK (commit_source IN ('auto', 'approve'))
);

-- v1.8 批量审批提交后收尾自愈表（重启自动补做发布日志清理、索引擦除、隔离密文删除、回显移除与去重审计；严禁存 L2 明文）
CREATE TABLE approval_cleanup (
  event_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  target_ids_json TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_client_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  event_ym TEXT NOT NULL,
  has_sealed_quarantine INTEGER NOT NULL DEFAULT 0 CHECK (has_sealed_quarantine IN (0, 1)),
  needs_scrub INTEGER NOT NULL DEFAULT 0 CHECK (needs_scrub IN (0, 1)),
  created_at TEXT NOT NULL,
  completed_at TEXT
);

-- v1.6 一次性激活码、30 分钟密码重置码与 CLI 应急恢复码（仅存 SHA-256 摘要，绑定账号、用途与签发时角色）
CREATE TABLE web_auth_codes (
  code_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  purpose TEXT NOT NULL CHECK (purpose IN ('ACTIVATE', 'RESET_PASSWORD', 'EMERGENCY_RECOVER')),
  code_hash TEXT NOT NULL,
  issued_by TEXT NOT NULL,
  issued_role TEXT NOT NULL CHECK (issued_role IN ('admin', 'member')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

-- v1.6 未确认 TOTP 绑定暂存（AES-256-GCM + AAD 加密，首码确认前不替代旧绑定，过期或重发即失效）
CREATE TABLE mfa_pending_enrollments (
  enrollment_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  flow_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('INITIAL_BIND', 'MEMBER_ENABLE', 'REBIND', 'RECOVERY_REBIND')),
  secret_enc TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  invalidated_at TEXT,
  created_at TEXT NOT NULL
);

-- v1.6 一次性恢复码（每组 10 个，绑定 totp_binding_id，仅存 SHA-256 摘要，消费一次即失效）
CREATE TABLE recovery_codes (
  code_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  binding_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

-- v1.6 TOTP 30 秒时间步原子防重放表（按 binding_id + time_step 主键防并发/重启重放）
CREATE TABLE totp_used_steps (
  binding_id TEXT NOT NULL,
  time_step INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  used_at TEXT NOT NULL,
  PRIMARY KEY (binding_id, time_step)
);

-- v1.6 短期一次性中间认证流程（登录第二步 / 激活绑定 / 恢复重绑 / 应急恢复 / 灾备重验）
CREATE TABLE web_auth_flows (
  flow_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  purpose TEXT NOT NULL CHECK (
    purpose IN ('LOGIN_TOTP', 'ACTIVATE_BIND', 'RECOVERY_REBIND', 'EMERGENCY_RECOVER', 'DR_RECONFIRM')
  ),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

-- v1.6 服务端追踪正式管理面会话（固定 8 小时，独立撤销，仅存 SHA-256 摘要）
CREATE TABLE web_sessions (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  token_hash TEXT NOT NULL UNIQUE,
  user_agent_label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

-- v1.6 成员专用可信设备（固定 30 天不续期，管理员禁止创建/使用，仅存 SHA-256 摘要）
CREATE TABLE trusted_devices (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

-- v1.6 认证失败限流桶（按 purpose + account/verified-ip 独立计数，5 次失败封禁 15 分钟）
CREATE TABLE auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  failure_count INTEGER NOT NULL,
  banned_until_ms INTEGER NOT NULL DEFAULT 0,
  last_failed_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_batches_lookup ON auto_commit_batches(batch_id, committed_at);
CREATE INDEX idx_batches_quota ON auto_commit_batches(client_id, committed_at);
CREATE INDEX idx_proposals_pending ON proposals_queue(status, created_at);
CREATE INDEX idx_tickets_lookup ON access_tickets(client_id, status);
CREATE INDEX idx_idempotency_created ON idempotency_store(created_at);
CREATE INDEX idx_web_auth_codes_user ON web_auth_codes(user_id, purpose, created_at);
CREATE INDEX idx_mfa_pending_user ON mfa_pending_enrollments(user_id, created_at);
CREATE INDEX idx_recovery_codes_user ON recovery_codes(user_id, binding_id);
CREATE INDEX idx_web_auth_flows_user ON web_auth_flows(user_id, purpose);
CREATE INDEX idx_web_sessions_user ON web_sessions(user_id, revoked_at);
CREATE INDEX idx_trusted_devices_user ON trusted_devices(user_id, revoked_at);
CREATE INDEX idx_approval_cleanup_pending ON approval_cleanup(completed_at);
CREATE INDEX idx_approval_cleanup_idem ON approval_cleanup(idem_key, client_id);
```

---

幂等 HMAC 默认使用 `config/idempotency.key`（随机 32 字节的 64 位小写十六进制表示，文件权限 0600），显式 `FKB_IDEMPOTENCY_HMAC_KEY` 优先。控制库 `system_state.idempotency_key_check` 保存固定输入的 HMAC 用于校验密钥，恢复时遵循[密钥配对说明](../runbooks/backup-and-restore.md)。定时巡检会通过 `idx_idempotency_created` 清理 30 天前的过期幂等记录，避免控制库与每日在线备份快照单调膨胀。

**v1.6 独立认证密钥与 v1.7 备份目录协议**：
- 个人 TOTP 密文加密密钥由宿主机独立文件（默认 `/etc/fkb/auth/admin-auth.key`，容器只读挂载至 `/run/secrets/fkb_admin_auth_key`，权限 `0400`/`0600`）提供，与 `/var/lib/fkb` 分开存储和加密备份；`system_state.admin_auth_key_check` 记录其固定常量 HMAC 指纹用于启动与灾备恢复核对。
- `state/backup/`（权限 `0700`）仅保存运行时快照协调文件：服务端以随机 UUID 临时文件 `.protocol-<UUID>` 原子重命名为 `protocol`（内容 `v1 <PID> <starttime>`）；宿主机或容器侧 `backup-request` 原子发布 `request`（内容 `<UUID>\n`）；服务端同步完成 `VACUUM INTO` 与源树复制后原子发布 `ready/`（含 `ready/.request-id`）及 `complete-<UUID>`（或失败标记 `failed-<UUID>`）；Restic 备份与 `forget` 均成功后由低权限 helper 原子更新 `last-success`。

## 2. 派生索引数据库（`state/index.sqlite`）

**纯派生状态（INV-10）**：可随时物理删除并通过 `pnpm fkb:reconcile --rebuild-index`（生产机 `node /opt/fkb/apps/server/dist/cli/reconcile.js --rebuild-index`）从 `repo/`、`vault_l2/` 存根与未压实 `streams/captures/` 无损重建。
**零泄露红线（INV-03）**：当 `sensitivity = 'L2'` 时，`entries_meta.body_plain` 与 `entries_meta.ext_json` 必须恒为 `NULL`，`entries_fts.body_plain` 必须恒为空串 `''`。

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE entries_meta (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  supersedes_id TEXT,
  merged_into_id TEXT,                   -- v1.8 双实体合并后被作废源实体指向的保留目标 ID（带索引 idx_entries_merged_into）
  stage TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  importance TEXT NOT NULL,
  audience TEXT NOT NULL,
  owner_id TEXT,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  type TEXT NOT NULL,
  knowledge_kind TEXT,
  speaker_id TEXT,
  is_calibration INTEGER NOT NULL DEFAULT 0,
  is_redline INTEGER NOT NULL DEFAULT 0,
  redline_l1_summary TEXT,
  domain TEXT NOT NULL,
  scope TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  occurred_at TEXT,
  first_valid_from TEXT NOT NULL DEFAULT '', -- 首次生效时间，作为跨 ID 取代的稳定切分点（P1-01）
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  deprecated_at TEXT,
  confidence TEXT NOT NULL,
  stub_title TEXT NOT NULL,
  aliases_json TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  relations_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  derived_by TEXT,
  derived_at TEXT,
  origin_verified INTEGER NOT NULL DEFAULT 0,
  source_json TEXT NOT NULL,
  attachments_json TEXT NOT NULL,
  ext_json TEXT,                         -- L2 恒为 NULL
  body_plain TEXT,                       -- L2 恒为 NULL
  content_hash TEXT NOT NULL DEFAULT '',
  git_commit_sha TEXT NOT NULL
);

CREATE TABLE entry_relations (
  entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  rel_type TEXT NOT NULL DEFAULT 'relates_to',
  edge_origin TEXT NOT NULL DEFAULT 'relation' CHECK (edge_origin IN ('relation', 'evidence')),
  PRIMARY KEY (entry_id, target_id, rel_type, edge_origin)
);
CREATE INDEX idx_relations_target_type ON entry_relations(target_id, edge_origin, rel_type, entry_id);
CREATE INDEX idx_relations_source_type ON entry_relations(entry_id, edge_origin, rel_type, target_id);

CREATE TABLE entry_tags (
  entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (entry_id, tag)
);
CREATE INDEX idx_entry_tags_tag ON entry_tags(tag, entry_id);

-- v1.5 L1 活跃/冷冻待办投影子表（在线发布与 rebuildIndex 共用 syncEntryTodoProjection；软删/作废/L2/非待办显式 DELETE）
CREATE TABLE entry_todos (
  entry_id TEXT PRIMARY KEY REFERENCES entries_meta(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'doing', 'done', 'canceled')),
  quadrant TEXT NOT NULL CHECK (quadrant IN ('q1', 'q2', 'q3', 'q4')),
  priority TEXT NOT NULL CHECK (priority IN ('high', 'medium', 'low')),
  project_id TEXT,
  assignee_id TEXT,
  due_at INTEGER,                        -- UTC epoch ms
  scheduled_at INTEGER,                  -- UTC epoch ms
  completed_at INTEGER,                  -- UTC epoch ms
  is_blocked INTEGER NOT NULL DEFAULT 0 CHECK (is_blocked IN (0, 1))
);
CREATE INDEX idx_entry_todos_board ON entry_todos(status, quadrant, due_at, entry_id);
CREATE INDEX idx_entry_todos_assignee ON entry_todos(assignee_id, status, entry_id);
CREATE INDEX idx_entry_todos_project ON entry_todos(project_id, status, entry_id);

-- 所有入索引文本先经 tokenizeForFtsIndex (Intl.Segmenter('zh-CN')) 预分词为空格分隔词元
CREATE VIRTUAL TABLE entries_fts USING fts5(
  id UNINDEXED,
  stub_title,
  aliases_text,
  domain,
  body_plain,
  tokenize = 'unicode61'
);

-- v1.2 历史版本与历史全文索引（仅限 L1 非删除条目，L2/L3_POINTER/已删禁止入表，L1 转非 L1 时同步物理清除）
CREATE TABLE entries_history (
  entry_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  seq INTEGER NOT NULL,
  frontmatter_json TEXT NOT NULL,
  body_plain TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  occurred_at TEXT,
  recorded_at TEXT NOT NULL,
  deprecated_at TEXT,
  stage TEXT NOT NULL,
  supersedes_id TEXT,
  git_commit_sha TEXT NOT NULL,
  PRIMARY KEY (entry_id, version)
);
CREATE INDEX idx_entries_history_entry ON entries_history(entry_id, seq ASC);

CREATE VIRTUAL TABLE entries_history_fts USING fts5(
  entry_id UNINDEXED,
  version UNINDEXED,
  content_hash UNINDEXED,
  stub_title,
  aliases_text,
  domain,
  body_plain,
  tokenize = 'unicode61'
);

-- v1.2 决定确认与执行进度投影（真源位于 repo/governance/decisions/{entry_id}.json）
CREATE TABLE decision_governance (
  entry_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  record_json TEXT NOT NULL
);

-- v1.4 问题场景域包规则投影（真源位于 repo/governance/domain-packs/{pack_id}.json）
CREATE TABLE domain_packs (
  pack_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  rule_json TEXT NOT NULL
);

CREATE TABLE captures_recent (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  owner_id TEXT,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('note', 'event')),
  content_l1 TEXT NOT NULL,              -- 仅存 L1 流水，L2 熔断严禁写入本表
  recorded_at TEXT NOT NULL,
  occurred_at TEXT,
  consolidated INTEGER NOT NULL DEFAULT 0 CHECK (consolidated IN (0, 1))
);

CREATE INDEX idx_entries_lookup ON entries_meta(audience, domain, stage, type);
CREATE INDEX idx_entries_supersedes ON entries_meta(supersedes_id);
CREATE INDEX idx_entries_merged_into ON entries_meta(merged_into_id);
CREATE INDEX idx_captures_recent_lookup ON captures_recent(audience, domain, consolidated, recorded_at);
```

---

生产启动从 Git 和活跃 JSONL 重建以上表。旧索引缺少来源、附件和关系字段，离线工具需先执行重建。遇同一 ID 出现在多份 Markdown 时，重建抛出 `ERR_DUPLICATE_ENTRY_ID` 并保留原索引。关系索引只存条目 ID，按目标 ID 批量读取后仍需逐条鉴权。

## 3. 物理文件落盘格式契约

### 3.1 Git 归档 Markdown（`repo/entries/.../{ulid}.md`）

增量写入与重建均按修订顺序计算 `first_valid_from`。提前取消且未生效的排期在重新启用时重算起点，已经生效的后继改版保留原切换边界。`evidence_json` 同步保存服务端写入的祖先快照，历史观察逐版本处理来源失效。

历史回放按第一父链读取，用 NUL 分隔 Git 日志字段，按对象声明的字节数读取正文。日志和批量对象输入输出通过创建后立即解除目录链接的临时文件传输，读取结束或失败后关闭文件描述符。重建时需为 Git 输出预留临时磁盘空间，历史版本集合也会占用内存。
- **路径规则**：
  - `audience = 'private'` → `repo/entries/private/{owner_id}/{id}.md`
  - `audience = 'family'` → `repo/entries/family/{id}.md`
  - `audience = 'workspace'` → `repo/entries/workspace/{domain}/{id}.md`
- **内容规则**：
  - **L1 / L3_POINTER**：YAML Frontmatter（完整通过 `EntryFrontmatterSchema` 校验）+ Markdown 正文。
  - **L2 存根**：YAML Frontmatter（仅保留脱敏元数据与 `stub_title`，**省略 `ext`**）+ 固定占位符正文 `<!-- SEALED_IN_VAULT_L2 -->`。对于 L2 `todo`，公开存根额外将 `stub_title` 替换为固定占位符 `[L2 受控待办]` 并清空公开 `tags`（非待办显式 L2 保留人工脱敏存根以维持既有检索契约）。真实正文、`ext` 及（待办的）`stub_title`/`tags` 封存在 `vault_l2/archived/{id}.sealed`。
- **Git Commit Trailer**：自动合入提交附带 `FKB-Batch-Id: {batch_id}`、`FKB-Actor: {user_id}/{client_id}`（且提交标题强制单行化）；逆序 `git revert` 提交写入 `FKB-Rollback: 1` 与 `FKB-Reverts: {commit_sha}`，`rebuildIndex` 仅在非归档回滚提交中识别撤回标记以剔除已撤回提交（零依赖 `control.sqlite`）。
- **治理真源目录（`repo/governance/`）**：
  - `repo/governance/decisions/{entry_id}.json`：保存经人工确认的 `decision` 确认主体、时间、绑定 `revision`、执行状态（`unknown`/`not_started`/`implemented`/`validated`）及脱敏证据引用（不含自由文本与 L2 明文），更新进度不改写决定 Markdown 与版本号。
  - `repo/governance/domain-packs/{pack_id}.json`：保存 v1.4 问题场景域包的问题、用途与筛选规则（不保存静态摘要）。

正文首尾空白、缩进、空行和换行符按原字符串往返。历史文件以磁盘中存储的内容为准，无法区分早期序列化器自动补上的末尾换行与用户输入的换行。

#### 归档失败恢复

[发布逻辑](../../packages/storage/src/archive-publication.ts)在独占数据仓库内执行，适用于自动合入、批准、管理员删除和离线创世导入。

1. 检查归档工作目录干净，在 `state/archive-pending.json` 原子写入事务 ID、父提交、涉及的归档路径及待替换的旧密文。恢复记录权限 0600，不含 L2 明文。
2. 本地数据提交携带 `FKB-Transaction` 标识。对账位置、`last_archive_transaction` 和对应审批、自动合入批次及幂等回执按适用路径在同一控制库事务内提交。派生索引先完成，控制库成功后清理恢复记录。
3. 提交失败或中途退出时，恢复程序对照控制库完成标记。已确认的版本保留，未确认的版本只在父提交及事务身份匹配时撤销本次提交并恢复原文件和密文。索引已提交但控制库提交失败时停用索引并保留恢复记录，停服重建后继续。发现无关 HEAD 变动或未提交文件时拒绝发布新索引。

### 3.2 `age` 加密文件（`vault_l2/{archived,quarantine}/*.sealed`）
- 标准 `age` ASCII Armor 格式（`-----BEGIN AGE ENCRYPTED FILE-----`），离线可直接用 `age --decrypt -i key.txt` 解密。
- 解密后载荷结构：
  - `vault_l2/archived/{entry_id}.sealed`：UTF-8 JSON `{ "id": "<ulid>", "version": 1, "stub_title"?: "<real title>", "tags"?: ["..."], "body": "<markdown>", "ext": { ... } }`（或带 YAML frontmatter 的完整 Markdown，离线逃生可读；L2 待办通过 `stub_title` 与 `tags` 在解密时完整还原）。
  - `vault_l2/quarantine/{id}.sealed`：UTF-8 JSON，保存待裁决的完整捕获原文或提案载荷。

### 3.3 月分片流水与压实墓碑（`streams/captures/`）
- **活跃流水**（`captures-YYYY-MM.jsonl`）：每行一条单行 JSON（仅 L1）：
  ```json
  {"id":"01J...","recorded_at":"2026-12-13T10:00:00+08:00","user_id":"u_member_01","client_id":"c_member_wb","audience":"family","domain":"home","kind":"event","content":"...","sha256":"..."}
  ```
- **满 12 个月压实墓碑**（`captures-YYYY-MM.tombstone.jsonl`）：每小时巡检将已满 12 个月且逐条确认已处理的分片抹除 `content`，替换为墓碑行并删除原分片：
  ```json
  {"capture_id":"01J...","recorded_at":"2026-12-13T10:00:00+08:00","user_id":"u_member_01","client_id":"c_member_wb","sha256":"..."}
  ```

### 3.4 哈希链审计日志（`streams/audit/audit-YYYY-MM.jsonl`）
- 每次鉴权失败、票据申领/审批/消费/越权拒止、队列裁决、批次合入/回滚均追加一行，包含前一行的 `prev_hash` 与当前行 `hash`（SHA-256 链式防篡改）；若审计详情涉及 L2 上下文，详情字段必须先调用 `VaultKeyring.sealToArmored()` 同级加密（禁止明文入审计，L3 命中只记规则代号绝不记原文）。

### 3.5 内容寻址附件（`cas/sha256/{前2位}/{完整64位sha256}.{ext}`）
- 附件经 `POST /api/attachments` 通过 MIME 白名单与 L3 强特征扫描后，计算全文 SHA-256 落盘；相同内容天然幂等去重，Frontmatter `attachments` 字段仅保存 64 位小写 hex 哈希。
