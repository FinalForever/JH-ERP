#!/bin/sh
set -eu

# Compose grants only the capabilities needed to retain DAC_READ_SEARCH after dropping to backup (UID/GID 1005).
BACKUP_USER=backup
BACKUP_HOME=/home/backup
RCLONE_SRC=/config/rclone/rclone.conf
RCLONE_COPY="${BACKUP_HOME}/.config/rclone/rclone.conf"

# Docker starts this short setup process as root; setpriv immediately drops IDs and carries only ambient read/search access.
if [ "$(id -u)" = "0" ]; then
  exec setpriv --reuid=1005 --regid=1005 --clear-groups --inh-caps=+dac_read_search --ambient-caps=+dac_read_search "$0" "$@"
fi

mkdir -p "${BACKUP_HOME}/.config/rclone"
rm -f "$RCLONE_COPY"
if [ -f "$RCLONE_SRC" ] && [ -s "$RCLONE_SRC" ]; then
  if cp "$RCLONE_SRC" "$RCLONE_COPY" 2>/dev/null && chmod 600 "$RCLONE_COPY" 2>/dev/null; then
    :
  else
    rm -f "$RCLONE_COPY"
    echo '[Backup][WARN] 无法读取或保护 backup/rclone.conf；若配置了 RCLONE_REMOTE，远端同步会失败。'
  fi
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

CRONTAB="${BACKUP_HOME}/crontab"
printf '%s /scripts/backup.sh\n' "${BACKUP_CRON:-0 3 * * *}" > "$CRONTAB"
echo "[Backup] 定时加密备份服务已启动（用户 ${BACKUP_USER}，UID $(id -u)），计划: ${BACKUP_CRON:-0 3 * * *}"
exec supercronic -passthrough-logs "$CRONTAB"
