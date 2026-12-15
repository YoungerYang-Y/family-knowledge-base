# Runbook：Agent 客户端接入与 Skill 编译手册

## 1. Canonical Skill 母版与两档编译规则

母版真源位于 [ops/skill/SKILL.canonical.md](../../ops/skill/SKILL.canonical.md)（控制在 110 行 / ~650 Token 以内）。按凭证权限分两档输出：

1. **基础版（`can_curate = false`：日常 Agent、编码 Agent、家庭成员 WorkBuddy）**
   - 裁剪掉 `<!-- [STEWARD_EXTENSION_BEGIN] ... -->` 至 `<!-- [STEWARD_EXTENSION_END] -->` 之间的第 6 节（管家统筹专职纪律），避免普通凭证误调 `unconsolidated_only` 或 `request_access(mode:"curate")`。
2. **管家完整版（`can_curate = true`：云端管家 Muse）**
   - 保留完整第 0–6 节，仅剥离 HTML 注释标记。

更新母版后重新编译并分发对应版本。客户端需识别 `context.truncation` 与 `[到期需复核]` 红线提示；按查询时点 `validity` 采信并在历史问答核对 `search` 与 `get(revisions)` 的 `revision` 引用；区分 `reference`/`suggestion`/`observation` 与人工确认的 `decision`。明确可执行的待办新建、认领、改期、状态与象限更新直接走 `propose(type:"todo")`，模糊想法先记 `capture`；更新待办时须先 `get` 最新版本并剥离服务端只读托管字段 `ext.completed_at`（回传会被拒）。原位更新请保留空间并递增版本。管家先完成整理和心跳，最后报批，收到 `PENDING` 后结束本轮工具调用。

## 2. 通用连接参数与 P7 离线快败红线

服务升级后重新建立 MCP 连接并刷新工具列表。检查 `tools/list` 中 `search` 有 `query`，`get` 有 `ids` 和 `slice_offset`，`propose` 含完整的 `frontmatter`。检索建议用主体和少量区分词，只有明确要求实体整体情况时才按实体名加载关联资料。按[切片分页契约](../specs/mcp-contract.md#get)读取所需页，首屏没有命中不能直接推断整个实体没有记录。

- **端点**：`https://<your-fkb-domain>/mcp`（Streamable HTTP）
- **请求头**：`Authorization: Bearer fkb_live_<32位随机Base62>`
- **超时与重试（v1.1 P7 强制）**：
  - 单次工具超时设为 `<= 5000ms`，**关闭客户端无限自动重试**。
  - 首轮工具报超时/网络/5xx 时，Agent 必须本轮立即停止调用任何 FKB 工具并降级正常回答；遇到 `401 Unauthorized` 严禁冒充离线，须直接提示凭证失效或错误。

## 3. 各客户端接入与行为调优要点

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

## 4. 管理面成员与登录

- 录入用户与裁决人 ID 时，仅使用 1–64 位字母、数字、下划线或连字符；点号不合法。既有含点号账户仍可登录，录入接口不再接受这类 ID。
- 登录使用个人口令；管理员未设置个人口令时可使用全局主口令。动态码按最终登录身份核验：优先个人 TOTP，仅管理员回落到全局 TOTP。匿名登录表单的动态码输入框可留空，无个人 TOTP 的成员可直接提交；已绑定者仍须填正确动态码。
- 管理看板与 MCP 对观察执行相同的证据读取阻断；来源删除、升为 L2 或失权后，相关观察及提案的正文、摘要和计数隐藏，其他可见记录照常展示。空间未知的旧密文提案一律隐藏，须先恢复可信空间信息再处理。
