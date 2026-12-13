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

当 `index.sqlite` 损坏或需要升级分词策略时，可安全删除并重建（不影响 `control.sqlite` 中的用户、凭证与审批票据）：

```bash
# 停止服务后执行对账重建（Step 1 实现 apps/server/src/cli/reconcile.ts 后启用）
sudo systemctl stop fkb-server
rm -f /var/lib/fkb/state/index.sqlite*
sudo -u fkb FKB_DATA_DIR=/var/lib/fkb /usr/bin/node /opt/fkb/apps/server/dist/cli/reconcile.js --rebuild-index
sudo systemctl start fkb-server
```

## 3. 离线逃生包演练（P8 Break-Glass）

上线当天务必在共享密码库紧急条目或离线加密介质中冷备四件套：
1. OSS 只读 RAM 子账号 `AK/SK` 与仓库地址
2. `RESTIC_PASSWORD`
3. 原始 `age` 私钥（`emergency-age-key.txt`）
4. 还原脚本 [ops/break-glass/restore-offline.sh](../../ops/break-glass/restore-offline.sh)

该脚本**不依赖 Node.js 或 FKB 源码**，在任意装有 `restic` 与 `age` 的机器上即可将 Git 明文与 `vault_l2/{archived,quarantine}/*.sealed` 完整还原为可读文件。
