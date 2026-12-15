# Runbook：阿里云 2C2G 生产部署与防 OOM

## 1. 宿主隔离与内存基线

- 独立系统用户与目录：`fkb:fkb`，数据目录 `/var/lib/fkb` 权限 `0700`（与同机自托管 Bitwarden 完全隔离）。
- 挂载 2GB Swap，防止瞬时峰值触发 OOM Killer。
- Node 运行限制：`NODE_OPTIONS=--max-old-space-size=768`（常态 RSS ~150MB）。
- 禁止在生产机引入重量级 C++ 编译或本地 embedding 模型。

在构建机上运行 `pnpm typecheck`，可同时检查服务端和测试代码的 Node 类型。运行 `pnpm test` 时，附件上传回归用例会验证声明长度超限和分块上传途中超限两种情况，后者还会检查请求流是否提前取消。

## 2. 进程守护（systemd）

服务模板见 [ops/systemd/fkb-server.service](../../ops/systemd/fkb-server.service)：

```bash
sudo cp ops/systemd/fkb-server.service /etc/systemd/system/fkb-server.service
sudo systemctl daemon-reload
sudo systemctl enable --now fkb-server
sudo systemctl status fkb-server
```

启动前先运行仓库的 `init-vault` CLI 初始化数据目录。默认无需配置幂等密钥：引擎首次在 `config/idempotency.key` 独占生成随机 32 字节十六进制密钥（`fkb:fkb 0600`），随后所有重启复用，必须随数据目录备份。已有幂等记录但密钥缺失时服务拒绝启动；恢复方法见[备份与恢复](./backup-and-restore.md#21-控制库与幂等密钥恢复)。升级旧随机密钥部署前先确认旧密钥是否仍可恢复，不可直接换新。

若沿用原 `FKB_IDEMPOTENCY_HMAC_KEY`，通过 systemd drop-in 的 `EnvironmentFile=/etc/fkb/fkb-server.env` 注入，文件由 `root:root` 持有且权限 `0600`。模板默认使用数据目录密钥文件；外部配置必须另外加密备份并保持原始值，不要将密钥写入仓库或命令输出。

服务会在监听端口和运行巡检前完整重建索引，覆盖 Git HEAD 未变、索引缺失/部分缺行及只有活跃流水的情况。归档存在重复 ID 或重建失败时拒绝启动并保留原索引；请先处理报错。巡检压实遇到索引缺行会保留原流水并发出 `CAPTURE_COMPACTION_BLOCKED` 告警。

## 3. 反向代理（Caddy）

配置模板见 [ops/caddy/Caddyfile.example](../../ops/caddy/Caddyfile.example)：
- 仅暴露 `/mcp`、`/api/attachments` 与 `/health` 至公网 HTTPS（TLS 1.3）。
- 管理面默认监听 `127.0.0.1:8788`，通过 SSH 端口转发访问：

```bash
ssh -L 8788:127.0.0.1:8788 user@your-fkb-host
```
