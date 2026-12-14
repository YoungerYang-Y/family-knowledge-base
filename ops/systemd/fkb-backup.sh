#!/usr/bin/env bash
# 每日加密异地备份；快照由运行中的服务在同一同步 tick 内生成。
set -euo pipefail
umask 077

DATA_DIR='/var/lib/fkb'
BACKUP_DIR="${DATA_DIR}/state/backup"
SCRIPT_PATH="$(readlink -f -- "$0")"

valid_id() {
  [[ "$1" =~ ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$ ]]
}

check_directory() {
  [[ -d "$1" && ! -L "$1" && "$(stat -c '%U' -- "$1")" == fkb ]]
}

# 此分支在清空环境后以 fkb 身份执行，不加载任何 OSS/Restic 凭据。
if [[ "${1:-}" == --snapshot || "${1:-}" == --verify || "${1:-}" == --release ]]; then
  [[ "$(id -un)" == fkb ]] || exit 1
  request_id="${2:-}"
  valid_id "${request_id}" || exit 1
  check_directory "${DATA_DIR}"
  check_directory "${DATA_DIR}/state"
  if [[ ! -e "${BACKUP_DIR}" ]]; then mkdir -m 700 -- "${BACKUP_DIR}"; fi
  check_directory "${BACKUP_DIR}"
  [[ "$(stat -c '%a' -- "${BACKUP_DIR}")" == 700 ]] || exit 1

  if [[ "$1" == --snapshot ]]; then
    server_pid="${3:-}"
    [[ "${server_pid}" =~ ^[0-9]+$ && "${server_pid}" -gt 1 ]] || exit 1
    kill -0 "${server_pid}"
    protocol="${BACKUP_DIR}/protocol"
    [[ -f "${protocol}" && ! -L "${protocol}" && "$(stat -c '%s' -- "${protocol}")" -le 80 ]] || exit 1
    server_start="$(sed 's/.*) //' "/proc/${server_pid}/stat" | cut -d ' ' -f 20)"
    [[ "${server_start}" =~ ^[0-9]+$ && "$(cat -- "${protocol}")" == "v1 ${server_pid} ${server_start}" ]] || exit 1
    # 外层 root flock 保证没有另一份 Restic 正在读取 ready；只由 fkb 清理旧副本。
    rm -rf -- "${BACKUP_DIR}/ready"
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

  check_directory "${BACKUP_DIR}/ready"
  marker="${BACKUP_DIR}/ready/.request-id"
  [[ -f "${marker}" && ! -L "${marker}" && "$(stat -c '%s' -- "${marker}")" == 37 && "$(cat -- "${marker}")" == "${request_id}" ]] || exit 1
  if [[ "$1" == --verify ]]; then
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

as_fkb() {
  env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin /usr/sbin/runuser -u fkb -- /bin/bash "${SCRIPT_PATH}" "$@"
}

request_id="$(cat /proc/sys/kernel/random/uuid)"
valid_id "${request_id}"
server_pid="$(systemctl show --property=MainPID --value fkb-server.service)"
as_fkb --snapshot "${request_id}" "${server_pid}"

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
