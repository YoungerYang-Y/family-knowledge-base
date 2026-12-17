# Runbook：备份、索引重建与离线逃生（P8）

## 1. 每日异地加密备份（Restic → 阿里云 OSS，systemd / compose 双模式）

脚本见 [ops/systemd/fkb-backup.sh](../../ops/systemd/fkb-backup.sh)，配套 systemd 单元见 [fkb-backup.service](../../ops/systemd/fkb-backup.service) 与 [fkb-backup.timer](../../ops/systemd/fkb-backup.timer)（每日 03:30 运行，限制 `GOGC=20`、`GOMEMLIMIT=384MiB`、`TimeoutStartSec=15m`）：
- **显式双模式配置**：通过 `/etc/fkb/backup-mode.env`（模板见 [ops/compose/backup-mode.env.example](../../ops/compose/backup-mode.env.example)）显式指定 `FKB_BACKUP_MODE=systemd`（默认）或 `FKB_BACKUP_MODE=compose`，以及宿主机数据目录挂载源 `FKB_HOST_DATA_DIR`（默认 `/var/lib/fkb`，须与 `ops/compose/fkb.env` 保持一致，root 调度器会通过 `env -i` 显式透传给低权限 `fkb` 子进程）；**严禁自动回退切换模式**，目标服务缺失、多实例或不健康时立即非零退出并告警。
- **凭据与权限边界**：`/etc/fkb/restic-oss.env` 权限必须为 `root:root 0600`，使用独立 RAM 子账号（仅备份桶权限 + 开启版本控制/合规保留）。OSS/Restic 凭据仅加载在 root 备份进程，所有低权限 `fkb` helper 始终以 `env -i` 运行；应用容器与宿主 `fkb` 用户均不加入 `docker` 组。
- **请求触发与协议核验**：
  - 服务端启动时使用随机 UUID 临时文件 `.protocol-<UUID>` 原子重命名为 `state/backup/protocol`（`v1 <PID> <starttime>`），避免容器 PID 1 崩溃重启后被遗留 `.protocol-1` 阻塞。
  - 取得 `flock` 互斥锁后先以 `fkb` 身份执行 `--prepare <UUID>`：若存在进行中的 `request` 或 `.staging-*`、或 `ready/` 属主/权限/标记异常，保留现场并退出；仅回收核验为已废弃的旧 `ready/` 及对应标记。
  - **systemd 模式**：通过 `systemctl` 查 `fkb-server.service` 主进程 PID，校验 `protocol` 后原子写 `request` 并发送 `SIGUSR2`。
  - **compose 模式**：按 Compose 项目与服务标签匹配**唯一运行且健康（`healthy`、非重启中）**的容器并固定容器 ID 与 `StartedAt`，通过 `docker exec <cid> node /opt/fkb/apps/server/dist/cli/backup-request.js <UUID>`（零 SQLite 打开）在容器内校验 PID 1 启动时间、写 `request` 并发送 `SIGUSR2`；轮询等待期间及上传前复核容器身份未变。
- **同进程一致快照**：服务在同一个同步 tick 内执行控制库 `VACUUM INTO`，并复制 `config/`、`repo/`、`vault_l2/`、`cas/`、`streams/`；不复制可重建索引与 SQLite 活跃 WAL。文件优先 reflink，不支持时独立复制，禁止硬链接可变流水。全部成功后才原子发布 `state/backup/ready/`（含 `ready/.request-id`）与 `complete-<UUID>`；失败写出 `failed-<UUID>`。超时（10 分钟）、出现失败标记、上传前容器更替或存在 `state/archive-pending.json` 均中止上传，绝不上传旧副本。
- **配对密钥与成功标记**：`config/idempotency.key` 随快照进入同一备份；若使用外部 `FKB_IDEMPOTENCY_HMAC_KEY`，须另行加密备份原值；**v1.6 独立认证密钥 `/etc/fkb/auth/admin-auth.key` 不在 `/var/lib/fkb` 内，必须单独加密冷备**（丢失将导致全员历史 TOTP 密文无法解密）。只有 `restic backup` 与 `restic forget --prune` 均成功时才经 `--mark-success` 原子写入 `state/backup/last-success`；上传失败时跳过 `forget` 与成功标记更新，并在退出 trap 中释放本次 `ready/`。
- 使用同地域内网端点 `https://${OSS_REGION}-internal.aliyuncs.com/${OSS_BUCKET}/fkb-v1`，保留策略：`--keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune`。

```bash
sudo cp ops/systemd/fkb-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now fkb-backup.timer
```

## 2. 派生索引无损重建（INV-10）

当 `index.sqlite` 缺失、损坏或需要升级分词策略时，停服后重建（不影响 `control.sqlite` 中的用户、凭证与审批票据）。保留原索引，重建成功才原子替换；失败时保留原库供排查：

```bash
# 停止服务后执行对账重建，避免另一进程持有旧索引
sudo systemctl stop fkb-server
sudo -u fkb FKB_DATA_DIR=/var/lib/fkb /usr/bin/node /opt/fkb/apps/server/dist/cli/reconcile.js --rebuild-index
sudo systemctl start fkb-server
```

只有重建命令成功后才启动服务。遇到 `ERR_DUPLICATE_ENTRY_ID` 时，根据报错中的 ID 和两条路径核对 Git 历史，在备份副本上确定应保留的版本并修复归档；不要删除索引来绕过冲突。服务每次启动也会完整重建归档和活跃流水，HEAD 未变化不代表流水索引完整。`CAPTURE_COMPACTION_BLOCKED` 告警表示缺少流水索引，原分片仍保留，按上述停服重建流程处理。

### 2.1 归档写入中断

若出现 `ERR_ARCHIVE_RECOVERY_REQUIRED`，先停服并对完整数据目录做隔离副本，保留 Git、控制库及其 WAL、密文、`state/archive-pending.json`。上述重建命令也会执行中断恢复。不要手工删除恢复记录或直接提交工作目录里的残留文件。

遇到 `ERR_ARCHIVE_DIRTY`、`ERR_ARCHIVE_HEAD_CHANGED` 或 `ERR_ARCHIVE_RECOVERY_INVALID` 时停止自动恢复，在副本中核对父提交、事务标记、审批状态、密文版本和遗留工作目录。只有确认这些数据来自同一次成功归档后才恢复服务。无法确定归属时使用最近的一致快照恢复。

### 2.2 控制库与幂等密钥恢复

先将 Restic 备份恢复到隔离目录，检查 `restic ls <snapshot>` 确认根布局：新快照的数据根位于 `var/lib/fkb/state/backup/ready/`（实际以快照路径为准），其下直接是 `config/`、`repo/`、`vault_l2/`、`cas/`、`streams/`、`state/control.snapshot.sqlite`；旧版本则可能是 `var/lib/fkb/`。不要把新快照整个嵌套目录直接复制进生产数据根。

恢复服务前，停止全部写入进程，将**同一快照数据根**完整还原至干净的 `/var/lib/fkb`，将其中 `state/control.snapshot.sqlite` 重命名为 `state/control.sqlite`，避免混用旧数据、旧 `-wal` / `-shm` 或其他时间点的活跃流水。配对还原 `config/idempotency.key`，所有者为 `fkb:fkb`、目录权限 `0700`、文件权限 `0600`；外部密钥部署则先还原原 `FKB_IDEMPOTENCY_HMAC_KEY` 配置。再执行索引重建、启动服务，并用已保存的原请求验证：同键同载荷回放原响应、同键不同载荷冲突、流水不新增。`.request-id` 只是快照关联标记，不是业务数据或恢复凭据，可在隔离副本中移除。

- `ERR_IDEMPOTENCY_KEY_MISSING`：控制库已有幂等记录，先恢复原密钥，禁止生成新密钥或清空幂等表来绕过。
- `ERR_IDEMPOTENCY_KEY_INVALID`：检查文件格式或空环境值，保留原值恢复；文件要求 64 位小写十六进制。
- `ERR_IDEMPOTENCY_KEY_MISMATCH`：配置与控制库记录的密钥校验值不符，恢复与该控制库配对的原密钥。

旧版本未显式配置密钥时，随机密钥只保存在进程内，重启后无法从 HMAC、流水或备份中逆向恢复。升级前若旧进程已退出且原密钥无备份，现有幂等回放无法无损恢复；应保留完整故障备份，由管理员单独确认历史请求核对与客户端重试迁移方案，不以新密钥假装兼容。曾配置环境密钥的旧部署继续使用原值即可。

### 2.3 控制库快照回退后的 v1.6 灾备认证清理与重验

**仅在从旧快照回退 `control.sqlite` 时执行以下步骤**（普通重启、仅重建 `index.sqlite` 或原库升级不触发）：

1. **隔离还原与密钥核对**：保持服务停写、配对还原独立备份的 `/etc/fkb/auth/admin-auth.key`（严禁生成新密钥覆盖或降级免验），在离线状态运行清理命令：
   ```bash
   sudo -u fkb node /opt/fkb/apps/server/dist/cli/admin-auth.js \
     dr-prepare --data-dir /var/lib/fkb --auth-key-file /etc/fkb/auth/admin-auth.key
   ```
   该命令先置 `dr_state=PREPARING:<batch>` 锁定管理面，校验认证密钥指纹及全员密文可解后，统一清空快照中的旧会话、可信设备、激活/重置/应急码、全部旧恢复码、中间流程与未确认绑定，将已开通 Web 的账号置为 `DR_UNVERIFIED` 并置 `dr_state=RESTRICTED:<batch>`。若中途失败或密钥不匹配，管理面保持受限，不可跳过清理。
2. **逐人核实与重发恢复码**：管理员核实快照后各账号的启停、角色、密码与验证器变更，仅对确认仍有效的启用账号放行重验（禁用账号保持禁用）：
   ```bash
   sudo -u fkb node /opt/fkb/apps/server/dist/cli/admin-auth.js \
     dr-allow-reconfirm --data-dir /var/lib/fkb --user-id u_admin
   ```
   本人前往 `/recover` 使用个人密码和当前动态码完成重验并一次性领取 **10 个新恢复码**（无法确认原因素仍有效时，改为运行 `admin-auth.js issue-emergency-code --user-id <id>` 走受限重绑）。
3. **L2 锁态开放管理面与失效裁决绑定修复（v1.8）**：启动服务（默认 `VaultKeyring` 处于 `LOCKED`），经核实的管理员在 **L2 锁定状态**下完成个人密码 + TOTP 两步登录后自动解除受限模式，开放管理面；若快照中无可用启用管理员，先按[应急手册 §3](./incident-and-rollback.md#3-管理面账号锁定验证器丢失与零管理员恢复)执行 `bootstrap-admin`。解除受限后，进入 `:8788`「成员与凭证」页检查顶部失效裁决绑定提示（`listBrokenArbiterBindings`）：若原裁决管理员已停用/降级或处于未激活状态，逐位成员显式选择有效管理员并提交修复（`POST /users/:userId/repair-arbiter`），在同一事务内修复成员默认 `l2_arbiter_user_id` 及存量孤儿 `PENDING` 票据并写入 `TICKET_REASSIGNED` 审计，严禁跳过修复直接放任无效裁决绑定。

## 3. 离线逃生包演练（P8 Break-Glass）

上线当天务必在共享密码库紧急条目或离线加密介质中冷备四件套：
1. OSS 只读 RAM 子账号 `AK/SK` 与仓库地址
2. `RESTIC_PASSWORD`
3. 原始 `age` 私钥（`emergency-age-key.txt`）
4. 还原脚本 [ops/break-glass/restore-offline.sh](../../ops/break-glass/restore-offline.sh)

该脚本**不依赖 Node.js 或 FKB 源码**，在任意装有 `restic` 与 `age` 的机器上即可将 Git 明文与 `vault_l2/{archived,quarantine}/*.sealed` 完整还原为可读文件。
