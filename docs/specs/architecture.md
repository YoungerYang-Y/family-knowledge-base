# 系统架构与存储拓扑

> **所属模块**：全仓（`@fkb/*`） | **当前状态**：Step 1–4 工程代码已落地，待阿里云 2C2G 上机部署与 14 天 dry-run 观察

## 1. 运行拓扑

单一 Node 22 LTS 进程（`fkb-server`）独占读写数据目录，消除多进程文件锁与 Git 并发冲突。远程 MCP 统一使用 Streamable HTTP（`/mcp`），Admin UI 默认仅监听 `127.0.0.1:8788` 通过 SSH 隧道访问。

```text
[公网接入客户端（与品牌解耦）]
  ├─ 全能管家凭证 (admin + can_curate=true，如云端 Muse)
  ├─ 成员日常凭证 (member，如 WorkBuddy)
  └─ 专项工作区凭证 (指定用户 + workspace:coding，如 IDE Agent)
          │ HTTPS (TLS 1.3, 443)
┌─────────────────────────────────────────────────────────────┐
│ Caddy / Nginx 反向代理 (TLS 卸载、IP 限流、Header 清洗)       │
└─────────┬─────────────────────────────────────────┬─────────┘
          │ /mcp, /api/attachments                  │ 127.0.0.1:8788 (SSH 隧道)
          ▼                                         ▼
┌─────────────────────────────────────────────────────────────┐
│ fkb-server (Node 22 LTS, systemd, 单进程独占写锁)             │
│  ├─ Auth Gateway (纯 Bearer SHA-256 映射 → User + Client)    │
│  ├─ Core Engine (RBAC + 空间收窄、熔断、自动流转、三层召回)     │
│  ├─ Vault Keyring (仅驻内存 age 私钥，重启默认 LOCKED)        │
│  └─ Admin SSR UI (Hono 直出 HTML，零前端构建)                 │
└────┬──────────────┬──────────────┬──────────────┬───────────┘
     ▼              ▼              ▼              ▼
[Git 归档真源] [L2 密文载荷区] [JSONL 分片流水] [双 SQLite]
                          │ 每日 03:30 树外独立进程
                          ▼ [Restic 异地加密备份 → 阿里云 OSS]
```

## 2. Monorepo 分层与依赖方向

```text
packages/schema   (零 IO：Zod 契约、6 工具入参出参、错误码)
packages/crypto   (零业务：age 信封加密、L3 强特征检测器)
        │
        ▼
packages/storage  (Git 原子事务、JSONL 月分片压实、双 SQLite、CAS 附件、中文分词)
        │
        ▼
packages/core     (RBAC+凭证求值、熔断、80% 自动流转、实体切片、三层召回)
        │
   ┌────┴────┐
   ▼         ▼
apps/server  packages/eval (含 src/fixtures/ 种子集)
  └─ src/cli/ (reconcile / bootstrap / init-vault / compile-skill，编译至 dist/cli/*.js)

ops/         (零 Node 构建：systemd / caddy / break-glass / skill 母版)
```

## 3. 磁盘布局（`/var/lib/fkb`，权限 `0700`）

数据目录位于代码树外，禁止进入任何远端 Git 仓库：

```text
/var/lib/fkb/
├── config/
│   ├── admin-session.key          # 管理面会话 Cookie HMAC 签名密钥（0600，重启复用，删除可吊销全量会话）
│   ├── idempotency.key            # 未配置外部密钥时生成，与控制库配对恢复
│   └── vault.json                 # age 公钥 + 主口令 scrypt 加密的私钥信封（无明文密钥）
├── repo/                          # 本地 Git 归档真源（服务端独占 commit）
│   ├── entries/
│   │   ├── private/{user_id}/{ulid}.md
│   │   ├── family/{ulid}.md
│   │   └── workspace/{domain}/{ulid}.md
│   ├── governance/
│   │   ├── decisions/{ulid}.json  # v1.2 决定确认与执行进度真源（无 L2 明文）
│   │   └── domain-packs/{id}.json # v1.4 问题场景域包规则真源
│   └── tombstones/
├── vault_l2/
│   ├── archived/{ulid}.sealed     # 已归档 L2 正文与 ext（age 密文）
│   └── quarantine/{id}.sealed     # 熔断/待裁决 L2 密文隔离区
├── cas/
│   └── sha256/{前2位}/{完整sha256}.{ext}
├── streams/
│   ├── captures/captures-YYYY-MM.jsonl   # 满 12 个月整片压实为 .tombstone.jsonl
│   └── audit/audit-YYYY-MM.jsonl         # 哈希链审计流水，敏感载荷同级加密
└── state/
    ├── control.sqlite             # 控制面：用户、凭证、队列、票据、幂等、批次、系统状态
    └── index.sqlite               # 派生索引：entries_meta、entries_fts、captures_recent（可删重建）
```

## 4. 身份与双重空间权限模型

### 第一层：用户角色与归属/裁决解耦

| 角色 | 日常 MCP 空间上限 | L2 / L3 | 管理面 |
|---|---|---|---|
| `member` | 自身 `private`、`family`、已授权 `workspace` | L3 仅指针卡；L2 只见存根，熔断路由至 `l2_arbiter_user_id` | 仅限本人登录确认自身 `private` 提案与决定进度（无系统运维权限） |
| `admin` | 自身 `private`、`family`、已授权 `workspace`（日常与管理面均禁跨读或代批他人 `private`） | 同上；消费/整理 L2 须走 `request_access` 票据 | 独占系统运维（解锁私钥、批票据、管凭证、整批回滚、域包规则）与家庭/工作区裁决 |

`users.l2_arbiter_user_id` 将归属者与裁决者解耦，未来将另一半敏感数据裁决权下放时仅修改字段与管理视图，无需迁移文件或 Git 历史。

### 第二层：客户端凭证收窄

每个 Agent 客户端拥有独立静态 Bearer 凭证（`fkb_live_{32位Base62}`，数据库仅存 SHA-256），解析为 `AuthContext { user, client }`：
- `allowed_audiences` 与 `workspace_whitelist` 恒为用户权限子集（例如 IDE 编码凭证仅放行 `workspace:coding`，即使发生提示词注入也无法触碰 `family`/`private`）。
- `can_curate` 仅授予管理员指定的管家凭证（如 Muse）：可拉取待整理流水、刷新巡检心跳、发起 `request_access(mode:"curate")`，仍无常驻 L2 读、无自批、无删除、无跨读他人 `private` 流水。

## 5. 三层召回体系

1. **热地图（`context` 开场加载，≤ 1500 字）**：字典序稳定前缀输出可见实体目录（`id + stub_title + aliases`）、`is_calibration` 行为校准规则、`is_redline` 脱敏红线摘要，以及近 14 天活跃短中期目标与挂起决策；`frozen` 条目硬过滤不入热地图。
2. **域场景包（`context(domain)` 按任务装配）**：按指定域拼接该域 `high`/`critical` 级 L1 约束与关键规范。
3. **温检索（`search` + `get` 按需深查）**：`canAccessSpace` 强制 SQL 过滤；FTS5 BM25（`Intl.Segmenter` 预分词）+ `aliases` 精确加权 + 阶段衰减（`archived: 1.0`、`captures_recent: 0.7`、`frozen: 0.6`、`superseded: 0.25`）；实体页按调用方权限实时切片组装 L1 条目。

热地图按[六工具契约](./mcp-contract.md)优先保留红线并显式标识截断，域包单独计量。实体切片通过 `entry_relations` 批量查询候选，逐条复核空间权限。自动合入和审批共用归档逻辑，审批冲突保留待处理状态。

## 6. HTTP 端点、管理面与后台守护契约（`apps/server`）

### 6.1 公网接入端口（默认 `127.0.0.1:8787`，经 Caddy 反代暴露 HTTPS）
- `POST /mcp`：MCP Streamable HTTP 单一入口；强制 Bearer 常量时间鉴权（SHA-256 比对）与按 `client_id` 的 RPM / 日写配额滑动窗口限流。
- `POST /api/attachments`：独立 Bearer 鉴权附件上传（不走 MCP 工具参数）；在解析 multipart 前校验 `Content-Length`，并在读取时累计实际字节数。即使没有声明长度，超过 20 MiB + 256 KiB 的请求也会中断读取并返回 `413`。通过限额检查后，校验 MIME 白名单（拒绝可执行脚本/二进制），并对文件名及文本/PDF 抽取内容同步执行 `detectL3Violation` 与证照关键词拦截，通过后落 `cas/` 返回 64 位 SHA-256。
- `GET /health`：最小存活探针（不含敏感状态）。

MCP `tools/list` 的六工具参数声明直接复用 Zod 契约的对象结构，完整保留必填项、字段限制与嵌套结构；`search`、`get`、`propose` 的顶层交叉校验仍在核心入口执行。`propose` 的 SDK 适配对象保留原始治理字段直至核心拒绝，避免提前剥除字段后误写；标签归一化可重复执行，已有调用参数与重新发现工具的客户端使用相同校验路径。

### 6.2 管理面端口（默认 `127.0.0.1:8788`，仅本地 SSH 隧道；绑定 `user_id` 会话 + 可选个人 TOTP + 5 次失败封 IP）
采用 Hono SSR 直出 HTML（零前端打包构建）；高容量知识列表（`entries`、`captures`）与待办双视图看板（`todos`）在服务端先完成会话空间与可见性投影后再执行筛选与真分页切片，并通过受同一会话中间件保护的 `GET /partials/entries`、`GET /partials/captures`、`GET /partials/todos`（`Cache-Control: no-store`）支持无整页刷新的局部翻页与筛选，其余低频审批与治理表格保留本地筛选联动分页与每页条数切换；管理面会话 Cookie 绑定 `users.user_id` 并在全视图执行 `private` 空间隔离（`decision` 采纳、`POST /decisions/:id/execution` 及全部待办读写接口 `GET /partials/todos`、`POST /todos`、`POST /todos/:id/transition`、`POST /captures/:id/promote(type=todo)` 强制已登录绑定会话，废止匿名回环直接裁决），固定核心模块：
1. **L2 密钥环控制台**：查看 `LOCKED / UNLOCKED` 状态、输入主口令内存挂载私钥、一键锁定清零内存掩码。
2. **三行例外审批台**：展示 `old_summary_line → new_summary_line (change_summary) → source_line`，附服务端 Diff 折叠兜底，提供“同意 / 拒绝”两键裁决。
3. **L2 访问票据放行台**：展示申领用户、客户端、模式（`curate / consume`）、意图与目标存根清单；验证 TOTP 后签发默认 **15 分钟有效期、限次（默认 `max_reads=3`）** 票据。
4. **成员凭证与批次治理台**：签发/吊销静态 Bearer 凭证、切换 `auto_archive_dry_run` 开关、按 `batch_id` 一键逆序回滚管家自动合入批次。
5. **待办四象限与状态看板（v1.5，`todos` 页签）**：状态 4 列（`backlog`/`todo`/`doing`/`done`，已完成默认含近 14×24h 下界）与四象限 2×2 双视图共用组合筛选、互斥的已取消/已冷冻独立分页分组与 `Asia/Shanghai` 截止徽章，提供快捷建卡（`POST /todos`）、状态/属性/冻结解冻流转（`POST /todos/:id/transition`，从原始归档合并禁回写不可信包装）、流水转卡（`POST /captures/:id/promote`）及条目页 `todo` 筛选摘要。

待办抽屉按已保存正文的行号勾选步骤。正文有未保存修改时须先保存，快捷勾选请求进行期间正文只读。并发刷新时只有最后发起的请求可以更新看板、统计、地址栏及加载状态。

`POST /batches/:batchId/rollback` 遇到冲突立即停止，已撤回的提交保持撤回。JSON 响应返回 HTTP 409、`status=ROLLBACK_CONFLICT`、`conflictSha` 和 `revertedShas`。表单重定向后显示冲突提交、已撤回数量和人工处理提示。

运行中重建索引失败时，依赖索引的管理面请求和已鉴权的 MCP 请求返回 HTTP 503。管理员仍可通过 `POST /ops/reconcile` [重建索引](../runbooks/incident-and-rollback.md#2-管家异常批次一键回滚)。

所有看板列表、摘要及统计先执行会话空间投影；观察还须复用 MCP 的 `evaluateObservationAtRead`，来源链删除、升为 L2 或失权时整条隐藏。待审和历史提案对新观察及 Diff 旧目标执行相同检查，不保留派生摘要或计数。无法从可信信息确定空间的旧密文提案对所有身份默认隐藏，指派裁决人或兼容模式均不豁免。

匿名登录页可显示动态码输入框，但不按全局配置将其标为必填；服务端按最终身份统一校验，个人 TOTP 优先，仅管理员回落到全局 TOTP。管理面会话签名密钥持久化于 `config/admin-session.key`（权限 `0600`，服务重启后既有会话保持有效），并叠加用户角色、口令哈希与 TOTP 密钥指纹参与 HMAC 计算（单用户凭据变更仅使该用户旧会话失效）；管理面所有非安全方法（`POST`/`PUT`/`PATCH`/`DELETE`）对浏览器 `Origin` 与 `Sec-Fetch-Site` 强制同源校验，拦截跨站与本机跨端口 CSRF。普通成员会话的首屏统计跳过全局 CAS 目录扫描与月度审计链重算，避免泄露全局运维计数；管理面批准/拒绝 L2 票据与解锁/锁定 L2 主密钥环均写入不可篡改月度审计哈希链（绝不记录任何口令内容）。成员录入的用户与裁决人 ID 复用 `SafeActorIdSchema`（1–64 位字母、数字、下划线或连字符）；存量含点号 ID 仍可登录并使用经过签名的会话。

### 6.3 进程内/定时守护巡检

- 启动时先按[归档恢复协议](./storage-schema.md)处理未完成的发布，再重建索引。遇到无法归属的提交或脏归档时停止启动，保留现场。
- 在线备份需要单写进程及 Linux `/proc`。备份任务与服务通过本地请求 ID 和 `SIGUSR2` 协调，服务在同一同步操作中生成控制库快照和独立文件副本。完成目录为 `state/backup/ready/`。复制期间请求与巡检会暂停，Restic 上传期间可继续写入。失败或存在未恢复的发布时禁止上传。详见[恢复手册](../runbooks/backup-and-restore.md)。
- **告警巡检**：`last_steward_sync_at` > 48h 失联、`proposals_queue` `PENDING` > 15 条或最老 > 7 天、`L3_POINTER` 进入 `expires_at - alert_days_before` 窗口 → 触发境内 Webhook（飞书/企微/Bark 模板，内置 5 秒超时与单条推送异常隔离），只催办不自动批驳；巡检同时清理 `idempotency_store` 中超过 30 天的历史幂等记录。
- **月度流水压实**：每小时巡检满 12 个月的 `captures-YYYY-MM.jsonl`，逐条按分片 ID 查询索引，只有全部 `consolidated=1` 才压实为 `.tombstone.jsonl`；仍有待整理记录则保留。任一 ID 缺行时保留原文件，记录 `CAPTURE_COMPACTION_BLOCKED` 审计并触发同名 Webhook 告警，停服重建后再处理。
- **启动对账**：在打开引擎索引、监听 HTTP 或启动巡检前，始终从 Git 归档和活跃 L1 流水构建临时索引，成功后原子替换 `index.sqlite` 并更新 `last_reconciled_git_head`。HEAD 未变、无 Git 提交、索引缺失或部分缺行均走同一路径。发现归档重复 ID 时以 `ERR_DUPLICATE_ENTRY_ID` 拒绝启动、清理临时库，保留原索引与对账标记，禁止按路径顺序覆盖。
- **幂等密钥**：生产入口将可选 `FKB_IDEMPOTENCY_HMAC_KEY` 原值交给引擎；未配置时读取 `config/idempotency.key`。仅在无历史幂等记录时允许独占创建随机 32 字节十六进制密钥文件（`0600`），后续启动复用。控制库已有记录但密钥缺失时拒绝启动（`ERR_IDEMPOTENCY_KEY_MISSING`）；非法文件或空环境值为 `ERR_IDEMPOTENCY_KEY_INVALID`，与已有校验值不匹配为 `ERR_IDEMPOTENCY_KEY_MISMATCH`。恢复必须配对还原控制库和原密钥，不能用新密钥替换。
