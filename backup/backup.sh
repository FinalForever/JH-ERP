#!/bin/bash
set -Eeuo pipefail

# backup 容器按 BACKUP_UID/BACKUP_GID 运行（默认 1011:1011）。root 用 docker exec 执行本脚本时，先降权为容器内 backup 用户。
if [ "$(id -u)" = "0" ] && command -v su-exec >/dev/null 2>&1 && id backup >/dev/null 2>&1; then
  exec su-exec backup:backup "$0" "$@"
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
HMAC_HELPER="${SCRIPT_DIR}/hmac-sha256.py"


BACKUP_DIR="${BACKUP_DIR:-/backups}"

# 防止定时任务与手动执行并发碰撞（覆盖同秒 .enc / .mac 文件）；
# v2.2.75-fix8：默认锁文件放在权限 700 的 BACKUP_DIR 内，避免依赖共享 /tmp。
if [ -z "${BACKUP_LOCK_FILE:-}" ]; then
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR" 2>/dev/null || true
  BACKUP_LOCK_FILE="${BACKUP_DIR}/.jh-erp-backup.lock"
fi
if command -v flock >/dev/null 2>&1; then
  exec 9>"$BACKUP_LOCK_FILE"
  chmod 600 "$BACKUP_LOCK_FILE" 2>/dev/null || true
  if ! flock -n 9; then
    echo '[Backup][WARN] 检测到另一备份任务正在执行，本次跳过以避免并发冲突。' >&2
    exit 0
  fi
fi

TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
BACKUP_FAILURE_EVENT=backup_failed
BACKUP_STAGE='初始化'
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-}"
UPLOADS_SRC="${UPLOADS_DIR:-/uploads}"
FILENAME="jh_erp_${TIMESTAMP}.sql.gz.enc"
FILEPATH="${BACKUP_DIR}/${FILENAME}"
UPLOADS_FILEPATH="${BACKUP_DIR}/jh_erp_${TIMESTAMP}.uploads.tar.gz.enc"
TMP="${FILEPATH}.tmp.$$"
UTMP="${UPLOADS_FILEPATH}.tmp.$$"
SET_PATH="${FILEPATH}.set"
SET_TMP="${SET_PATH}.tmp.$$"

# Never print command arguments or environment values: these include credentials.
cleanup() { rm -f "$TMP" "${TMP}.mac" "$UTMP" "${UTMP}.mac" "$SET_TMP"; }
send_backup_alert_body() {
  local body="$1"
  local secret="${BACKUP_ALERT_SECRET:-}"
  [ "${#secret}" -ge 32 ] || return 1
  case "$secret" in *CHANGE_ME*|*change_me*|*REPLACE_WITH*|*replace_with*) return 1 ;; esac
  command -v curl >/dev/null 2>&1 || return 1
  local ts nonce signature
  ts=$(date +%s)
  nonce=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || openssl rand -hex 16)
  nonce=$(printf '%s' "$nonce" | tr -d '-')
  [ "${#nonce}" -eq 32 ] || return 1
  # v2.1.93：密钥从环境变量读进 python3 子进程（不进 argv / cmdline），stdin 传待签名数据。
  signature=$(printf '%s' "${ts}.${nonce}.${body}" | python3 "$HMAC_HELPER" alert) || return 1
  curl --fail --silent --show-error --connect-timeout 2 --max-time 15 \
    -X POST 'http://app:3000/api/internal/backup-alert' \
    -H 'Content-Type: application/json' \
    -H "x-jh-backup-timestamp: ${ts}" \
    -H "x-jh-backup-nonce: ${nonce}" \
    -H "x-jh-backup-signature: ${signature}" \
    --data-binary "$body" >/dev/null 2>&1
}
send_backup_failure_alert() {
  local body
  body=$(python3 -c 'import json, sys; print(json.dumps({"event": sys.argv[1], "detail": f"备份任务在{sys.argv[2]}阶段失败，退出码 {sys.argv[3]}", "runId": f"{sys.argv[4]}-{sys.argv[5]}"}, ensure_ascii=False))' "$BACKUP_FAILURE_EVENT" "$BACKUP_STAGE" "$1" "$TIMESTAMP" "$$")
  if [ "${BACKUP_FAILURE_EVENT:-}" = backup_sync_failed ] &&
     [[ "${JH_BACKUP_PERIOD_DUE:-}" =~ ^[0-9]+$ ]] &&
     declare -F monitor_state_load >/dev/null && monitor_state_load; then
    if [ "$MONITOR_SYNC_ALERTED_DUE" = "$JH_BACKUP_PERIOD_DUE" ]; then
      echo '[Backup][STATUS] 同一到期周期的远端备份失败通知已发送，本轮跳过重复通知。' >&2
      return 0
    fi
    send_backup_alert_body "$body" || return 1
    if ! monitor_mark_sync_failure_alerted "$JH_BACKUP_PERIOD_DUE"; then
      echo '[Backup][WARN] 远端失败通知已发送，但无法持久化去重状态；后续重试可能再次通知。' >&2
      return 1
    fi
    return 0
  fi
  send_backup_alert_body "$body"
}
check_backup_disk_space() {
  local threshold="${BACKUP_DISK_LOW_USED_PERCENT:-85}"
  if [[ ! "$threshold" =~ ^[0-9]{1,2}$ ]] || [ "$threshold" -lt 1 ] || [ "$threshold" -gt 99 ]; then
    echo '[Backup][WARN] BACKUP_DISK_LOW_USED_PERCENT 无效，低磁盘预警检查已跳过；备份继续。' >&2
    return 0
  fi
  local stats available_kb used_text used_percent body
  if ! stats=$(df -Pk "$BACKUP_DIR" 2>/dev/null | awk 'NR == 2 { print $4, $5 }'); then
    echo '[Backup][WARN] 无法读取备份目录磁盘空间；低磁盘预警检查已跳过，备份继续。' >&2
    return 0
  fi
  read -r available_kb used_text <<< "$stats"
  used_percent="${used_text%\%}"
  if [[ ! "$available_kb" =~ ^[0-9]+$ ]] || [[ ! "$used_percent" =~ ^[0-9]{1,3}$ ]] || [ "$used_percent" -gt 100 ]; then
    echo '[Backup][WARN] 磁盘空间数据格式异常；低磁盘预警检查已跳过，备份继续。' >&2
    return 0
  fi
  if [ "$used_percent" -ge "$threshold" ]; then
    body=$(printf '{"event":"disk_low","detail":"备份目录可用空间低于预警阈值","runId":"%s-%s","mountPoint":"备份目录所在文件系统","availableKb":%s,"usedPercent":%s,"thresholdPercent":%s}' "$TIMESTAMP" "$$" "$available_kb" "$used_percent" "$threshold")
    if ! send_backup_alert_body "$body"; then
      echo '[Backup][WARN] 低磁盘告警未送达；备份仍继续，请检查平台通知渠道。' >&2
    fi
  fi
  return 0
}
report_failure() {
  local rc="$1"
  trap - ERR
  echo "[Backup][ERROR] $(date '+%F %T') 备份任务在${BACKUP_STAGE}阶段失败（退出码 ${rc}）；请检查对应阶段的错误日志，未报告成功。" >&2
  cleanup || true
  if ! send_backup_failure_alert "$rc"; then
    echo '[Backup][WARN] 平台通知未送达；请检查告警密钥、应用容器及通知渠道配置。' >&2
  fi
  exit "$rc"
}
on_error() { local rc=$?; report_failure "$rc"; }
trap cleanup EXIT
trap on_error ERR

BACKUP_STAGE='配置校验'
source "${SCRIPT_DIR}/cron-matcher.sh"
source "${SCRIPT_DIR}/runtime-settings.sh"
source "${SCRIPT_DIR}/backup-monitor.sh"
source "${SCRIPT_DIR}/remote-cleanup.sh"
if ! validate_backup_strategy; then
  echo "[Backup][ERROR] ${BACKUP_CONFIG_ERROR}" >&2
  report_failure 1
fi
load_backup_runtime_settings
RETENTION_DAYS="$BACKUP_RETENTION_DAYS"
if [ -z "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  echo '[Backup][ERROR] 未设置备份加密密钥；任务失败。' >&2
  report_failure 1
fi
# v2.1.58：不用公开已知的示例口令加密备份（恢复旧备份不受此限制）。
case "$BACKUP_ENCRYPTION_KEY" in
  *CHANGE_ME*|*change_me*|*REPLACE_WITH*|*replace_with*)
    echo '[Backup][ERROR] BACKUP_ENCRYPTION_KEY 仍是 .env.example 中的占位值；请生成随机值后再备份。任务失败。' >&2
    report_failure 1 ;;
esac
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
check_backup_disk_space
seal() { # 加密后对密文做 HMAC，权限收紧（密钥由 helper 从环境变量读取，不进 argv）
  python3 "$HMAC_HELPER" backup-mac "$1" > "$1.mac"
  chmod 600 "$1" "$1.mac"
}

verify_sealed_file() {
  local path="$1" expected actual
  [ -f "$path" ] && [ -f "${path}.mac" ] || return 1
  expected=$(cat "${path}.mac") || return 1
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || return 1
  actual=$(python3 "$HMAC_HELPER" backup-mac "$path") || return 1
  [ "$actual" = "$expected" ]
}

# v2.1.30：建账/归档登记表（jh_erp_prov）不随主体导出建表语句，而是追加“建表（IF NOT EXISTS）+ 只追加数据（ON CONFLICT DO NOTHING）”，
# 这样恢复到全新空库、或 db 已初始化过登记表的库都能成功，且不会覆盖已有登记。
PROV_SQL="${JH_ERP_PROV_SQL:-/run/jh-erp-db/roles/prov-registry.sql}"
dump_all() {
  # The function is the first command in a pipeline; handle its failures here so only the parent reports them.
  trap - ERR
  pg_dump --format=plain --no-owner --no-acl --exclude-schema=jh_erp_meta --exclude-schema=jh_erp_prov || return $?
  local archived_schemas
  if ! archived_schemas=$(psql --no-psqlrc -XAtq -c "SELECT to_regclass('jh_erp_prov.archived_schemas') IS NOT NULL"); then
    echo '[Backup][ERROR] 无法检查 jh_erp_prov.archived_schemas；拒绝生成可能缺少租户登记数据的备份。' >&2
    return 1
  fi
  if [ "$archived_schemas" = t ]; then
    [ -r "$PROV_SQL" ] || { echo '[Backup][ERROR] 缺少私有副本 /run/jh-erp-db/roles/prov-registry.sql（backup 容器需在启动时准备角色 SQL 副本）' >&2; return 1; }
    cat "$PROV_SQL" || return $?
    pg_dump --format=plain --no-owner --no-acl --data-only --schema=jh_erp_prov --inserts --on-conflict-do-nothing || return $?
  elif [ "$archived_schemas" != f ]; then
    echo '[Backup][ERROR] jh_erp_prov.archived_schemas 检查结果异常；拒绝生成不完整备份。' >&2
    return 1
  fi
}
# 漏备补跑只复用同一到期周期中登记过的完整本地备份集；手动备份及旧版无清单的集合不会被误判为本期备份。
REUSED_SET=0
UPLOAD_COUNT=0
if [ -n "${RCLONE_REMOTE:-}" ] \
  && [[ "${JH_BACKUP_PERIOD_DUE:-}" =~ ^[0-9]+$ ]] \
  && [[ "${JH_BACKUP_REUSE_SINCE:-}" =~ ^[0-9]+$ ]] \
  && [ "$JH_BACKUP_PERIOD_DUE" = "$JH_BACKUP_REUSE_SINCE" ]; then
  reuse_candidate=''
  reuse_mtime=0
  reuse_upload_count=0
  for marker in "$BACKUP_DIR"/jh_erp_[0-9]*_[0-9]*.sql.gz.enc.set; do
    [ -f "$marker" ] || continue
    grep -Fxq 'version=1' "$marker" || continue
    grep -Fxq "due=${JH_BACKUP_PERIOD_DUE}" "$marker" || continue
    candidate="${marker%.set}"
    grep -Fxq "database=$(basename "$candidate")" "$marker" || continue
    candidate_uploads="${candidate%.sql.gz.enc}.uploads.tar.gz.enc"
    if grep -Fxq "uploads=$(basename "$candidate_uploads")" "$marker"; then
      [ -f "$candidate_uploads" ] && [ -f "${candidate_uploads}.mac" ] || continue
      marker_has_uploads=1
    elif grep -Fxq 'uploads=none' "$marker"; then
      [ ! -e "$candidate_uploads" ] && [ ! -e "${candidate_uploads}.mac" ] || continue
      marker_has_uploads=0
    else
      continue
    fi
    marker_upload_count=$(sed -n 's/^upload_count=//p' "$marker")
    [[ "$marker_upload_count" =~ ^[0-9]+$ ]] || continue
    verify_sealed_file "$candidate" || continue
    if (( marker_has_uploads == 1 )); then verify_sealed_file "$candidate_uploads" || continue; fi
    m=$(stat -c %Y "$candidate" 2>/dev/null) || continue
    if (( m >= JH_BACKUP_PERIOD_DUE && m > reuse_mtime )); then
      reuse_candidate="$candidate"
      reuse_mtime="$m"
      reuse_upload_count="$marker_upload_count"
    fi
  done
  if [ -n "$reuse_candidate" ]; then
    FILEPATH="$reuse_candidate"
    SET_PATH="${FILEPATH}.set"
    SET_TMP="${SET_PATH}.tmp.$$"
    UPLOADS_FILEPATH="${FILEPATH%.sql.gz.enc}.uploads.tar.gz.enc"
    UPLOAD_COUNT="$reuse_upload_count"
    REUSED_SET=1
    echo "[Backup] 补跑：沿用本期已生成的本地备份 $(basename "$FILEPATH")，只重新执行远端同步。"
  fi
fi

if [ "$REUSED_SET" = 0 ]; then
BACKUP_STAGE='数据库导出与加密'
dump_all | gzip -9 | openssl enc -aes-256-cbc -pbkdf2 -iter 100000 -salt -pass env:BACKUP_ENCRYPTION_KEY -out "$TMP"
seal "$TMP"

BACKUP_STAGE='附件归档与加密'
UPLOAD_COUNT=0
if [ -d "$UPLOADS_SRC" ]; then
  # app 以 UID 1001 写入的附件授权 sidecar（.upload-auth/*.json）权限为 0600，且按设计不进入附件备份；
  # backup 以 BACKUP_UID（默认 1011）运行时读不到它们，不排除会让 tar 退出码 2、整次备份（含数据库）失败。
  # v2.2.38：uploads/exports 下的明文导出文件自 v2.2.37 起以 0600 写入，backup 用户（BACKUP_UID）同样读不到；
  # 导出件属于 7 天自动清理的临时产物、不是业务附件，随附件备份一起排除，避免 tar 退出码 2 拖垮整次备份。
  UPLOAD_COUNT=$(find "$UPLOADS_SRC" -type d \( -name '.image-cache' -o -name '.upload-auth' -o -path "$UPLOADS_SRC/exports" \) -prune -o -type f ! -name '*.xlsx.meta.json' -print | wc -l | tr -d ' ')
  tar -C "$UPLOADS_SRC" --exclude='.image-cache' --exclude='.upload-auth' --exclude='*.xlsx.meta.json' --exclude='./exports' --exclude='./exports/*' -czf - . \
    | openssl enc -aes-256-cbc -pbkdf2 -iter 100000 -salt -pass env:BACKUP_ENCRYPTION_KEY -out "$UTMP"
  seal "$UTMP"
else
  echo "[Backup][WARN] 未找到附件目录；本次仅包含数据库备份。" >&2
fi

# 先发布 MAC，最后发布密文；中途中断时恢复脚本会拒绝孤立 MAC。
BACKUP_STAGE='本地备份发布'
mv "${TMP}.mac" "${FILEPATH}.mac"
mv "$TMP" "$FILEPATH"
if [ -f "$UTMP" ]; then
  mv "${UTMP}.mac" "${UPLOADS_FILEPATH}.mac"
  mv "$UTMP" "$UPLOADS_FILEPATH"
fi

if [ -n "${RCLONE_REMOTE:-}" ] && [[ "${JH_BACKUP_PERIOD_DUE:-}" =~ ^[0-9]+$ ]]; then
  BACKUP_STAGE='本地备份集登记'
  umask 077
  if [ -f "$UPLOADS_FILEPATH" ]; then
    upload_manifest="$(basename "$UPLOADS_FILEPATH")"
  else
    upload_manifest=none
  fi
  {
    printf 'version=1\n'
    printf 'due=%s\n' "$JH_BACKUP_PERIOD_DUE"
    printf 'database=%s\n' "$(basename "$FILEPATH")"
    printf 'uploads=%s\n' "$upload_manifest"
    printf 'upload_count=%s\n' "$UPLOAD_COUNT"
  } > "$SET_TMP"
  chmod 600 "$SET_TMP"
  mv -f "$SET_TMP" "$SET_PATH"
fi

echo "[Backup] $(date '+%F %T') 本地加密备份已完成：$FILEPATH ($(du -h "$FILEPATH" | cut -f1))"
[ -f "$UPLOADS_FILEPATH" ] && echo "[Backup] 附件备份：$UPLOADS_FILEPATH（${UPLOAD_COUNT} 个文件，$(du -h "$UPLOADS_FILEPATH" | cut -f1)）"
fi

# 删除过期数据前，应先完成可选远端同步，防止同步失败仍被误判为任务成功。
if [ -n "${RCLONE_REMOTE:-}" ]; then
  BACKUP_STAGE='异地备份同步'
  BACKUP_FAILURE_EVENT=backup_sync_failed
  # v2.1.54：入口脚本把只读挂载的 /config/rclone/rclone.conf 复制为 backup 用户私有副本（修改 rclone.conf 后需重启 backup 容器）
  RCLONE_CONFIG="${JH_RCLONE_CONFIG:-${HOME:-/home/backup}/.config/rclone/rclone.conf}"
  [ -r "$RCLONE_CONFIG" ] || RCLONE_CONFIG=/config/rclone/rclone.conf
  if [ ! -s "$RCLONE_CONFIG" ] || ! grep -Eq '^\[[^]]+\]' "$RCLONE_CONFIG" || ! grep -Eq '^[[:space:]]*(type|provider|url)[[:space:]]*=' "$RCLONE_CONFIG"; then
    echo '[Backup][ERROR] 已配置 RCLONE_REMOTE，但 rclone.conf 缺失、为空或仍为示例占位配置；远端同步未完成，任务失败。' >&2
    report_failure 1
  fi
  for f in "$FILEPATH" "${FILEPATH}.mac" "$UPLOADS_FILEPATH" "${UPLOADS_FILEPATH}.mac"; do
    [ -f "$f" ] && rclone --config "$RCLONE_CONFIG" copy "$f" "$RCLONE_REMOTE" --transfers 2
  done
  if ! cleanup_remote_backups "$RCLONE_CONFIG" "$RCLONE_REMOTE" "$RETENTION_DAYS"; then report_failure 1; fi
  echo "[Backup] 远端同步与远端过期文件清理均已完成。"
  BACKUP_FAILURE_EVENT=backup_failed
else
  echo '[Backup][STATUS] 未配置 RCLONE_REMOTE：本地备份成功，远端异地备份未配置。'
fi

BACKUP_STAGE='本地过期备份清理'
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'jh_erp_*.sql.gz.enc' -o -name 'jh_erp_*.sql.gz.enc.mac' -o -name 'jh_erp_*.sql.gz.enc.set' -o -name 'jh_erp_*.uploads.tar.gz.enc' -o -name 'jh_erp_*.uploads.tar.gz.enc.mac' \) -mtime "+${RETENTION_DAYS}" -delete
if [ ! -e "$BACKUP_MONITOR_STATE" ]; then
  initialize_backup_monitor || { echo '[Backup][ERROR] 无法初始化漏备监测状态。' >&2; report_failure 1; }
elif ! monitor_state_load; then
  echo '[Backup][ERROR] 漏备监测状态损坏，拒绝覆盖监测期限。' >&2
  report_failure 1
fi
record_backup_success || { echo '[Backup][ERROR] 无法更新漏备监测状态。' >&2; report_failure 1; }
echo '[Backup][OK] 本地备份任务完成。'
