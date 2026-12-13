#!/usr/bin/env bash
# Break-glass offline restore script (no Node.js required; only restic + age)
set -euo pipefail
umask 077

export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:?Set read-only backup RAM AK}"
export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:?Set read-only backup RAM SK}"
export RESTIC_PASSWORD="${RESTIC_PASSWORD:?Set Restic backup password}"

OSS_REGION="${OSS_REGION:-oss-cn-hangzhou}"
OSS_BUCKET="${OSS_BUCKET:?Set OSS backup bucket name}"
REPO_URL="s3:https://${OSS_REGION}.aliyuncs.com/${OSS_BUCKET}/fkb-v1"
AGE_KEY_FILE="${AGE_KEY_FILE:-./emergency-age-key.txt}"
OUT_DIR="./fkb-emergency-plaintext-$(date +%Y%m%d)"

if [[ ! -f "${AGE_KEY_FILE}" ]]; then
  echo "ERROR: age identity file not found: ${AGE_KEY_FILE}" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"
restic -r "${REPO_URL}" --no-lock -o "s3.bucket-lookup=dns" -o "s3.region=${OSS_REGION}" \
  restore latest --target "${OUT_DIR}"

mkdir -p "${OUT_DIR}/decrypted_l2/archived" "${OUT_DIR}/decrypted_l2/quarantine"

find "${OUT_DIR}" -path "*/vault_l2/archived/*.sealed" | while IFS= read -r sealed_file; do
  base_name="$(basename "${sealed_file}" .sealed)"
  age --decrypt -i "${AGE_KEY_FILE}" -o "${OUT_DIR}/decrypted_l2/archived/${base_name}.md" "${sealed_file}"
done

find "${OUT_DIR}" -path "*/vault_l2/quarantine/*.sealed" | while IFS= read -r sealed_file; do
  base_name="$(basename "${sealed_file}" .sealed)"
  age --decrypt -i "${AGE_KEY_FILE}" -o "${OUT_DIR}/decrypted_l2/quarantine/${base_name}.json" "${sealed_file}"
done

echo "恢复完成：${OUT_DIR}"
