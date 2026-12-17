# 系统架构与存储拓扑

> **所属模块**：全仓（`@fkb/*`） | **当前状态**：v1.8 工程代码与安全不变量测试已全部落地

## 1. 运行拓扑

单一 Node 22 LTS 进程（`fkb-server`，支持原生 `systemd` 或单机 Docker Compose 部署）独占读写数据目录，消除多进程文件锁与 Git 并发冲突。远程 MCP 统一使用 Streamable HTTP（`/mcp`），Admin UI 默认仅监听 `127.0.0.1:8788`，经 Tailscale Serve 私网 HTTPS 或 SSH 隧道访问。

```text
[公网接入客户端（与品牌解耦）]
  ├─ 主力大管家工作台 (admin + can_curate/can_arbitrate/can_read_l2=1/1/1)
  ├─ 云端整理管家凭证 (admin + can_curate=1, can_arbitrate=0, can_read_l2=0，如 Muse)
  ├─ 成员日常凭证 (member，如 WorkBuddy)
  └─ 专项工作区凭证 (指定用户 + workspace:coding，如 IDE Agent)
          │ HTTPS (TLS 1.3, 443)
┌─────────────────────────────────────────────────────────────┐
│ Caddy / Nginx 反向代理 (TLS 卸载、IP 限流、Header 清洗)       │
└─────────┬─────────────────────────────────────────┬─────────┘
          │ /mcp, /api/attachments                  │ 127.0.0.1:8788 (Tailscale Serve / SSH 隧道)
          ▼                                         ▼
┌─────────────────────────────────────────────────────────────┐
│ fkb-server (Node 22 LTS, systemd/Compose, 单进程独占写锁)    │
│  ├─ Auth Gateway (纯 Bearer SHA-256 映射 → User + Client)    │
│  ├─ Core Engine (RBAC + 空间收窄、熔断、自动流转、三层召回)     │
│  ├─ Vault Keyring (仅驻内存 age 私钥，重启默认 LOCKED)        │
│  └─ Admin SSR UI (Hono 直出 HTML + Tailwind v4 CSS，无 SPA)  │
└────┬──────────────┬──────────────┬──────────────┬───────────┘
     ▼              ▼              ▼              ▼
[Git 归档真源] [L2 密文载荷区] [JSONL 分片流水] [双 SQLite]
                          │ 每日 03:30 树外独立进程
                          ▼ [Restic 异地加密备份 → 阿里云 OSS]
```

## 2. Monorepo 分层与依赖方向

```text
packages/schema   (零 IO：Zod 契约、6 工具扁平与治理入参出参、错误码)
packages/crypto   (零业务：age 信封加密、RFC 6238 TOTP 算法、L3 强特征与载荷递归检测器)
        │
        ▼
packages/storage  (Git 原子事务、JSONL 月分片压实、双 SQLite、认证密钥加载器、CAS 附件、中文分词)
        │
        ▼
packages/core     (三布尔位 RBAC+凭证求值、熔断、两阶段批量审批、双实体合并、Skill 编译器、三层召回)
        │
   ┌────┴────┐
   ▼         ▼
apps/server  packages/eval (含 src/fixtures/ 种子集)
  └─ src/cli/ (reconcile / bootstrap / init-vault / compile-skill / admin-auth / backup-request，编译至 dist/cli/*.js)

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
| `admin` | 自身 `private`、`family`、已授权 `workspace`（日常与管理面均禁跨读或代批他人 `private`） | 默认仅见存根、须走 `request_access` 票据；显式授予 `can_read_l2=1` 的凭证在密钥环 `UNLOCKED` 且非受限态下可在管辖空间常驻免票读 L2 并记审计（见 [ADR-0002](../adr/0002-steward-arbitration-and-l2-residency.md)） | 独占系统运维（解锁私钥、批票据、管凭证、整批回滚、域包规则）与家庭/工作区裁决 |

`users.l2_arbiter_user_id` 将归属者与裁决者解耦，未来将另一半敏感数据裁决权下放时仅修改字段与管理视图，无需迁移文件或 Git 历史。

### 第二层：客户端凭证收窄

每个 Agent 客户端拥有独立静态 Bearer 凭证（`fkb_live_{32位Base62}`，数据库仅存 SHA-256），解析为 `AuthContext { user, client }`：
- `allowed_audiences` 与 `workspace_whitelist` 恒为用户权限子集（例如 IDE 编码凭证仅放行 `workspace:coding`，即使发生提示词注入也无法触碰 `family`/`private`）。
- 三布尔位能力开关（[ADR-0002](../adr/0002-steward-arbitration-and-l2-residency.md)）：`can_curate`（整理流水、观察归纳与管家配额）、`can_arbitrate`（仅限 `admin`，管辖空间内提案批驳、本人裁决票据批驳、跨端替换与决定执行登记）、`can_read_l2`（仅限 `admin`，解锁且非受限态下管辖空间常驻免票读 L2 与预审待审 L2 提案）。管理员降级为 `member` 时同事务自动清零其名下全部凭证后两项开关；支持 `:8788` `POST /credentials/:clientId/permissions` 与 `admin-auth set-credential-perms` 热编辑而不轮换 Token。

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

### 6.2 管理面端口（默认 `127.0.0.1:8788`，经 Tailscale Serve 私网 HTTPS 或 SSH 隧道访问；v1.6 统一个人账号与多因子认证）
采用 Hono SSR 直出 HTML（零前端打包构建）；高容量知识列表（`entries`、`captures`）与待办双视图看板（`todos`）在服务端先完成会话空间与可见性投影后再执行筛选与真分页切片，并通过受同一会话中间件保护的 `GET /partials/entries`、`GET /partials/captures`、`GET /partials/todos`（`Cache-Control: no-store`）支持无整页刷新的局部翻页与筛选，其余低频审批与治理表格保留本地筛选联动分页与每页条数切换；**全面废止匿名回环登录、默认主管理员、全局登录口令（`FKB_ADMIN_MASTER_PASS`）与全局 TOTP（`FKB_ADMIN_TOTP_SECRET`）**，管理面固定 6 个核心模块：
1. **L2 密钥环控制台**：查看 `LOCKED / UNLOCKED` 状态、输入主口令内存挂载私钥、一键锁定清零内存掩码（登录与恢复不解锁 L2）。
2. **三行例外审批台（v1.8 完整 Diff 与模式 B）**：展示 `old_summary_line → new_summary_line → source_line` 与完整元数据/正文 Diff（解锁态 L2 新旧明文对照、`merge_entity` 目标/源/保留三栏对照）；批准既有 L2 `deprecate / merge_entity` 与 MCP 共用同一两阶段发布内核并强制核验管理员本人 6 位 TOTP。
3. **L2 访问票据放行台**：按 `arbiter_user_id` 下推 SQL 仅展示当前管理员本人裁决票据，他人 `private` 目标脱敏为 `[成员私有 L2 条目]`；审批先异步解析请求体再零 `await` 同步校验 `404/403/409` + 个人 TOTP + CAS 更新（冲突返 `409` 不写多余审计），支持签发 `1..1440` 分钟、`1..50` 次票据。
4. **成员凭证、裁决交接与批次治理台**：签发/热编辑三能力开关（不轮换 Token）/轮换/吊销静态 Bearer 凭证；成员改派与管理员停用/降级强制有效接任管理员交接（`replacement_arbiter_user_id`，缺接任人返 `409`）并提供灾备后失效绑定修复入口（`POST /users/:userId/repair-arbiter`）；按 `batch_id` 一键逆序回滚 `auto` 与 `approve` 批次。
5. **待办四象限与状态看板（v1.5，`todos` 页签）**：状态 4 列（`backlog`/`todo`/`doing`/`done`，已完成默认含近 14×24h 下界）与四象限 2×2 双视图共用组合筛选、互斥的已取消/已冷冻独立分页分组与 `Asia/Shanghai` 截止徽章，提供快捷建卡（`POST /todos`）、状态/属性/冻结解冻流转（`POST /todos/:id/transition`，从原始归档合并禁回写不可信包装）、流水转卡（`POST /captures/:id/promote`）及条目页 `todo` 筛选摘要。
6. **个人设置 → 账号安全（v1.6，`security` 页签）**：查看与撤销本人服务端活跃会话（8 小时有效期）、管理普通成员 30 天固定到期可信设备、修改个人密码、成员自主启用 TOTP 或正常更换验证器设备；同时提供独立认证路由 `/login`、`/login/totp`、`/activate`、`/activate/bind`、`/activate/skip-mfa`、`/recover`（忘记密码、恢复码重绑、CLI 应急恢复、灾备快照重验），所有认证页返回 `Cache-Control: no-store`。

待办抽屉按已保存正文的行号勾选步骤。正文有未保存修改时须先保存，快捷勾选请求进行期间正文只读。并发刷新时只有最后发起的请求可以更新看板、统计、地址栏及加载状态。

`POST /batches/:batchId/rollback` 遇到冲突立即停止，已撤回的提交保持撤回。JSON 响应返回 HTTP 409、`status=ROLLBACK_CONFLICT`、`conflictSha` 和 `revertedShas`。表单重定向后显示冲突提交、已撤回数量和人工处理提示。

运行中重建索引失败时，依赖索引的管理面请求和已鉴权的 MCP 请求返回 HTTP 503。管理员仍可通过 `POST /ops/reconcile` [重建索引](../runbooks/incident-and-rollback.md#2-管家异常批次一键回滚)。

所有看板列表、摘要及统计先执行会话空间投影；观察还须复用 MCP 的 `evaluateObservationAtRead`，来源链删除、升为 L2 或失权时整条隐藏。待审和历史提案对新观察及 Diff 旧目标执行相同检查，不保留派生摘要或计数。无法从可信信息确定空间的旧密文提案对所有身份默认隐藏，指派裁决人或兼容模式均不豁免。

**管理面个人认证、设备信任与防线（v1.6）**：
- **两步登录与角色规则**：登录必填 `user_id`；`admin` 每次必须完成「个人密码 + 个人 TOTP」两步校验且禁止创建/使用可信设备；`member` 首次激活可跳过绑定（后续可在账号安全页自主启用），验证个人 TOTP 后可主动勾选 **30 天固定到期（不自动续期）** 的可信设备以在 8 小时会话到期后免除日常登录第二步（仍需输入个人密码）。
- **独立认证密钥与状态管理**：个人 TOTP 密钥与待确认绑定由独立于 L2 密钥环的认证密钥（`FKB_AUTH_KEY_FILE` / `/etc/fkb/auth/admin-auth.key`，AES-256-GCM + AAD）加密存储于 `control.sqlite`，L2 处于 `LOCKED` 时正常登录；认证密钥缺失或错配时 fail-closed 拒绝依赖该密钥的验证（HTTP 503），严禁降级免验。服务端在 `web_sessions` / `trusted_devices` 分别追踪会话（8h）与可信设备（30d），首次启用 MFA、换绑、改密/重置密码、恢复、禁用或角色变更时立即全量撤销旧会话与设备信任。
- **限流、同源与隐私边界**：默认回环与 SSH 隧道按账号独立计数，连续失败 5 次暂停相应用途 15 分钟（第一步密码成功不清零计数，不同账号互不干扰，忽略伪造转发头）；仅在可靠识别非回环对端 IP 时叠加 IP 15 分钟封禁。所有非安全方法对浏览器 `Origin`、`X-Forwarded-Host` 与 `Sec-Fetch-Site` 强制同源校验，HTTPS（含 `X-Forwarded-Proto: https`）下 Cookie 自动启用 `Secure`。普通成员首屏统计跳过全局 CAS 扫描与月度审计链重算；管理员录入用户与裁决人 ID 复用 `SafeActorIdSchema`（存量含点号 ID 保留登录兼容），禁止通过 `POST /users` 直写密码或 TOTP 密钥。

### 6.3 进程内/定时守护巡检、只读预检、优雅停机与双部署形态（v1.7）

- **只读启动预检（`preflightProductionDataDir`）**：`createProductionEngine` 与离线 `reconcile` 在任何补建目录、打开可写数据库或执行 `rebuildIndex` 之前，先以只读且 `fileMustExist` 校验根目录、核心子目录树（`config/`、`repo/.git`、`vault_l2/`、`cas/`、`streams/`、`state/`）、属主 UID、`vault.json` 权限与格式、`control.sqlite` 核心表及非空 `users`、以及幂等密钥配对。缺失、脱盘或空库直接拒绝启动并保留现场，严禁自动建空库替代原库。
- **归档恢复与启动对账**：通过只读预检后，先按[归档恢复协议](./storage-schema.md)处理未完成的发布，再从 Git 归档和活跃 L1 流水构建临时索引并原子替换 `index.sqlite`、更新 `last_reconciled_git_head`。发现归档重复 ID 时以 `ERR_DUPLICATE_ENTRY_ID` 拒绝启动、清理临时库，保留原索引与对账标记。
- **优雅停机排空（`ServerLifecycleCoordinator`）**：服务端入口统一处理 `SIGTERM` / `SIGINT`（重复信号幂等复用同一次停机）。进入排空后立即停止受理新巡检、新在线快照及新 HTTP 写请求 / `/mcp` 调用（返回 `503 ERR_SERVER_SHUTTING_DOWN` + `Connection: close`，保留 `/health`），等待全部在途写入（含异步 L2 `age` 加密、提案入库与在途巡检/快照）结束后再锁定清零 `VaultKeyring` 并关闭数据库；排空超时（默认 `FKB_SHUTDOWN_DRAIN_TIMEOUT_MS=25000`，匹配容器 `stop_grace_period: 45s`）时记录 `ERR_SHUTDOWN_DRAIN_TIMEOUT` 并以非零退出中止切换，严禁在仍有写任务时提前关闭数据库。
- **双部署形态与运维 CLI**：完整保留原生 `systemd` 与单机 Docker Compose（`Dockerfile` + `ops/compose/compose.yaml`，Node 为容器 PID 1，仅发布 `127.0.0.1:8787/8788`、`read_only: true`、`bind.create_host_path: false`）两条部署路径；`bootProductionServer()` 将 `authKeyFile / authSecretKey` 单一注入 `createProductionEngine` 由引擎与管理台共享，启动同时执行归档日志恢复与 `approval_cleanup` 收尾自愈；公网仅由宿主机 Caddy 放行 `/mcp`、`/api/attachments`、`/health`（其余 404），私网管理台由宿主机 Tailscale Serve 代理 `127.0.0.1:8788`（保留 SSH 隧道应急）。所有运维命令行统一收口于 `apps/server/src/cli/`：`init-vault`（含容器安全 `--passphrase-file` + `--delivery-file` `0600` 交付）、`reconcile`、`bootstrap`、`compile-skill`（支持 `--variant daily|steward|arbiter` 与 `--capabilities 000..111`）、`admin-auth`（密钥生成/激活/重置/应急码/零管理员引导/存量迁移/灾备清理与重验放行/凭证查询 `list-credentials` /能力热编辑 `set-credential-perms` /轮换吊销）、`backup-request`（容器内零数据库 `SIGUSR2` 触发）。
- **在线备份与双模式调度**：在线备份需要单写进程及 Linux `/proc`。服务启动时通过随机 UUID 临时文件原子发布 `state/backup/protocol`（避免 PID 1 重启后被遗留 `.protocol-1` 阻塞）。宿主机 `ops/systemd/fkb-backup.sh` 显式支持 `FKB_BACKUP_MODE=systemd|compose`（无自动回退）：Compose 模式校验唯一健康容器并固定 `StartedAt`，通过 `docker exec` 调用 `backup-request.js <UUID>` 触发同进程快照，并在上传前核对废弃 `ready/` 安全回收与容器身份一致性。详见[恢复手册](../runbooks/backup-and-restore.md)。
- **告警巡检**：`last_steward_sync_at` > 48h 失联、`proposals_queue` `PENDING` > 15 条或最老 > 7 天、`L3_POINTER` 进入 `expires_at - alert_days_before` 窗口 → 触发境内 Webhook（飞书/企微/Bark 模板，内置 5 秒超时与单条推送异常隔离），只催办不自动批驳；巡检同时清理 `idempotency_store` 中超过 30 天的历史幂等记录。
- **月度流水压实**：每小时巡检满 12 个月的 `captures-YYYY-MM.jsonl`，逐条按分片 ID 查询索引，只有全部 `consolidated=1` 才压实为 `.tombstone.jsonl`；仍有待整理记录则保留。任一 ID 缺行时保留原文件，记录 `CAPTURE_COMPACTION_BLOCKED` 审计并触发同名 Webhook 告警，停服重建后再处理。
- **幂等密钥**：生产入口将可选 `FKB_IDEMPOTENCY_HMAC_KEY` 原值交给引擎；未配置时读取 `config/idempotency.key`。仅在无历史幂等记录时允许独占创建随机 32 字节十六进制密钥文件（`0600`），后续启动复用。控制库已有记录但密钥缺失时拒绝启动（`ERR_IDEMPOTENCY_KEY_MISSING`）；非法文件或空环境值为 `ERR_IDEMPOTENCY_KEY_INVALID`，与已有校验值不匹配为 `ERR_IDEMPOTENCY_KEY_MISMATCH`。恢复必须配对还原控制库和原密钥，不能用新密钥替换。
