# Runbook：Agent 客户端接入与 Skill 编译手册

## 1. Canonical Skill 母版与三档 / 八组合能力位编译规则（v1.8）

母版真源位于 [ops/skill/SKILL.canonical.md](../../ops/skill/SKILL.canonical.md)，由 `@fkb/core` 零 IO 纯函数 `compileCanonicalSkill(canonicalMarkdown, variant, capabilities?)` 按三布尔位（位序：`can_curate / can_arbitrate / can_read_l2`，对应 `000..111`）裁剪 5 组条件标记（`STEWARD_EXTENSION`、`ARBITER_EXTENSION`、`RESIDENT_L2`、`DAILY_STEWARD_L2_TICKET`、`STEWARD_ONLY_L2`）：

1. **`daily`（默认 `000`，亦支持 `001`）**：普通日常端、编码收窄端、家庭成员端；剥离整理与审批扩展。
2. **`steward`（默认 `100`，亦支持 `101`）**：整理管家端；保留 `STEWARD_EXTENSION`，无 `can_read_l2` 时保留 `DAILY_STEWARD_L2_TICKET` 与 `STEWARD_ONLY_L2`。
3. **`arbiter`（默认 `111`，亦支持 `010 / 011 / 110`）**：管理员大管家审批端；保留 `ARBITER_EXTENSION`（四级授权 L0 / 模式 A 单次汇总确认 / 模式 B 个人 TOTP 与 `proposal_view:"full"` 完整审阅），剥离普通端申票停机块，开启 `can_read_l2` 时保留 `RESIDENT_L2`。

编译与凭证能力热编辑命令（不轮换 Token、即时生效）：

```bash
# 按主模板或精确三能力位编译 Skill（未知 --variant 或位串与模板不匹配以非零码退出）
pnpm fkb:compile-skill --variant arbiter --capabilities 111 --out ./SKILL.arbiter.md
pnpm fkb:compile-skill --variant steward --capabilities 100 --out ./SKILL.steward.md
pnpm fkb:compile-skill --variant daily --out ./SKILL.daily.md

# 只读查询凭证能力位（零密钥输出）与热编辑开关（仅 admin 可开 can_arbitrate / can_read_l2）
node apps/server/dist/cli/admin-auth.js list-credentials --data-dir /var/lib/fkb --user-id u_admin
node apps/server/dist/cli/admin-auth.js set-credential-perms --data-dir /var/lib/fkb \
  --client-id c_admin_workbench --can-curate 1 --can-arbitrate 1 --can-read-l2 1
```

也可直接在 `:8788` 管理台「成员与凭证」页对活跃凭证行内保存三开关（`POST /credentials/:clientId/permissions`，不轮换密钥）；变更能力位后请重新编译分发对应 Skill，服务端每次请求仍以实时凭证能力为准。

客户端需识别 `context.truncation` 与 `[到期需复核]` 红线提示；按查询时点 `validity` 采信并在历史问答核对 `search` 与 `get(revisions)` 的 `revision` 引用；区分 `reference`/`suggestion`/`observation` 与人工确认的 `decision`。明确可执行的待办新建、认领、改期、状态与象限更新直接走 `propose(type:"todo")`，模糊想法先记 `capture`；更新待办时须先 `get` 最新版本并剥离服务端只读托管字段 `ext.completed_at`（回传会被拒）。原位更新请保留空间并递增版本。管家先完成整理和心跳，最后报批，收到 `PENDING` 后结束本轮工具调用。

## 2. 通用连接参数与 P7 离线快败红线

服务升级后重新建立 MCP 连接并刷新工具列表。检查 `tools/list` 仍严格为 6 个工具，`search` 必填 `query`，`get` 无全局必填 ID（支持 `ids / proposal_ids / ticket_ids / proposal_view`），`propose` 顶层仅必填 `action` 与 `idempotency_key`，`request_access` 顶层仅必填 `idempotency_key`。检索建议用主体和少量区分词，只有明确要求实体整体情况时才按实体名加载关联资料。按[切片分页契约](../specs/mcp-contract.md#get)读取所需页，首屏没有命中不能直接推断整个实体没有记录。

- **端点**：`https://<your-fkb-domain>/mcp`（Streamable HTTP）
- **请求头**：`Authorization: Bearer fkb_live_<32位随机Base62>`
- **超时与重试（v1.1 P7 强制）**：
  - 单次工具超时设为 `<= 5000ms`，**关闭客户端无限自动重试**。
  - 首轮工具报超时/网络/5xx 时，Agent 必须本轮立即停止调用任何 FKB 工具并降级正常回答；遇到 `401 Unauthorized` 严禁冒充离线，须直接提示凭证失效或错误。

## 3. 各客户端接入与行为调优要点

### 3.0 主力大管家工作台（`c_admin_workbench`，`1/1/1`）
- **凭证能力**：归属有效 `admin` 账号，在 `:8788`「成员与凭证」或 `admin-auth set-credential-perms` 开启 `can_curate=1, can_arbitrate=1, can_read_l2=1`（不轮换 Token、即时生效），空间上限按需覆盖自身 `private`、`family` 与授权 `workspace`。
- **Skill 编译**：使用 `pnpm fkb:compile-skill --variant arbiter --capabilities 111 --out ./SKILL.arbiter.md` 编译分发（含 YAML frontmatter、`ARBITER_EXTENSION` 与 `RESIDENT_L2`，剥离普通端申票停机块）。若工作台不开启常驻 L2 读，则编译 `--variant arbiter --capabilities 110`（仅审 L1 与票据，遇非依赖 `[LOCKED_L2]` 提案可跳过先审其余 L1）。
- **审批与私密输入行为**：
  - **模式 A（L1 / 新建 L2 / 非销毁性 L2 提案）**：须先通过 `get(proposal_ids)`（遇摘要截断时改用 `proposal_view: "full"`）核对完整变更并获取 `review_digest`，再向用户发起**单次汇总确认**（不支持弹窗的宿主输出单张编号清单并停机等明确回复），严禁静默批量提交。
  - **模式 B（票据批复与既有 L2 `deprecate / merge_entity`）**：服务端硬锁个人 6 位 TOTP；仅在宿主具备独立私密输入通道时收集后直传 `totp`（且严禁把动态码回显到对话或日志），无私密输入通道的宿主必须停机引导至 `:8788` 完成确认，确认后严禁自动重提。
- **密钥环锁态协同**：服务端重启后密钥环默认 `LOCKED`，常驻读端仍可正常阅读 L1 与审批纯 L1 提案；涉及 L2 正文阅读或 L2 提案预审/审批前，先在 `:8788`「概览与密钥环」使用主口令解锁。

### 3.1 云端管家 Muse（`c_admin_steward`，`can_curate = true`）
- 新会话先加载热地图。续接整理任务需要同时查看流水、归档目标和敏感存根时，使用 `search(query:"", include_recent_captures:true, limit:20)`。单独筛选未整理流水才传 `unconsolidated_only:true`。
- **前置域名要求**：Muse 定时巡检通过后台 helper 发起请求，安全凭证库的 Token 自动注入**仅对已注册绑定的目标域名生效**，上线前必须先确定并配置 FKB 公网 HTTPS 域名。
- **接入方式**：在对话中创建自定义连接器，选择 API Key / Bearer Header 模式将凭证存入安全凭证库（真实 Token 不进模型上下文）。
- **防双脑裂铁律**：注入完整版 Skill，并在 Muse 原生指令置顶写死——"原生记忆仅允许存临时工作态；任何家庭事实、决策、实体或目标未通过 MCP 落入 FKB 均视为任务未完成"。

### 3.2 家庭成员 WorkBuddy（`c_member_wb`，`can_curate = false`）
- **配置文件**：编辑 `~/.workbuddy/mcp.json`（不启用 OAuth）：
  ```json
  {
    "mcpServers": {
      "fkb": {
        "url": "https://<your-fkb-domain>/mcp",
        "headers": {
          "Authorization": "Bearer fkb_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
        }
      }
    }
  }
  ```
- **启用**：在 WorkBuddy 界面点击信任该服务并注入**基础版 Skill**。日常以高频 `capture` 为主，结构化归拢由服务端规则引擎与夜间管家兜底。

### 3.3 Claude / Codex（`c_admin_daily` 或 `c_admin_coding`）
- 编码环境使用独立收窄凭证 `c_admin_coding`（仅 `workspace:coding`），确保即使读到恶意开源仓库提示词也无法触达 `family`/`private`。
- Claude 工具调用积极度高，`request_access` 返回结果中服务端须附带显式指令提示 `STOP_TOOL_LOOP_UNTIL_USER_CONFIRMS`，防止其在同一轮继续调 `get` 试探。

### 3.4 Gemini Harness
- 长会话中后段容易遗忘开场 `context` 对齐：需在其顶层 System Instruction 置顶挂载一句话钩子（"涉及家庭事实、成员偏好、进行中目标或跨项目编码规范且当前会话尚未调用 `context` 时，必须先调 `context`"）。

### 3.5 DeepSeek Harness
- 容易混淆 `capture` 与 `propose`，或生成重复 `idempotency_key`：在适配层提示词中强化第 2/5 节正反例，并给出 `idempotency_key` 格式示例（如 `{session_prefix}-{递增序号}`）。

## 4. 管理面个人激活、多因子登录与私网访问（v1.6 / v1.7）

- **用户 ID 契约**：录入用户与裁决人 ID 时，仅使用 1–64 位字母、数字、下划线或连字符；点号不合法。既有含点号账户在升级后仍保留登录与会话兼容，新建/编辑接口不再接受这类 ID。
- **首次激活与角色规则（v1.6）**：
  - **管理员（`admin`）**：由服务器本地 CLI 运行 `admin-auth.js issue-activation --user-id <id>` 签发 24 小时一次性激活码（严禁从 Web 签发）。本人打开 `/activate` 设置个人密码、扫描服务端本地生成的二维码并提交首个 6 位动态码后进入 `ACTIVE`，一次性离线保存 **10 个恢复码**；日常登录每次必填 `user_id` + 个人密码 + 个人 TOTP，不允许信任设备。
  - **普通成员（`member`）**：管理员在 Web「成员与凭证」页创建成员后系统自动签发一次性激活码（通过一次性 `secret_flash` 面板展示，不进入 URL）。本人访问 `/activate` 设置个人密码后，首次激活可选择扫码绑定 TOTP 或跳过；日后可随时在「账号安全」页自主启用验证器。已绑定 TOTP 的成员在第二步验证通过时可主动勾选 **30 天固定到期可信设备**（不自动续期；8 小时会话过期后仍需输入个人密码，但免除日常第二步动态码）。
  - **存量升级迁移**：停服备份后运行 `admin-auth.js migrate --data-dir /var/lib/fkb --auth-key-file /etc/fkb/auth/admin-auth.key`，将存量个人明文 `users.totp_secret` 加密迁移并置空，停用 `FKB_ADMIN_MASTER_PASS` 与 `FKB_ADMIN_TOTP_SECRET`；既有完整绑定用户在首次通过个人动态码验证后可领取初始 10 个恢复码。
- **家庭私网访问与 Android 常驻 VPN**：
  - 经 Tailscale Serve 访问 `https://<node>.<tailnet>.ts.net`（仅对 Tailscale 设备审批通过的家庭设备放行），或保留 SSH 隧道 `ssh -L 8788:127.0.0.1:8788` 访问。
  - Android 手机在常驻代理 VPN 下访问私网管理域名时，优先在支持 Mihomo `tailscale` 出站类型的客户端中仅分流该管理域名，保持原有规则不变；已核实的 CMFA 2.11.8 内核不含 `tailscale` 出站类型，在升级支持该出站的客户端并完成真机验证前保留 SSH 备用路径。
- **空间与观察投影边界**：管理看板与 MCP 对观察执行相同的证据读取阻断；来源删除、升为 L2 或失权后，相关观察及提案的正文、摘要和计数隐藏，其他可见记录照常展示。空间未知的旧密文提案一律隐藏，须先恢复可信空间信息再处理。
