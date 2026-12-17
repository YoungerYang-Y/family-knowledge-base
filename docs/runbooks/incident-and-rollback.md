# Runbook：配额熔断、整批回滚与告警处置（P5）

## 1. 监控告警触发条件

服务端守护任务经境内 Webhook（飞书 / 企微 / Bark）发送以下告警（**只催办告警，永不自动批驳**）：
- **管家失联**：`system_state.last_steward_sync_at` 超过 48 小时未更新。
- **队列积压**：`proposals_queue` 中 `PENDING` 数量 > 15 条，或最老一条 > 7 天。
- **流水压实受阻**（`CAPTURE_COMPACTION_BLOCKED`）说明索引缺少分片记录。保留原分片，按[停服重建流程](./backup-and-restore.md)核对并修复。
- **L3 指针到期预警**：`L3_POINTER` 条目进入 `expires_at - alert_days_before` 窗口。
- **管家配额熔断（P5）**：`can_curate` 凭证单批自动合入 > 8 条，或 24 小时累计 > 12 条，触发 `QUOTA_CIRCUIT_BREAK`。

## 2. 管家异常批次一键回滚

若发现管家在夜间自动合入异常批次：
1. 通过 SSH 隧道打开管理面 `http://127.0.0.1:8788`。
2. 在批次审计视图按 `batch_id`（对应 Git Trailer `FKB-Batch-Id` 与 `auto_commit_batches` 表）定位目标批次。
3. 执行整批逆序回滚（`git revert` 逆序撤销 + 恢复原 `archived` 指针 + 清理 FTS/切片索引 + 写入审计哈希链）。若遇到后续手工修改导致的合并冲突，立即停批并转为人工处理。
4. 必要时在凭证管理页立即吊销异常凭证并重新签发。

出现异常时，按实际返回的状态处理。

- **回滚冲突（409）**。记录冲突提交 `conflictSha` 和本次已撤回的提交 `revertedShas`。表单会显示冲突提交和数量。先核对后续人工修改，已撤回的提交无需重复处理。
- **索引停用（503）**。暂停批次操作，核对磁盘空间、目录权限和归档状态。排除故障后用已登录的管理员会话请求 `POST /ops/reconcile`，或按[停服重建流程](./backup-and-restore.md#2-派生索引无损重建inv-10)处理。重建成功后核对 Git 撤回记录、批次状态和实际检索结果，再决定是否继续处理剩余提交。不要因收到 503 就假设 Git 未变更。
- **批量审批批次（`approve-batch-*`，`commit_source='approve'`）与双实体合并恢复（v1.8）**：
  - 经 MCP `approve_proposals` 批准 `DRY_RUN_AUTO` / `QUOTA_CIRCUIT_BREAK` 提案时，服务端以独立 `approve-batch-<ulid>` 批号与 `commit_source='approve'` 写入 `auto_commit_batches`（不计入管家 24h P5 自动配额），可在 `:8788` 批次视图按同套逆序回滚流程单独撤销，互不干扰同小时内其他审批批次或自动归档批次。
  - 若需撤销已执行的 `merge_entity` 双实体合并，切勿直接对已置 `merged_into_id` 的源实体发起在线修改；先停服并对 `/var/lib/fkb` 制作隔离副本，使用 `git show <pre-merge-sha>:entries/...` 核对合并前目标与源实体 Markdown（L2 条目同时配对备份快照中的 `vault_l2/archived/<id>.sealed`），按[备份与恢复手册](./backup-and-restore.md)还原合并前一致快照并执行 `reconcile --rebuild-index` 后再恢复服务。

## 3. 管理面账号锁定、验证器丢失与零管理员恢复（v1.6）

- **15 分钟失败限流**：同一账号（或可信非回环来源 IP）连续 5 次失败后自动暂停该用途验证 15 分钟，同回环隧道下的其他家庭账号不受影响，等待 15 分钟窗口到期后即可重试。
- **验证器丢失（仍有恢复码）**：本人访问 `/recover` 输入 `user_id` + 个人密码 + 1 个未使用的恢复码进入受限重绑流程，扫码并提交新设备首码后自动作废旧绑定、旧会话与全部旧恢复码，并一次性展示 10 个新恢复码（恢复码不可直接进入控制台或审批 L2 票据）。
- **验证器与恢复码均不可用 / 密码与验证器同时丢失**：在服务器本地运行 CLI 签发一次性应急恢复码（普通 Web 重置码无此权限，停用账号无法签发）：
  ```bash
  sudo -u fkb node /opt/fkb/apps/server/dist/cli/admin-auth.js \
    issue-emergency-code --data-dir /var/lib/fkb --user-id <user_id>
  ```
  本人前往 `/recover` 凭应急码重设密码并重新绑定 TOTP。
- **零有效管理员应急初始化**：若控制库中已无任何启用的管理员（`role='admin' AND status='ACTIVE'` 为 0），管理面保持受限（不恢复匿名模式），仅允许在停写状态运行专用离线命令创建**全新 ID** 的待激活管理员（不自动启用禁用账号、不提升成员、不签发 Bearer）：
  ```bash
  sudo -u fkb node /opt/fkb/apps/server/dist/cli/admin-auth.js \
    bootstrap-admin --data-dir /var/lib/fkb --user-id u_admin_recovery --display-name "Recovery Admin"
  ```
  完成后本人经 `/activate` 完成密码设置与 TOTP 绑定，并在 L2 `LOCKED` 态完成首次双因素登录解除受限模式。

## 4. 容器升级回滚与停机排空超时处置（v1.7）

- **停机排空超时（`ERR_SHUTDOWN_DRAIN_TIMEOUT`）**：服务收到 `SIGTERM` / `SIGINT` 后拒绝新写入（`503 ERR_SERVER_SHUTTING_DOWN`）并等待在途 L2 加密、提案、巡检与快照结束。若超出 `FKB_SHUTDOWN_DRAIN_TIMEOUT_MS`（默认 25s）仍有写任务未结束，进程记录 `ERR_SHUTDOWN_DRAIN_TIMEOUT` 并以退出码 1 中止切换，**绝不提前关闭数据库**。运维须先确认旧容器完全退出、留存现场副本并运行离线 `reconcile --rebuild-index` 检查归档与控制库一致性，确认无误后再恢复入口。
- **兼容回滚**：① 暂停 `fkb-backup.timer` 并等待在途备份结束；② 停止当前 Compose 容器并确认仅零个运行实例；③ 切回上一版固定摘要的 `FKB_IMAGE`（或切回 `fkb-server.service` 并同步 `/etc/fkb/backup-mode.env` 的 `FKB_BACKUP_MODE`）；④ 核验 `/health`、MCP 与管理台及一次手动备份通过后恢复定时器。
- **不兼容回滚**：严禁直接用旧版启动新结构数据目录；须在隔离目录按[备份与恢复手册 §2.2 & §2.3](./backup-and-restore.md#22-控制库与幂等密钥恢复)还原同版本快照与配对密钥，执行 `admin-auth dr-prepare` 清理旧授权并逐人重验确认后再切流。
