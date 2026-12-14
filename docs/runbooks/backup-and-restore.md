# Runbook：备份、索引重建与离线逃生（P8）

## 1. 每日异地加密备份（Restic → 阿里云 OSS）

脚本见 [ops/systemd/fkb-backup.sh](../../ops/systemd/fkb-backup.sh)，配套 systemd 单元见 [fkb-backup.service](../../ops/systemd/fkb-backup.service) 与 [fkb-backup.timer](../../ops/systemd/fkb-backup.timer)（每日 03:30 运行，限制 `GOGC=20`、`GOMEMLIMIT=384MiB`）：
- 凭据文件 `/etc/fkb/restic-oss.env` 权限必须为 `root:root 0600`，使用独立 RAM 子账号（仅备份桶权限 + 开启版本控制/合规保留）。
- root 脚本以清空环境的 `fkb` helper 写入随机 UUID 请求，再向 `fkb-server.service` 的主进程发送 `SIGUSR2`。服务在同一个同步 tick 内执行控制库 `VACUUM INTO`，并复制 `config/`、`repo/`、`vault_l2/`、`cas/`、`streams/`；不复制可重建索引与 SQLite 活跃 WAL。文件优先 reflink，不支持时独立复制，禁止硬链接可变流水。复制期间 HTTP 和巡检会短暂停顿；数据较大时应先在同等规模副本测量耗时与额外空间。
- 全部成功后才原子发布 `state/backup/ready/` 与匹配本次 UUID 的完成标记。超时（10 分钟）、复制失败、旧副本未释放或存在 `state/archive-pending.json` 均失败退出，绝不退回备份活跃目录。完成标记及只读副本在上传期间保持不变；Restic 固定从 `ready/` 工作目录读取，保留策略按 `host,tags` 分组，避免随机 UUID 产生独立保留组。
- `config/idempotency.key` 与控制库快照配对进入同一份备份。若使用外部 `FKB_IDEMPOTENCY_HMAC_KEY`，须另外加密备份该配置的**原始值**，恢复时不要改成摘要或另生成密钥。
- 单机只允许运行一个 FKB 写入进程，备份期间不得运行离线写入 CLI、Git 操作或其他直接改数据目录的程序。数据目录由受信任的 `fkb` 用户独占；该方案不提供对已被攻陷的同 UID 进程的文件系统隔离。快照拒绝源树符号链接及特殊文件；Restic 不跟随树内符号链接，root 固定并复核快照 cwd 后只读，数据目录写入和递归清理均由 `fkb` 身份完成。OSS/Restic 凭据仅加载在 root 备份进程，helper 始终使用 `env -i`。
- root `flock` 防止多次备份同时运行；服务安装信号处理器后发布绑定 PID 与 Linux 进程启动时间的协议标记，脚本匹配运行中主进程后才发送信号。旧版或已停止的服务直接拒绝备份，脚本不会停服或重启。失败留下的副本只允许由 `fkb` 身份检查与清理；下一次备份会先清理旧 `ready/`，重新生成 UUID，不能复用旧完成标记。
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

## 3. 离线逃生包演练（P8 Break-Glass）

上线当天务必在共享密码库紧急条目或离线加密介质中冷备四件套：
1. OSS 只读 RAM 子账号 `AK/SK` 与仓库地址
2. `RESTIC_PASSWORD`
3. 原始 `age` 私钥（`emergency-age-key.txt`）
4. 还原脚本 [ops/break-glass/restore-offline.sh](../../ops/break-glass/restore-offline.sh)

该脚本**不依赖 Node.js 或 FKB 源码**，在任意装有 `restic` 与 `age` 的机器上即可将 Git 明文与 `vault_l2/{archived,quarantine}/*.sealed` 完整还原为可读文件。
