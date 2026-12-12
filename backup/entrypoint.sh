#!/bin/bash
set -euo pipefail

# v2.1.54：备份容器不再以 root 常驻。
# root 阶段只做三件事：修正 /backups、/restore-uploads 的归属；把只读挂载的 rclone.conf 复制成 backup 用户可读的私有副本；
# 然后用 su-exec 降权为 backup（UID/GID 1001，与 app 容器一致）运行动态 Cron 轮询。
BACKUP_USER=backup
BACKUP_HOME=/home/backup
RCLONE_SRC=/config/rclone/rclone.conf
RCLONE_COPY="${BACKUP_HOME}/.config/rclone/rclone.conf"

if [ "$(id -u)" = "0" ]; then
  for dir in "${BACKUP_DIR:-/backups}" "${RESTORE_UPLOADS_DIR:-/restore-uploads}"; do
    mkdir -p "$dir"
    if ! chown -R "$BACKUP_USER:$BACKUP_USER" "$dir" 2>/dev/null; then
      echo "[Backup][WARN] 无法把 ${dir} 交给 UID 1001（如 NAS 共享目录禁止 chown）；请在 NAS 文件管理中给该目录授予 UID 1001 读写权限。"
    fi
  done
  chmod 700 "${BACKUP_DIR:-/backups}" 2>/dev/null || true
  mkdir -p "${BACKUP_HOME}/.config/rclone"
  rm -f "$RCLONE_COPY"
  if [ -f "$RCLONE_SRC" ] && [ -s "$RCLONE_SRC" ]; then
    if cp "$RCLONE_SRC" "$RCLONE_COPY" 2>/dev/null; then
      chown "$BACKUP_USER:$BACKUP_USER" "$RCLONE_COPY"
      chmod 600 "$RCLONE_COPY"
    else
      echo '[Backup][WARN] 无法读取 backup/rclone.conf；若 .env 中设置了 RCLONE_REMOTE，备份会失败。'
    fi
  fi
  chown -R "$BACKUP_USER:$BACKUP_USER" "$BACKUP_HOME"
  exec su-exec "$BACKUP_USER:$BACKUP_USER" /bin/bash "$0" "$@"
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/cron-matcher.sh"
source "${SCRIPT_DIR}/runtime-settings.sh"
source "${SCRIPT_DIR}/backup-monitor.sh"

if ! validate_backup_strategy; then
  echo "[Backup][FATAL] ${BACKUP_CONFIG_ERROR} backup 容器拒绝启动。" >&2
  exit 1
fi
if ! initialize_backup_monitor; then
  echo '[Backup][FATAL] 漏备监测状态缺失或损坏，拒绝重置期限并拒绝启动。' >&2
  exit 1
fi

echo '[Backup] 已校验 .env 备份策略，定时调度与漏备监测已启动。'

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

# v2.1.58：启动时提示未替换的占位密钥（不输出变量值）。
case "${BACKUP_ENCRYPTION_KEY:-}" in
  '') echo '[Backup][WARN] 未设置 BACKUP_ENCRYPTION_KEY：定时备份会失败。' ;;
  *CHANGE_ME*|*change_me*|*REPLACE_WITH*|*replace_with*) echo '[Backup][WARN] BACKUP_ENCRYPTION_KEY 仍是占位值：定时备份会拒绝执行，请生成随机值。' ;;
esac
alert_secret="${BACKUP_ALERT_SECRET:-}"
case "$alert_secret" in
  *CHANGE_ME*|*change_me*|*REPLACE_WITH*|*replace_with*) echo '[Backup][WARN] BACKUP_ALERT_SECRET 仍是占位值：备份失败告警不会发送，请生成随机值（app 与 backup 相同）。' ;;
  *) [ "${#alert_secret}" -ge 32 ] || echo '[Backup][WARN] BACKUP_ALERT_SECRET 少于 32 个字符：备份失败告警不会发送。' ;;
esac
unset alert_secret

while true; do
  now_epoch=$(date +%s)
  minute_key=$(date '+%Y%m%d%H%M')
  minute_epoch=$((now_epoch - now_epoch % 60))
  if ! monitor_state_load; then
    echo '[Backup][FATAL] 漏备监测状态不可读，停止调度。' >&2
    exit 1
  fi

  should_run=0
  if cron_matches_now "$BACKUP_CRON" && [ "$MONITOR_LAST_RUN_SLOT" != "$minute_epoch" ]; then
    # Record the scheduled deadline before attempting the backup. A failed run
    # remains overdue and is visible to Docker healthcheck after the grace period.
    if (( MONITOR_NEXT_DUE > minute_epoch )); then monitor_set_due "$minute_epoch"; fi
    should_run=1
  elif (( MONITOR_NEXT_DUE <= now_epoch && now_epoch - MONITOR_LAST_ATTEMPT >= BACKUP_MONITOR_RETRY_SECONDS )); then
    # Catch up after an outage/restart rather than waiting for another Cron slot.
    should_run=1
  fi

  if (( should_run == 1 )); then
    if ! monitor_state_load || ! monitor_mark_attempt "$now_epoch" "$minute_epoch"; then
      echo '[Backup][FATAL] 无法更新漏备监测状态，拒绝运行无监测保护的备份。' >&2
      exit 1
    fi
    if /scripts/backup.sh; then
      echo '[Backup] 本次计划备份已成功。'
    else
      rc=$?
      echo "[Backup][ERROR] 本次计划备份失败，退出码 ${rc}；保留到期状态并将在 15 分钟后重试。" >&2
    fi
  fi

  if monitor_state_load; then
    monitor_log_overdue_once "$now_epoch" || true
  else
    echo '[Backup][FATAL] 漏备监测状态不可读，停止调度。' >&2
    exit 1
  fi
  sleep 15
done
