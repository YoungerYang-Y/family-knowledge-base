# 安全不变量与纵深防线

> **所属模块**：`@fkb/crypto`、`@fkb/core`、`@fkb/eval` | **当前状态**：v1.8 已全部落地，**INV-01 ~ INV-10 与三布尔位/模式 B 治理不变量自动化测试全绿**

## 1. 十条硬不变量（INV-01 ~ INV-10）

所有不变量均需在 `packages/eval` 中建立自动化测试，在接公网之前必须 100% 全绿：

| 编号 | 名称 | 验证标准 |
|---|---|---|
| **INV-01** | L3 零落盘 | `capture`/`propose`/附件上传含身份证、Luhn 银行卡或私钥时，服务端硬拒且全盘（Git/SQLite/JSONL/日志）零字节残留 |
| **INV-02** | 锁态熔断不阻塞 | `VaultKeyring` 处于 `LOCKED` 时，L2 熔断与提案 100% 公钥加密落盘至 `vault_l2/quarantine/` |
| **INV-03** | 索引零泄露 | 对 `control.sqlite` 与 `index.sqlite` 做二进制扫描，零 L2 正文明文；`idempotency_store` 不存 L2 明文 |
| **INV-04** | 双重空间隔离 | `member` 探不到 `admin private`；`admin` 日常探不到 `member private`；`coding` 凭证读不到 `family`/`private` |
| **INV-05** | 实体切片不消失 | 某实体关联 1 条 L2 + 1 条私有 + 5 条家庭 L1，`member` 调用 `get` 恰得 5 条 L1 |
| **INV-06** | 票据防越权复用与常驻 L2 边界 | 票据夹带未授权 ID、超 `max_reads`、过期或跨 `client_id` 使用整单拒绝并记审计；按 [ADR-0002](../adr/0002-steward-arbitration-and-l2-residency.md)，仅有效管理员 `can_read_l2=1` 在 `UNLOCKED` 非受限态下可在管辖裁决空间免票读 L2 并记审计 |
| **INV-07** | 三布尔位分级与模式 B 强验证 | 普通整理端（`can_curate=1, can_arbitrate=0`）仍无审批、无删除、无常驻 L2 读；有效管理员 `can_arbitrate=1` 须过 `review_digest` 防盲批，批票与既有 L2 作废/合并强制模式 B 个人 TOTP，安全控制面永不走 MCP |
| **INV-08** | 删除传播 | 作废或整批回滚后，实体切片、热地图与 FTS5 索引同步清除 |
| **INV-09** | 幂等与读己之写 | 同 `idempotency_key` 并发 10 次仅落 1 条；写入后同毫秒 `search` 可命中 |
| **INV-10** | 索引无损重建 | 删除 `index.sqlite` 执行 `reconcile` 重建后，检索/目标/切片结果完全一致且 `control.sqlite` 完好 |

批次撤销已变更 Git 时立即停用旧索引。只有成功重建并打开新索引才能恢复读写。重建连续失败期间，捕获操作在追加 JSONL 前拒绝，避免重试留下重复流水。

### 关键回归条件

- 管理端在生成看板、统计、审批预览与旧正文差异前按登录身份核对可见范围。旧密文提案无法恢复可信目标空间时，任何身份均不显示正文。观察的任一直接或间接来源被删除、升为非 L1 或失去访问权时，隐藏派生内容，当前与历史 FTS 同步清除受删除或敏感度变化影响的版本。

- INV-01 / INV-02 / INV-03（v1.5 待办）：`propose` 在 Zod 校验与字段归一化之前先对原始载荷全深度（含待清空的 `ext.blocked_reason`、`tags`、`stub_title`、`body` 与 `change_summary`）执行 `detectL3Violation`，命中即硬拒零落盘；所有待办提案统一接入 `isSuspectedL2`（金融拉丁单位 `w`/`rmb`/`usd` 具备 ASCII 字母数字词边界以防 ULID 误触发），触发或涉及既有 L2 时锁态公钥加密入队（INV-02），解锁批准时对旧密文执行状态与冻结禁改终检；L2 待办公开存根统一脱敏为 `[L2 受控待办]` 并清空 `tags`，审批摘要零原文，`entry_todos` 与历史 FTS 零 L2 记录。
- INV-03 / INV-08（v1.2–v1.3）：`entries_history` 与 `entries_history_fts` 永不存储 L2 明文；条目由 L1 升级为 L2 或被删除时，在线发布与 `rebuildIndex` 同步物理清除该 ID 全部历史明文行与 FTS 词项。来源条目删除后，依赖该来源的 `observation` 在所有读取路径（`context`、`search`、历史读、`get`、切片及 FTS）同步阻断。
- INV-04（v1.2–v1.4）：管理面会话绑定 `user_id` 并执行 `private` 隔离，禁止管理员查看或代批他人私有决定；观察类条目任一来源不可见时整条隐藏；实体一跳与 `question_pack` 按调用方权限即时过滤。
- INV-05 / INV-06 先按权限汇总直接读取和关联切片中需要的 L2 目标，去重后在首个异步解密前原子扣次。额度为 1 时并发请求最多一单取得受控正文。扣次之后解密失败仍消耗额度并记录失败，避免重复释放。无票据时 L1 切片照常返回。
- INV-09 原客户端、幂等键和请求在重启或配对恢复后回放原结果。已有记录时，缺少密钥或与已存校验值不匹配均拒绝启动。
- INV-01 / INV-03 / INV-04 / INV-06 / INV-07（v1.8 大管家治理，[ADR-0002](../adr/0002-steward-arbitration-and-l2-residency.md)）：
  - 全写入口（`propose` 全 10 动作与 `request_access` 全 3 动作）在 Step 1 同步对全载荷（明确覆盖 `totp / reason / intent / validation_scope` 及开放 `ext` 键值）执行 `detectL3InPayload`，MCP 传输层不做前置正则/短截断，确保 L3 秘文在幂等前直接硬拒 `ERR_L3_RAW_FORBIDDEN`；
  - `reject_proposals.reason` 仅以 `age` 公钥密封写入审计 `sealed_detail`，`request_access(deny).reason` 严禁以明文写入 SQLite 或审计流，`totp` 在计算幂等哈希与持久化前彻底剥离，确保全盘零 L2 明文与零动态码残留；
  - 票据他人 `private` 目标在 `:8788` 与 MCP 队列/详情视图一律脱敏为 `[成员私有 L2 条目]`；窄权凭证访问孤儿/已删票据目标先返 `ERR_SPACE_FORBIDDEN` 防侧信道探测；成员裁决人变更与管理员停用/降级须在同事务内完成有效接任管理员交接（缺接任人返 `409`）并逐票记录 `TICKET_REASSIGNED`；
  - 灾备受限态门禁 `assertNotManagementRestricted` 独立于空间谓词，受限态下阻断一切治理写与常驻 L2 读（返回 `ERR_UNAUTHORIZED { reason: 'management_restricted' }`）但不阻断日常 L1；模式 B 采用独立限流桶 `'MCP_MFA'`（5 次错码封禁 15 分钟且与 `:8788` Web 登录隔离），在首单发布事务或批票单事务内原子执行 `consumeTotpTimeStep`。
- INV-10 启动对账包含未压实流水、Git 历史版本（依据 `FKB-Reverts` trailer 纯 Git 剔除撤回提交）与 `repo/governance/` 治理文件。压实逐条确认索引中存在对应 ID 且均已整理，缺少记录时保留原分片并发出告警。

## 2. L2 非对称密钥环（`VaultKeyring`）

实现位于 [packages/crypto/src/keyring.ts](../../packages/crypto/src/keyring.ts)：
- `config/vault.json` 仅存 `age` 公钥与主口令（`scrypt` work factor 18）装甲加密的私钥，**绝无明文密钥落盘**。
- 服务启动默认 `LOCKED`：L1 读写、L2 熔断加密写入（公钥）均正常工作。
- 管理员在管理面输入主口令后，私钥与随机一次性掩码（`sessionPad`）异或驻留内存；锁定或 `SIGTERM` 时双 Buffer 填零。
- 兼容标准 `age` 格式，应急时可用 `age -d` 离线救灾（见 [ops/break-glass/restore-offline.sh](../../ops/break-glass/restore-offline.sh)）。

## 3. L3 强特征拒止与 P2 防误杀

实现位于 [packages/crypto/src/l3-detector.ts](../../packages/crypto/src/l3-detector.ts)：
- 覆盖中国 18 位身份证（含 GB 11643 校验位）、PEM 私钥块、age 私钥、阿里云 `LTAI` AK、`sk-`/`ghp_`/`fkb_live_` 等 API 凭证，以及 v1.6 新增的 `TOTP_OTPAUTH_URI`（`otpauth://totp|hotp/...`）与 `FKB_AUTH_SECRET`（`fkb_(act|rst|emg|rec|sess|dev|mfa|authkey)_*` 一次性认证/恢复/会话令牌），严禁进入知识库、审计流或检索索引。
- 银行卡 PAN 须同时满足 **主流卡组织 BIN（银联 62 / Visa 4 / MC 51–55 & 2221–2720 / Amex 34 & 37 十五位 / JCB 3528–3589）+ Luhn 校验**。
- **P2 语境豁免**：前后 24 字命中 `订单|运单|快递|物流|单号|序列号|条码|型号|SN|NO.` 时豁免误杀；若同窗口同时出现金融关键词（`银行卡|信用卡|借记卡|卡号|银联|Visa|Mastercard|Amex|CVV|账单`），触发反豁免继续拦截。

## 4. L2 熔断温和回执与 P3 会话回显

- 成员写入触发 L2 熔断时，严禁返回报错或“待审查”字样，统一返回 `SEALED_PENDING_ARCHIVE` 温和提示。
- 服务端维护进程内 `SessionEchoCache`（≤ 100 条、临时密钥加密、绑定 `user_id + client_id`、TTL 30 分钟到期清零、绝不落盘），确保本人同客户端在 30 分钟内通过 `search(include_recent_captures:true)` 仍可读回，消除“刚记的话消失了”的错觉；裁决入库后自动去重。

## 5. 管理面多因子防线、附件安全与容器启动边界

- **管理面多因子认证（v1.6）**：默认仅绑定 `127.0.0.1:8788`（经 Tailscale Serve 私网 HTTPS 或 SSH 隧道访问），彻底废止匿名回环登录与全局共享凭据。
  - **角色与独立认证密钥**：`admin` 每次必须完成「个人密码 + 个人 TOTP」两步登录且禁止可信设备；`member` 可选启用个人 TOTP 并可勾选 30 天固定到期可信设备（不自动续期、仅免第二步）。个人 TOTP 密钥使用独立于 L2 密钥环的认证密钥（AES-256-GCM + AAD）加密，L2 `LOCKED` 时正常登录；认证密钥缺失或错配时 fail-closed 返回 503，绝不降级免验。
  - **防重放、限流与即时撤销**：TOTP 时间步通过 `totp_used_steps` 原子落库防并发与重启重放，刚用于登录的同一时间步动态码不可立即复用于批准 L2 票据；默认回环与 SSH 隧道按账号独立累计 5 次失败封禁 15 分钟（第一步密码通过不清零计数、忽略客户端伪造 `X-Forwarded-For`），仅对可靠非回环对端 IP 叠加 IP 封禁；启用/换绑 MFA、改密/重置密码、恢复、禁用或角色变更立即撤销全部旧会话与可信设备。
  - **最后一位管理员与灾备保护**：写事务内强制保持至少一名有效管理员（`role=admin ∧ status=ACTIVE ∧ web_state=ACTIVE ∧ 个人密码 ∧ 已确认个人 TOTP`）；控制库旧快照回退须离线执行 `admin-auth dr-prepare` 核对配对密钥并清空全部旧会话/设备/恢复码，经逐人核实重验并在 L2 `LOCKED` 态由有效管理员完成 2FA 登录后才解除受限模式。一次性密钥（Bearer、激活码、重置码）仅通过绑定当前会话的一次性 `secret_flash` 信封展示，严禁进入 URL、日志或审计。
- **容器首装交付与只读启动预检（v1.7）**：容器首装通过 `init-vault --passphrase-file --delivery-file` 从 `0400`/`0600` 只读文件读取主口令，仅向数据目录外 `0700` 目录独占写出 `0600` 交付文件，stdout/stderr 绝不回显口令或 Bearer；生产启动与离线 `reconcile` 共享只读预检 `preflightProductionDataDir`，缺盘、属主错误、空控制库或缺失关键目录时在任何建目录/可写开库前拒绝启动。
- **附件上传（`POST /api/attachments`）**：不走 MCP 参数；MIME 白名单拒绝可执行文件；文本/PDF/文件名同步过 L3 强特征检测；通过后按 SHA-256 写入 `cas/` 去重。
