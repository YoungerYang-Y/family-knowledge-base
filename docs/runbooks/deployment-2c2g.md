# Runbook：阿里云 2C2G 生产部署与防 OOM

## 1. 宿主隔离与内存基线

- 独立系统用户与目录：`fkb:fkb`，数据目录 `/var/lib/fkb` 权限 `0700`（与同机自托管 Bitwarden 完全隔离）。
- 挂载 2GB Swap，防止瞬时峰值触发 OOM Killer。
- Node 运行限制：`NODE_OPTIONS=--max-old-space-size=768`（常态 RSS ~150MB）。
- 禁止在生产机引入重量级 C++ 编译或本地 embedding 模型。

在构建机上运行 `pnpm typecheck`，可同时检查服务端和测试代码的 Node 类型。运行 `pnpm test` 时，附件上传回归用例会验证声明长度超限和分块上传途中超限两种情况，后者还会检查请求流是否提前取消。

## 2. 进程守护（原生 systemd 路径）

服务模板见 [ops/systemd/fkb-server.service](../../ops/systemd/fkb-server.service)（默认配置 `FKB_AUTH_KEY_FILE=/etc/fkb/auth/admin-auth.key`、`TimeoutStopSec=45`）：

```bash
# 0. 从不存在 /etc/fkb 的干净主机显式准备受限目录（/etc/fkb 归 root:fkb 0750 保护 root 凭据，/etc/fkb/auth 归 fkb:fkb 0700）
sudo install -d -o root -g fkb -m 0750 /etc/fkb
sudo install -d -o fkb -g fkb -m 0700 /etc/fkb/auth /var/lib/fkb /run/fkb-init

# 1. 生成独立于 /var/lib/fkb 的管理面认证密钥（fkb:fkb 0600，重复执行不覆盖，必须单独加密冷备）
sudo -u fkb /usr/bin/node /opt/fkb/apps/server/dist/cli/admin-auth.js \
  generate-auth-key --out /etc/fkb/auth/admin-auth.key

# 2. 初始化空数据目录并签发首位管理员 24h 激活码
sudo -u fkb /usr/bin/node /opt/fkb/apps/server/dist/cli/init-vault.js \
  --data-dir /var/lib/fkb --passphrase-file /run/fkb-init/master.pass --delivery-file /run/fkb-init/initial-bearer.json
sudo -u fkb /usr/bin/node /opt/fkb/apps/server/dist/cli/admin-auth.js \
  issue-activation --data-dir /var/lib/fkb --user-id u_admin

# 3. 启用 systemd 服务
sudo cp ops/systemd/fkb-server.service /etc/systemd/system/fkb-server.service
sudo systemctl daemon-reload
sudo systemctl enable --now fkb-server
sudo systemctl status fkb-server
```

启动前先完成只读预检（`preflightProductionDataDir`）：若数据盘未挂载、属主非 `fkb`、缺少 `control.sqlite` / `repo/.git` / `vault_l2/` / `cas/sha256/` 或 `users` 表为空，服务立即拒绝启动且不自动建空库。只读预检不补建目录、不生成密钥、不修改任何控制库业务表或 `system_state`；为保证异常退出后 `control.sqlite-wal` 中已提交记录完整可见（禁止使用忽略 WAL 的 `immutable=1`），仅允许 SQLite 只读连接在可写 `state/` 目录下触达或生成 `control.sqlite-wal` / `control.sqlite-shm` 伴生文件。默认无需配置幂等密钥：引擎在无历史记录时于 `config/idempotency.key` 独占生成随机 32 字节十六进制密钥（`fkb:fkb 0600`），随后所有重启复用，必须随数据目录备份。已有幂等记录但密钥缺失时服务拒绝启动；恢复方法见[备份与恢复](./backup-and-restore.md#22-控制库与幂等密钥恢复)。升级旧随机密钥部署前先确认旧密钥是否仍可恢复，不可直接换新。

若沿用原 `FKB_IDEMPOTENCY_HMAC_KEY`，通过 systemd drop-in 的 `EnvironmentFile=/etc/fkb/fkb-server.env` 注入，文件由 `root:root` 持有且权限 `0600`。模板默认使用数据目录密钥文件；外部配置必须另外加密备份并保持原始值，不要将密钥写入仓库或命令输出。

服务通过只读预检后，在监听端口和运行巡检前完整重建索引，覆盖 Git HEAD 未变、索引缺失/部分缺行及只有活跃流水的情况。归档存在重复 ID 或重建失败时拒绝启动并保留原索引；请先处理报错。巡检压实遇到索引缺行会保留原流水并发出 `CAPTURE_COMPACTION_BLOCKED` 告警。

## 3. 单机容器化部署（Docker Compose，v1.8.0）

镜像与编排模板位于仓库根目录 [Dockerfile](../../Dockerfile)、[.dockerignore](../../.dockerignore) 与 [ops/compose/](../../ops/compose/)（`compose.yaml`、`fkb.env.example`、`backup-mode.env.example`、`tailscale-serve.json.example`、`tailscale-acl.hujson.example`）。**单机始终仅运行一个 FKB 写入实例**（原生 `systemd` 与 Compose 不可同时运行）。

### 3.1 镜像构建与首装安全交付

```bash
# 在构建机/CI 按目标架构构建并记录镜像摘要（生产机严禁使用 :latest）
docker build --platform linux/amd64 -t fkb-server:v1.8.0 .
# 国内主机如访问上游 Debian/npm 源不稳定，可附加构建参数（默认仍使用官方上游源）：
# docker build --platform linux/amd64 --build-arg APT_MIRROR=mirrors.huaweicloud.com --build-arg NPM_REGISTRY=https://registry.npmmirror.com --build-arg NODE_DIST_URL=https://npmmirror.com/mirrors/node --build-arg BUILD_NATIVE_FROM_SOURCE=true -t fkb-server:v1.8.0 .

# 从不存在 /etc/fkb 的干净环境显式准备独立数据盘与受限密钥目录（/etc/fkb 归 root:fkb 0750，/etc/fkb/auth 与数据盘归 fkb:fkb 0700）
sudo install -d -o root -g fkb -m 0750 /etc/fkb
sudo install -d -o fkb -g fkb -m 0700 /etc/fkb/auth /var/lib/fkb /run/fkb-init-secrets /run/fkb-init-delivery

# 一次性容器生成独立认证密钥并执行首装（0600 独占写入且重复执行不覆盖；Bearer 仅写入数据目录外 0600 文件，stdout 零回显）
docker run --rm --user "$(id -u fkb):$(id -g fkb)" \
  -v /etc/fkb/auth:/etc/fkb/auth \
  --entrypoint node fkb-server:v1.8.0 \
  apps/server/dist/cli/admin-auth.js generate-auth-key --out /etc/fkb/auth/admin-auth.key

docker run --rm --user "$(id -u fkb):$(id -g fkb)" \
  -v /var/lib/fkb:/var/lib/fkb \
  -v /run/fkb-init-secrets:/run/init-secrets:ro \
  -v /run/fkb-init-delivery:/run/init-delivery \
  --entrypoint node fkb-server:v1.8.0 \
  apps/server/dist/cli/init-vault.js \
  --data-dir /var/lib/fkb \
  --passphrase-file /run/init-secrets/master.pass \
  --delivery-file /run/init-delivery/initial-bearer.json
```

确认已安全取走 `initial-bearer.json` 后立即销毁 `/run/fkb-init-secrets` 与 `/run/fkb-init-delivery`；若交付写入中断导致 `control.sqlite` 已建但文件未落盘，严禁重跑 `init-vault`，改用 `admin-auth.js rotate-credential --client-id c_admin_daily --delivery-file <新路径>` 轮换交付。

### 3.2 启动、systemd 迁移与日常升级

- 复制 [ops/compose/fkb.env.example](../../ops/compose/fkb.env.example) 为 `ops/compose/fkb.env`（固定 `FKB_IMAGE` 标签/摘要、宿主机 `FKB_UID`/`FKB_GID` 及挂载路径；修改 `FKB_HOST_DATA_DIR` 时须同步 `/etc/fkb/backup-mode.env`），显式传入 `--env-file` 核对插值并启动：
  ```bash
  docker compose --env-file ops/compose/fkb.env -p fkb -f ops/compose/compose.yaml config
  docker compose --env-file ops/compose/fkb.env -p fkb -f ops/compose/compose.yaml up -d
  ```
- Compose 强约束：`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true`、`bind.create_host_path: false`（云盘脱盘时禁止自动建空目录）、`stop_grace_period: 45s`（长于 `FKB_SHUTDOWN_DRAIN_TIMEOUT_MS=25000`），仅发布 `127.0.0.1:8787:8787` 与 `127.0.0.1:8788:8788`。
- **从 systemd 迁移至 Compose**：① 暂停 `fkb-backup.timer` 并等待在途备份结束；② 手动执行一次完整备份验证；③ `systemctl disable --now fkb-server` 并确认进程已退出；④ 留存冷副本、准备 `/etc/fkb/auth/admin-auth.key` 并执行 `admin-auth migrate`（首次升级按 v1.6 规则收口旧库；对已迁移的 v1.6 实例重跑保持幂等，保留已有账号进度及有效会话/设备/流程）；⑤ 使用 `--env-file ops/compose/fkb.env` 启动 Compose 单容器并核验 `/health`、MCP 与管理台；⑥ 将 `/etc/fkb/backup-mode.env` 切为 `FKB_BACKUP_MODE=compose`（并与 `FKB_HOST_DATA_DIR` 保持一致），手动验证一次完整备份后再恢复 `fkb-backup.timer`。
- **v1.8 升级说明**：服务启动自动幂等补齐 `client_credentials.{can_arbitrate, can_read_l2}`（存量默认全 `0`，零权限放大）、`proposals_queue.proposed_action`、`auto_commit_batches.commit_source`、`approval_cleanup` 表与 `entries_meta.merged_into_id` 索引，并由 `bootProductionServer()` 将 `FKB_AUTH_KEY_FILE` / `FKB_AUTH_SECRET_KEY` 单一注入 `createProductionEngine` 供 MCP 模式 B TOTP 与 `:8788` 管理台共享，启动同时补做未完成的 `approval_cleanup` 审批收尾任务。升级后按[接入手册](./client-onboarding.md)为管理员主力终端开启对应能力开关并重新编译分发 Skill。

## 4. 公网反向代理（Caddy）与私网管理台（Tailscale Serve / SSH）

- **公网 Caddy**：配置模板见 [ops/caddy/Caddyfile.example](../../ops/caddy/Caddyfile.example)，仅暴露 `/mcp`、`/api/attachments` 与 `/health` 至公网 HTTPS（TLS 1.3），其余一切路径固定返回 `404`，严禁反代 `8788`。
- **私网管理台（Tailscale Serve）**：参考 [ops/compose/tailscale-serve.json.example](../../ops/compose/tailscale-serve.json.example) 与 [ops/compose/tailscale-acl.hujson.example](../../ops/compose/tailscale-acl.hujson.example)，在宿主机通过 `tailscale serve --bg http://127.0.0.1:8788` 仅向已审批家庭设备提供私网 HTTPS（**严禁开启 Tailscale Funnel**）；Serve 自动附加 `X-Forwarded-Proto: https`，管理台自动启用 `Secure` Cookie 与同源校验，但私网可达性不代替 FKB 个人多因子登录。
- **应急 SSH 隧道**（始终保留）：

```bash
ssh -L 8788:127.0.0.1:8788 user@your-fkb-host
```
