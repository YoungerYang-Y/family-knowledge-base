#!/usr/bin/env bash
# Daily encrypted off-site backup (systemd timer 03:30)
set -euo pipefail
umask 077

export GOGC=20
export GOMEMLIMIT=384MiB

# root:root 0600: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (dedicated RAM sub-account),
# RESTIC_PASSWORD, OSS_REGION, OSS_BUCKET
source /etc/fkb/restic-oss.env

DATA_DIR="/var/lib/fkb"
SNAP_DB="${DATA_DIR}/state/control.snapshot.sqlite"
trap 'rm -f "${SNAP_DB}"' EXIT

rm -f "${SNAP_DB}"
sqlite3 -cmd ".timeout 5000" "${DATA_DIR}/state/control.sqlite" "VACUUM INTO '${SNAP_DB}';"

REPO_URL="s3:https://${OSS_REGION}-internal.aliyuncs.com/${OSS_BUCKET}/fkb-v1"

restic -r "${REPO_URL}" \
  -o "s3.bucket-lookup=dns" \
  -o "s3.region=${OSS_REGION}" \
  backup "${DATA_DIR}" \
  --exclude="${DATA_DIR}/state/index.sqlite*" \
  --exclude="${DATA_DIR}/state/control.sqlite*" \
  --tag="daily"

rm -f "${SNAP_DB}"

restic -r "${REPO_URL}" \
  -o "s3.bucket-lookup=dns" \
  -o "s3.region=${OSS_REGION}" \
  forget --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune
