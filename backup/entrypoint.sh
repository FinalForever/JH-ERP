#!/bin/sh
set -eu

# v2.1.54：备份容器不再以 root 常驻。
# root 阶段只做三件事：修正 /backups、/restore-uploads 的归属；把只读挂载的 rclone.conf 复制成 backup 用户可读的私有副本；
# 然后用 su-exec 降权为 backup（UID/GID 1001，与 app 容器一致）运行 supercronic 定时任务。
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
      echo '[Backup][WARN] 无法读取 backup/rclone.conf；若配置了 RCLONE_REMOTE，远端同步会失败。'
    fi
  fi
  chown -R "$BACKUP_USER:$BACKUP_USER" "$BACKUP_HOME"
  exec su-exec "$BACKUP_USER:$BACKUP_USER" "$0" "$@"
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
