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
      echo '[Backup][WARN] 无法读取 backup/rclone.conf；若超管设置启用了远端同步，该备份会失败。'
    fi
  fi
  chown -R "$BACKUP_USER:$BACKUP_USER" "$BACKUP_HOME"
  exec su-exec "$BACKUP_USER:$BACKUP_USER" /bin/bash "$0" "$@"
fi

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

source /scripts/cron-matcher.sh
source /scripts/runtime-settings.sh
echo "[Backup] 动态加密备份调度已启动（用户 ${BACKUP_USER}，UID $(id -u)）；Cron 与备份策略从平台设置读取。"

last_fetch=0
last_run_minute=''
settings_available=0
while true; do
  now_epoch=$(date +%s)
  if (( now_epoch - last_fetch >= 30 )); then
    last_fetch=$now_epoch
    if load_backup_runtime_settings; then
      if (( settings_available == 0 )); then echo '[Backup] 已读取平台备份策略。'; fi
      settings_available=1
    else
      if (( settings_available == 1 )); then echo '[Backup][WARN] 暂时无法读取有效的平台备份设置；暂停定时备份，恢复后自动继续。' >&2; fi
      settings_available=0
    fi
  fi

  if (( settings_available == 1 )); then
    minute_key=$(date '+%Y%m%d%H%M')
    if [[ "$minute_key" != "$last_run_minute" ]] && cron_matches_now "$BACKUP_CRON"; then
      last_run_minute=$minute_key
      /scripts/backup.sh || { rc=$?; echo "[Backup][ERROR] 本次定时备份失败，退出码 ${rc}。" >&2; }
    fi
  fi
  sleep 15
done
