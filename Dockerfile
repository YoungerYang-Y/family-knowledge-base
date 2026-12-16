# syntax=docker/dockerfile:1.7

# 阶段 1：在目标 Node 22 glibc ABI 环境下编译全仓代码与原生 better-sqlite3 模块
FROM node:22-bookworm-slim AS builder

ARG PNPM_VERSION=10.28.0
ARG APT_MIRROR=deb.debian.org
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG NODE_DIST_URL=https://nodejs.org/dist
ARG BUILD_NATIVE_FROM_SOURCE=false
WORKDIR /opt/fkb

RUN APT_OPTS="-o Acquire::Retries=5 -o Acquire::http::Pipeline-Depth=0 -o Acquire::http::No-Cache=true -o Acquire::BrokenProxy=true"; \
    if [ "${APT_MIRROR}" != "deb.debian.org" ]; then \
      APT_OPTS="${APT_OPTS} -o Acquire::http::Proxy=false"; \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
    fi \
  && apt-get ${APT_OPTS} update \
  && apt-get ${APT_OPTS} install -y --no-install-recommends python3 make g++ git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && if [ "${NPM_REGISTRY}" != "https://registry.npmjs.org" ]; then \
       env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy \
         COREPACK_NPM_REGISTRY="${NPM_REGISTRY}" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
         corepack prepare "pnpm@${PNPM_VERSION}" --activate; \
     else \
       COREPACK_NPM_REGISTRY="${NPM_REGISTRY}" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
         corepack prepare "pnpm@${PNPM_VERSION}" --activate; \
     fi

# 优先复制依赖清单以最大化 Docker 层缓存命中率
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json ./packages/schema/
COPY packages/crypto/package.json ./packages/crypto/
COPY packages/storage/package.json ./packages/storage/
COPY packages/core/package.json ./packages/core/
COPY packages/eval/package.json ./packages/eval/
COPY apps/server/package.json ./apps/server/

RUN if [ "${NPM_REGISTRY}" != "https://registry.npmjs.org" ]; then \
      unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; \
    fi \
  && npm_config_registry="${NPM_REGISTRY}" \
     npm_config_disturl="${NODE_DIST_URL}" \
     npm_config_build_from_source="${BUILD_NATIVE_FROM_SOURCE}" \
     pnpm install --frozen-lockfile

# 复制工作区源码与运行时静态资源
COPY tsconfig.typecheck.json ./
COPY packages ./packages
COPY apps/server ./apps/server
COPY ops/skill/SKILL.canonical.md ./ops/skill/SKILL.canonical.md

RUN pnpm build \
  && CI=true pnpm install --prod --frozen-lockfile --offline --ignore-scripts

# 阶段 2：最小非 root 运行镜像（不含任何编译工具链）
FROM node:22-bookworm-slim AS runtime

ARG FKB_UID=10001
ARG FKB_GID=10001
ARG APT_MIRROR=deb.debian.org

WORKDIR /opt/fkb

RUN APT_OPTS="-o Acquire::Retries=5 -o Acquire::http::Pipeline-Depth=0 -o Acquire::http::No-Cache=true -o Acquire::BrokenProxy=true"; \
    if [ "${APT_MIRROR}" != "deb.debian.org" ]; then \
      APT_OPTS="${APT_OPTS} -o Acquire::http::Proxy=false"; \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
      fi; \
    fi \
  && apt-get ${APT_OPTS} update \
  && apt-get ${APT_OPTS} install -y --no-install-recommends git ca-certificates \
  && if [ "${APT_MIRROR}" != "deb.debian.org" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|${APT_MIRROR}|deb.debian.org|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid "${FKB_GID}" fkb \
  && useradd --uid "${FKB_UID}" --gid fkb --home-dir /tmp --no-create-home --shell /usr/sbin/nologin fkb \
  && mkdir -p /var/lib/fkb \
  && chown fkb:fkb /var/lib/fkb \
  && chmod 0700 /var/lib/fkb

COPY --from=builder /opt/fkb/package.json /opt/fkb/pnpm-workspace.yaml ./
COPY --from=builder /opt/fkb/node_modules ./node_modules
COPY --from=builder /opt/fkb/packages/schema/package.json ./packages/schema/
COPY --from=builder /opt/fkb/packages/schema/dist ./packages/schema/dist
COPY --from=builder /opt/fkb/packages/schema/node_modules ./packages/schema/node_modules
COPY --from=builder /opt/fkb/packages/crypto/package.json ./packages/crypto/
COPY --from=builder /opt/fkb/packages/crypto/dist ./packages/crypto/dist
COPY --from=builder /opt/fkb/packages/crypto/node_modules ./packages/crypto/node_modules
COPY --from=builder /opt/fkb/packages/storage/package.json ./packages/storage/
COPY --from=builder /opt/fkb/packages/storage/dist ./packages/storage/dist
COPY --from=builder /opt/fkb/packages/storage/node_modules ./packages/storage/node_modules
COPY --from=builder /opt/fkb/packages/core/package.json ./packages/core/
COPY --from=builder /opt/fkb/packages/core/dist ./packages/core/dist
COPY --from=builder /opt/fkb/packages/core/node_modules ./packages/core/node_modules
COPY --from=builder /opt/fkb/apps/server/package.json ./apps/server/
COPY --from=builder /opt/fkb/apps/server/dist ./apps/server/dist
COPY --from=builder /opt/fkb/apps/server/node_modules ./apps/server/node_modules
COPY --from=builder /opt/fkb/ops/skill/SKILL.canonical.md ./ops/skill/SKILL.canonical.md

# 构建期运行态自检：验证 better-sqlite3、中文 Intl.Segmenter、git、管理台 CSS 与全部 CLI 入口
RUN node -e "import('node:fs').then(async ({ existsSync }) => { \
  const { execFileSync } = await import('node:child_process'); \
  const Database = (await import('./packages/storage/node_modules/better-sqlite3/lib/index.js')).default; \
  const db = new Database(':memory:'); db.exec('CREATE TABLE t(x INT); INSERT INTO t VALUES (1)'); db.close(); \
  const segs = Array.from(new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment('家庭知识库')).map(s => s.segment); \
  if (!segs.includes('家庭')) throw new Error('zh-CN Intl.Segmenter missing'); \
  execFileSync('git', ['--version'], { stdio: 'ignore' }); \
  for (const p of [ \
    'apps/server/dist/index.js', \
    'apps/server/dist/assets/admin.css', \
    'apps/server/dist/cli/init-vault.js', \
    'apps/server/dist/cli/reconcile.js', \
    'apps/server/dist/cli/bootstrap.js', \
    'apps/server/dist/cli/compile-skill.js', \
    'apps/server/dist/cli/admin-auth.js', \
    'apps/server/dist/cli/backup-request.js', \
    'ops/skill/SKILL.canonical.md', \
  ]) { if (!existsSync(p)) throw new Error('Missing runtime artifact: ' + p); } \
})"

ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=768 \
    HOME=/tmp \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_AUTHOR_NAME="FKB Server" \
    GIT_AUTHOR_EMAIL="fkb@local" \
    GIT_COMMITTER_NAME="FKB Server" \
    GIT_COMMITTER_EMAIL="fkb@local" \
    FKB_DATA_DIR=/var/lib/fkb \
    FKB_HOST=0.0.0.0 \
    FKB_PORT=8787 \
    FKB_ADMIN_HOST=0.0.0.0 \
    FKB_ADMIN_PORT=8788

EXPOSE 8787 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.FKB_PORT || '8787') + '/health').then(async (r) => { const b = await r.json().catch(() => ({})); process.exit(r.ok && b.status === 'ok' ? 0 : 1); }).catch(() => process.exit(1))"]

USER fkb

ENTRYPOINT ["node", "apps/server/dist/index.js"]
