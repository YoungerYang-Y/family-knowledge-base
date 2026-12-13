# Runbook：阿里云 2C2G 生产部署与防 OOM

## 1. 宿主隔离与内存基线

- 独立系统用户与目录：`fkb:fkb`，数据目录 `/var/lib/fkb` 权限 `0700`（与同机自托管 Bitwarden 完全隔离）。
- 挂载 2GB Swap，防止瞬时峰值触发 OOM Killer。
- Node 运行限制：`NODE_OPTIONS=--max-old-space-size=768`（常态 RSS ~150MB）。
- 禁止在生产机引入重量级 C++ 编译或本地 embedding 模型。

## 2. 进程守护（systemd）

服务模板见 [ops/systemd/fkb-server.service](../../ops/systemd/fkb-server.service)：

```bash
sudo cp ops/systemd/fkb-server.service /etc/systemd/system/fkb-server.service
sudo systemctl daemon-reload
sudo systemctl enable --now fkb-server
sudo systemctl status fkb-server
```

## 3. 反向代理（Caddy）

配置模板见 [ops/caddy/Caddyfile.example](../../ops/caddy/Caddyfile.example)：
- 仅暴露 `/mcp`、`/api/attachments` 与 `/health` 至公网 HTTPS（TLS 1.3）。
- 管理面默认监听 `127.0.0.1:8788`，通过 SSH 端口转发访问：

```bash
ssh -L 8788:127.0.0.1:8788 user@your-fkb-host
```
