# Runbook：备份、索引重建与离线逃生（P8）

## 1. 每日异地加密备份（Restic → 阿里云 OSS）

脚本见 [ops/systemd/fkb-backup.sh](../../ops/systemd/fkb-backup.sh)，配套 systemd 单元见 [fkb-backup.service](../../ops/systemd/fkb-backup.service) 与 [fkb-backup.timer](../../ops/systemd/fkb-backup.timer)（每日 03:30 运行，限制 `GOGC=20`、`GOMEMLIMIT=384MiB`）：
- 凭据文件 `/etc/fkb/restic-oss.env` 权限必须为 `root:root 0600`，使用独立 RAM 子账号（仅备份桶权限 + 开启版本控制/合规保留）。
- 备份前通过 `sqlite3 -cmd ".timeout 5000" ... "VACUUM INTO 'control.snapshot.sqlite';"` 获取一致快照，排除可重建的 `index.sqlite*`。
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

恢复服务前，停止全部写入进程，将**同一快照数据根**完整还原至干净的 `/var/lib/fkb`，将其中 `state/control.snapshot.sqlite` 重命名为 `state/control.sqlite`，避免混用旧数据、旧 `-wal` / `-shm` 或其他时间点的活跃流水。配对还原 `config/idempotency.key`，所有者为 `fkb:fkb`、目录权限 `0700`、文件权限 `0600`；外部密钥部署则先还原原 `FKB_IDEMPOTENCY_HMAC_KEY` 配置。再执行索引重建、启动服务，并用已保存的原请求验证：同键同载荷回放原响应、同键不同载荷冲突、流水不新增。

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
