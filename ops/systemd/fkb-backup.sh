#!/usr/bin/env bash
# 每日加密异地备份；支持原生 systemd 与单机 Docker Compose 两种显式模式（v1.7 §3）。
# 快照由运行中的 FKB 服务在同一同步 tick 内生成，绝不直接上传活跃 WAL 或未完成目录。
set -euo pipefail
umask 077

resolve_validated_data_dir() {
  local raw="${1:-/var/lib/fkb}"
  while [[ "${raw}" != "/" && "${raw}" == */ ]]; do
    raw="${raw%/}"
  done
  if [[ ! "${raw}" =~ ^/[A-Za-z0-9._/-]+$ || "${raw}" == "/" || "${raw}" == *".."* ]]; then
    echo "Invalid FKB_HOST_DATA_DIR=${raw}" >&2
    exit 1
  fi
  printf '%s' "${raw}"
}

DATA_DIR="$(resolve_validated_data_dir "${FKB_HOST_DATA_DIR:-/var/lib/fkb}")"
BACKUP_DIR="${DATA_DIR}/state/backup"
SCRIPT_PATH="$(readlink -f -- "$0")"
BACKUP_MODE_ENV='/etc/fkb/backup-mode.env'

valid_id() {
  [[ "$1" =~ ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$ ]]
}

check_directory() {
  [[ -d "$1" && ! -L "$1" && "$(stat -c '%U' -- "$1")" == fkb ]]
}

check_regular_fkb_file() {
  [[ -f "$1" && ! -L "$1" && "$(stat -c '%U' -- "$1")" == fkb ]]
}

# 此分支在清空环境后以 fkb 身份执行，不加载任何 OSS/Restic/Docker 凭据。
if [[ "${1:-}" == --prepare || "${1:-}" == --snapshot || "${1:-}" == --poll || "${1:-}" == --verify || "${1:-}" == --mark-success || "${1:-}" == --release ]]; then
  [[ "$(id -un)" == fkb ]] || exit 1
  request_id="${2:-}"
  valid_id "${request_id}" || exit 1
  check_directory "${DATA_DIR}"
  check_directory "${DATA_DIR}/state"
  if [[ ! -e "${BACKUP_DIR}" ]]; then mkdir -m 700 -- "${BACKUP_DIR}"; fi
  check_directory "${BACKUP_DIR}"
  [[ "$(stat -c '%a' -- "${BACKUP_DIR}")" == 700 ]] || exit 1

  if [[ "$1" == --prepare ]]; then
    # 上轮生成若仍在进行（存在 request 或 .staging-*），绝不删除或强行开始新一轮，保留现场并告警。
    if [[ -e "${BACKUP_DIR}/request" ]]; then
      echo 'Previous backup request is still present; preserving state for inspection' >&2
      exit 1
    fi
    shopt -s nullglob
    staging_dirs=("${BACKUP_DIR}"/.staging-*)
    shopt -u nullglob
    if [[ ${#staging_dirs[@]} -gt 0 ]]; then
      echo 'Active backup staging directory detected; preserving state for inspection' >&2
      exit 1
    fi

    # 若上轮上传中途中断遗留了 ready/，仅当类型、属主、权限与 .request-id 均核验为已废弃旧副本时才安全回收。
    if [[ -e "${BACKUP_DIR}/ready" || -L "${BACKUP_DIR}/ready" ]]; then
      if ! check_directory "${BACKUP_DIR}/ready" || [[ "$(stat -c '%a' -- "${BACKUP_DIR}/ready")" != 700 ]]; then
        echo 'Ambiguous or unsafe stale ready/ directory; preserving state for inspection' >&2
        exit 1
      fi
      old_marker="${BACKUP_DIR}/ready/.request-id"
      if ! check_regular_fkb_file "${old_marker}" || [[ "$(stat -c '%s' -- "${old_marker}")" != 37 ]]; then
        echo 'Missing or invalid stale ready/.request-id; preserving state for inspection' >&2
        exit 1
      fi
      old_id="$(cat -- "${old_marker}")"
      if ! valid_id "${old_id}" || [[ "${old_id}" == "${request_id}" ]]; then
        echo 'Conflicting stale ready/.request-id; preserving state for inspection' >&2
        exit 1
      fi
      if [[ -e "${BACKUP_DIR}/complete-${old_id}" && -e "${BACKUP_DIR}/failed-${old_id}" ]]; then
        echo 'Conflicting complete/failed markers for stale snapshot; preserving state for inspection' >&2
        exit 1
      fi
      rm -rf -- "${BACKUP_DIR}/ready"
      rm -f -- "${BACKUP_DIR}/complete-${old_id}" "${BACKUP_DIR}/failed-${old_id}"
    fi
    exit 0
  fi

  if [[ "$1" == --snapshot ]]; then
    server_pid="${3:-}"
    [[ "${server_pid}" =~ ^[0-9]+$ && "${server_pid}" -gt 1 ]] || exit 1
    kill -0 "${server_pid}"
    protocol="${BACKUP_DIR}/protocol"
    [[ -f "${protocol}" && ! -L "${protocol}" && "$(stat -c '%s' -- "${protocol}")" -le 80 ]] || exit 1
    server_start="$(sed 's/.*) //' "/proc/${server_pid}/stat" | cut -d ' ' -f 20)"
    [[ "${server_start}" =~ ^[0-9]+$ && "$(cat -- "${protocol}")" == "v1 ${server_pid} ${server_start}" ]] || exit 1
    request_file="$(mktemp "${BACKUP_DIR}/.request.XXXXXXXX")"
    trap 'rm -f -- "${request_file}"' EXIT
    printf '%s\n' "${request_id}" > "${request_file}"
    mv -T -- "${request_file}" "${BACKUP_DIR}/request"
    kill -USR2 "${server_pid}"
    for ((attempt = 0; attempt < 600; attempt++)); do
      complete="${BACKUP_DIR}/complete-${request_id}"
      if [[ -f "${complete}" && ! -L "${complete}" && "$(cat -- "${complete}")" == "${request_id}" ]]; then exit 0; fi
      [[ ! -e "${BACKUP_DIR}/failed-${request_id}" ]] || exit 1
      kill -0 "${server_pid}"
      sleep 1
    done
    echo 'Backup snapshot timed out; no backup was submitted' >&2
    exit 1
  fi

  if [[ "$1" == --poll ]]; then
    if [[ -e "${BACKUP_DIR}/failed-${request_id}" ]]; then
      exit 2
    fi
    complete="${BACKUP_DIR}/complete-${request_id}"
    marker="${BACKUP_DIR}/ready/.request-id"
    if check_regular_fkb_file "${complete}" \
      && [[ "$(cat -- "${complete}")" == "${request_id}" ]] \
      && check_directory "${BACKUP_DIR}/ready" \
      && check_regular_fkb_file "${marker}" \
      && [[ "$(stat -c '%s' -- "${marker}")" == 37 && "$(cat -- "${marker}")" == "${request_id}" ]]; then
      exit 0
    fi
    exit 10
  fi

  if [[ "$1" == --mark-success ]]; then
    ts_file="$(mktemp "${BACKUP_DIR}/.last-success.XXXXXXXX")"
    trap 'rm -f -- "${ts_file}"' EXIT
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${request_id}" > "${ts_file}"
    chmod 600 -- "${ts_file}"
    mv -T -- "${ts_file}" "${BACKUP_DIR}/last-success"
    exit 0
  fi

  check_directory "${BACKUP_DIR}/ready"
  marker="${BACKUP_DIR}/ready/.request-id"
  [[ -f "${marker}" && ! -L "${marker}" && "$(stat -c '%s' -- "${marker}")" == 37 && "$(cat -- "${marker}")" == "${request_id}" ]] || exit 1
  if [[ "$1" == --verify ]]; then
    [[ ! -e "${DATA_DIR}/state/archive-pending.json" ]] || exit 1
    [[ -f "${BACKUP_DIR}/complete-${request_id}" && ! -L "${BACKUP_DIR}/complete-${request_id}" ]]
    [[ "$(cat -- "${BACKUP_DIR}/complete-${request_id}")" == "${request_id}" ]]
    stat -c '%d:%i' -- "${BACKUP_DIR}/ready"
  else
    rm -rf -- "${BACKUP_DIR}/ready"
    rm -f -- "${BACKUP_DIR}/complete-${request_id}" "${BACKUP_DIR}/failed-${request_id}"
  fi
  exit 0
fi

[[ $# == 0 && "$(id -u)" == 0 ]] || { echo 'Run the backup through the root systemd service' >&2; exit 1; }
exec 9>/run/lock/fkb-backup.lock
flock -n 9 || { echo 'Another backup is running' >&2; exit 1; }

if [[ -f "${BACKUP_MODE_ENV}" ]]; then
  set -a
  source "${BACKUP_MODE_ENV}"
  set +a
fi

DATA_DIR="$(resolve_validated_data_dir "${FKB_HOST_DATA_DIR:-/var/lib/fkb}")"
BACKUP_DIR="${DATA_DIR}/state/backup"

BACKUP_MODE="${FKB_BACKUP_MODE:-systemd}"
if [[ "${BACKUP_MODE}" != "systemd" && "${BACKUP_MODE}" != "compose" ]]; then
  echo "Invalid FKB_BACKUP_MODE=${BACKUP_MODE}; expected systemd or compose" >&2
  exit 1
fi

POLL_MAX_ATTEMPTS="${FKB_BACKUP_POLL_MAX_ATTEMPTS:-600}"
POLL_INTERVAL_SEC="${FKB_BACKUP_POLL_INTERVAL_SEC:-1}"
[[ "${POLL_MAX_ATTEMPTS}" =~ ^[0-9]+$ && "${POLL_MAX_ATTEMPTS}" -ge 1 ]] || exit 1
[[ "${POLL_INTERVAL_SEC}" =~ ^[0-9]+$ ]] || exit 1

as_fkb() {
  env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin FKB_HOST_DATA_DIR="${DATA_DIR}" /usr/sbin/runuser -u fkb -- /bin/bash "${SCRIPT_PATH}" "$@"
}

inspect_compose_container() {
  local cid="$1"
  docker inspect --format '{{.State.Status}}|{{.State.Restarting}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.StartedAt}}|{{.State.Pid}}' "${cid}"
}

request_id="$(cat /proc/sys/kernel/random/uuid)"
valid_id "${request_id}"

COMPOSE_CONTAINER_ID=""
COMPOSE_STARTED_AT=""

if [[ "${BACKUP_MODE}" == "systemd" ]]; then
  server_pid="$(systemctl show --property=MainPID --value fkb-server.service)"
  [[ "${server_pid}" =~ ^[0-9]+$ && "${server_pid}" -gt 1 ]] || {
    echo 'fkb-server.service is not running (no automatic mode fallback)' >&2
    exit 1
  }
  as_fkb --prepare "${request_id}"
  as_fkb --snapshot "${request_id}" "${server_pid}"
else
  COMPOSE_PROJECT="${FKB_COMPOSE_PROJECT:-fkb}"
  COMPOSE_SERVICE="${FKB_COMPOSE_SERVICE:-fkb}"
  mapfile -t matched_containers < <(
    docker ps -q --no-trunc \
      --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" \
      --filter "label=com.docker.compose.service=${COMPOSE_SERVICE}"
  )
  if [[ ${#matched_containers[@]} -ne 1 || -z "${matched_containers[0]}" ]]; then
    echo "Expected exactly 1 running container for ${COMPOSE_PROJECT}/${COMPOSE_SERVICE}, found ${#matched_containers[@]}" >&2
    exit 1
  fi
  COMPOSE_CONTAINER_ID="${matched_containers[0]}"
  IFS='|' read -r c_status c_restarting c_health c_started c_pid <<< "$(inspect_compose_container "${COMPOSE_CONTAINER_ID}")"
  if [[ "${c_status}" != "running" || "${c_restarting}" != "false" || "${c_health}" != "healthy" || -z "${c_started}" || ! "${c_pid}" =~ ^[0-9]+$ || "${c_pid}" -le 1 ]]; then
    echo "Container ${COMPOSE_CONTAINER_ID} is not running+healthy (status=${c_status}, restarting=${c_restarting}, health=${c_health})" >&2
    exit 1
  fi
  COMPOSE_STARTED_AT="${c_started}"

  as_fkb --prepare "${request_id}"

  # 显式按宿主数据目录属主 UID:GID 执行容器侧触发命令，杜绝容器内回落为 root 或错误属主，且不传入任何宿主机凭据。
  fkb_uid_gid="$(stat -c '%u:%g' -- "${DATA_DIR}")"
  [[ "${fkb_uid_gid}" =~ ^[0-9]+:[0-9]+$ ]] || {
    echo "Cannot resolve numeric UID:GID for ${DATA_DIR}" >&2
    exit 1
  }
  docker exec --user "${fkb_uid_gid}" "${COMPOSE_CONTAINER_ID}" node /opt/fkb/apps/server/dist/cli/backup-request.js "${request_id}"

  snapshot_ready=0
  for ((attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++)); do
    IFS='|' read -r cur_status cur_restarting _cur_health cur_started _cur_pid <<< "$(inspect_compose_container "${COMPOSE_CONTAINER_ID}")"
    if [[ "${cur_status}" != "running" || "${cur_restarting}" != "false" || "${cur_started}" != "${COMPOSE_STARTED_AT}" ]]; then
      echo 'Target container restarted or changed identity during snapshot wait; aborting backup' >&2
      exit 1
    fi
    poll_rc=0
    as_fkb --poll "${request_id}" || poll_rc=$?
    if [[ ${poll_rc} -eq 0 ]]; then
      snapshot_ready=1
      break
    elif [[ ${poll_rc} -eq 2 ]]; then
      echo 'Container reported failed backup snapshot; aborting backup' >&2
      exit 1
    elif [[ ${poll_rc} -ne 10 ]]; then
      echo "Unexpected backup poll failure (${poll_rc}); aborting backup" >&2
      exit 1
    fi
    if [[ "${POLL_INTERVAL_SEC}" -gt 0 ]]; then
      sleep "${POLL_INTERVAL_SEC}"
    fi
  done
  if [[ ${snapshot_ready} -ne 1 ]]; then
    echo 'Backup snapshot timed out; no backup was submitted' >&2
    exit 1
  fi

  # 上传前最后一次复核容器身份未变
  IFS='|' read -r pre_status pre_restarting _pre_health pre_started _pre_pid <<< "$(inspect_compose_container "${COMPOSE_CONTAINER_ID}")"
  if [[ "${pre_status}" != "running" || "${pre_restarting}" != "false" || "${pre_started}" != "${COMPOSE_STARTED_AT}" ]]; then
    echo 'Target container changed before upload; aborting backup' >&2
    exit 1
  fi
fi

# 固定 cwd 后复核设备号/inode；root 不在 fkb 的目录中写入或执行递归清理。
cd -P -- "${BACKUP_DIR}/ready"
[[ "$(stat -c '%d:%i' .)" == "$(as_fkb --verify "${request_id}")" ]]
cleanup() {
  cd /
  as_fkb --release "${request_id}" || echo 'Backup snapshot retained; release it as fkb after inspection' >&2
}
trap cleanup EXIT

export GOGC=20
export GOMEMLIMIT=384MiB
# root:root 0600；set -a 确保变量传给 Restic，helper 始终使用 env -i。
set -a
source /etc/fkb/restic-oss.env
set +a
: "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}" "${RESTIC_PASSWORD:?}" "${OSS_REGION:?}" "${OSS_BUCKET:?}"
REPO_URL="s3:https://${OSS_REGION}-internal.aliyuncs.com/${OSS_BUCKET}/fkb-v1"

restic -r "${REPO_URL}" \
  -o 's3.bucket-lookup=dns' -o "s3.region=${OSS_REGION}" \
  backup . --tag=daily

restic -r "${REPO_URL}" \
  -o 's3.bucket-lookup=dns' -o "s3.region=${OSS_REGION}" \
  forget --group-by=host,tags --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune

as_fkb --mark-success "${request_id}"
