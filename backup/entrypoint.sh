#!/bin/bash
set -euo pipefail

BACKUP_USER=backup
BACKUP_HOME=/home/backup
RCLONE_SRC=/config/rclone/rclone.conf
RCLONE_COPY="${BACKUP_HOME}/.config/rclone/rclone.conf"
BACKUP_UID="${BACKUP_UID:-1011}"
BACKUP_GID="${BACKUP_GID:-1011}"
export BACKUP_UID BACKUP_GID HOME="$BACKUP_HOME"

configuration_error() {
  echo "[Backup][FATAL] $1" >&2
  exit 1
}

validate_id() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^[1-9][0-9]{0,9}$ ]] || (( 10#$value > 2147483647 )); then
    configuration_error "${name} 必须是 1–2147483647 范围内的十进制数字；backup 容器拒绝启动。"
  fi
}

validate_id BACKUP_UID "$BACKUP_UID"
validate_id BACKUP_GID "$BACKUP_GID"

prepare_private_role_sql() {
  local private_dir=/run/jh-erp-db source_dir="${JH_ERP_DB_SOURCE_DIR:-/jh-erp-db}"
  local source_file target_file
  # Older source ZIPs may extract database SQL as 0600 owned by another UID.
  # Root reads the read-only mount here, before dropping DAC_READ_SEARCH.
  # v2.2.78：docker stop 后直接 docker start（复用容器可写层）时，上一轮已把
  # $private_dir 交给 BACKUP_UID；root 无 DAC_OVERRIDE，不能直接删除非 root 属主的目录树。
  # 先用 CHOWN 收回属主再清理。
  if [ -e "$private_dir" ] || [ -L "$private_dir" ]; then
    chown -R 0:0 "$private_dir" || configuration_error '无法收回 /run/jh-erp-db 私有 SQL 目录所有权。'
  fi
  rm -rf -- "$private_dir" || configuration_error '无法清理 /run/jh-erp-db 私有 SQL 目录。'
  mkdir -p "$private_dir/roles" || configuration_error '无法创建 /run/jh-erp-db 私有 SQL 目录。'
  chmod 700 "$private_dir" "$private_dir/roles" || configuration_error '无法收紧私有 SQL 目录权限。'
  for pair in \
    'apply-application-roles.sh:apply-application-roles.sh' \
    'roles/application-roles.sql:roles/application-roles.sql' \
    'roles/prov-registry.sql:roles/prov-registry.sql'; do
    source_file="${source_dir}/${pair%%:*}"
    target_file="${private_dir}/${pair#*:}"
    [ -f "$source_file" ] || configuration_error "缺少备份/恢复角色文件：${source_file}。"
    cp "$source_file" "$target_file" || configuration_error "无法读取或复制角色文件：${source_file}；请检查 database 只读挂载和 DAC_READ_SEARCH capability。"
  done
  chown -R "$BACKUP_UID:$BACKUP_GID" "$private_dir" || configuration_error '无法将私有 SQL 副本交给配置的 backup 数字身份。'
  chmod 700 "$private_dir" "$private_dir/roles"
  chmod 600 "$private_dir/apply-application-roles.sh" \
    "$private_dir/roles/application-roles.sql" "$private_dir/roles/prov-registry.sql"
  JH_ERP_ROLE_SCRIPT="${JH_ERP_ROLE_SCRIPT:-${private_dir}/apply-application-roles.sh}"
  JH_ERP_ROLES_SQL="${JH_ERP_ROLES_SQL:-${private_dir}/roles/application-roles.sql}"
  JH_ERP_PROV_SQL="${JH_ERP_PROV_SQL:-${private_dir}/roles/prov-registry.sql}"
  export JH_ERP_ROLE_SCRIPT JH_ERP_ROLES_SQL JH_ERP_PROV_SQL
}

if [ "$(id -u)" = "0" ]; then
  if ! awk -F: '$1 == "backup" { found = 1 } END { exit !found }' /etc/passwd; then
    configuration_error '镜像中缺少 backup passwd 账号。'
  fi
  if ! awk -F: '$1 == "backup" { found = 1 } END { exit !found }' /etc/group; then
    configuration_error '镜像中缺少 backup group。'
  fi
  prepare_private_role_sql

  if awk -F: -v id="$BACKUP_UID" '$1 != "backup" && $3 == id { found = 1 } END { exit !found }' /etc/passwd; then
    configuration_error 'BACKUP_UID 与容器内其他账号冲突；请选择未占用的数字 UID。'
  fi
  # NAS 常用的用户组 GID（如 100=users）在 Alpine 镜像里已存在。GID ≥ 100 时允许 backup 组与其共用该数字
  # （/etc/group 允许重复 GID，宿主机只看数字）；低于 100 的保留系统组范围一律拒绝。
  shared_group=$(awk -F: -v id="$BACKUP_GID" '$1 != "backup" && $3 == id { print $1; exit }' /etc/group)
  if (( 10#$BACKUP_GID < 100 )); then
    if [ -n "$shared_group" ]; then
      configuration_error "BACKUP_GID ${BACKUP_GID} 是容器内系统组 ${shared_group}；请选择 ≥100 的数字 GID。"
    fi
    configuration_error "BACKUP_GID ${BACKUP_GID} 低于 100，属于保留系统组范围；请选择 ≥100 的数字 GID。"
  fi
  if [ -n "$shared_group" ]; then
    echo "[Backup] BACKUP_GID ${BACKUP_GID} 与容器内组 ${shared_group} 数字相同，按数字共用（宿主机文件只看数字 GID）。"
  fi

  passwd_tmp=$(mktemp /etc/passwd.XXXXXX)
  group_tmp=$(mktemp /etc/group.XXXXXX)
  if ! awk -F: -v OFS=: -v uid="$BACKUP_UID" -v gid="$BACKUP_GID" \
      '$1 == "backup" { $3 = uid; $4 = gid } { print }' /etc/passwd > "$passwd_tmp"; then
    rm -f "$passwd_tmp" "$group_tmp"
    configuration_error '无法更新容器内 backup passwd 账号。'
  fi
  if ! awk -F: -v OFS=: -v gid="$BACKUP_GID" \
      '$1 == "backup" { $3 = gid } { print }' /etc/group > "$group_tmp"; then
    rm -f "$passwd_tmp" "$group_tmp"
    configuration_error '无法更新容器内 backup group。'
  fi
  chown 0:0 "$passwd_tmp" "$group_tmp"
  chmod 0644 "$passwd_tmp" "$group_tmp"
  mv -f "$passwd_tmp" /etc/passwd
  mv -f "$group_tmp" /etc/group

  for dir in "${BACKUP_DIR:-/backups}" "${RESTORE_UPLOADS_DIR:-/restore-uploads}"; do
    mkdir -p "$dir"
    # 重启时目录已归 BACKUP_UID 且可能为 0700；root 无 DAC_OVERRIDE 无法递归进入，
    # 先用 CHOWN 收回属主再交给配置身份（NAS 禁止 chown 时仍走下方告警）。
    if [ "$(stat -c '%u' "$dir" 2>/dev/null)" != "0" ]; then
      chown -R 0:0 "$dir" 2>/dev/null || true
    fi
    if chown -R "$BACKUP_UID:$BACKUP_GID" "$dir" 2>/dev/null; then
      if [ "$dir" = "${BACKUP_DIR:-/backups}" ] && ! chmod 700 "$dir" 2>/dev/null; then
        echo "[Backup][WARN] 无法设置 ${dir} 的私有目录权限；请检查 NAS 文件夹权限。" >&2
      fi
    else
      echo "[Backup][WARN] 无法将 ${dir} 归属设为 UID/GID ${BACKUP_UID}:${BACKUP_GID}（部分 NAS 禁止容器 chown）；请在 NAS 权限设置中授予该数字身份所需权限。" >&2
    fi
    if ! su-exec "$BACKUP_USER:$BACKUP_USER" test -w "$dir"; then
      configuration_error "目录 ${dir} 对 UID/GID ${BACKUP_UID}:${BACKUP_GID} 不可写；请在 NAS/宿主机授予该身份写入权限后重建 backup 容器。"
    fi
  done

  # Keep HOME root-owned until the private rclone copy is prepared. The reduced
  # capability set intentionally omits DAC_OVERRIDE, so root cannot write into a
  # 0700 directory already owned by BACKUP_UID. On restart (docker stop/start)
  # HOME is already owned by BACKUP_UID, so reclaim it before mkdir/traversal.
  if [ -e "$BACKUP_HOME" ] || [ -L "$BACKUP_HOME" ]; then
    chown -R 0:0 "$BACKUP_HOME" || configuration_error '无法收回 backup HOME 目录所有权。'
  fi
  mkdir -p "${BACKUP_HOME}/.config/rclone" || configuration_error '无法创建 backup 私有 rclone 目录。'
  chown -R 0:0 "$BACKUP_HOME"
  chmod 700 "$BACKUP_HOME" "${BACKUP_HOME}/.config" "${BACKUP_HOME}/.config/rclone"
  rm -f "$RCLONE_COPY"
  if [ -f "$RCLONE_SRC" ] && [ -s "$RCLONE_SRC" ]; then
    if cp "$RCLONE_SRC" "$RCLONE_COPY" 2>/dev/null && \
       chown "$BACKUP_UID:$BACKUP_GID" "$RCLONE_COPY" && chmod 600 "$RCLONE_COPY"; then
      :
    else
      rm -f "$RCLONE_COPY"
      echo '[Backup][WARN] 无法复制或设置 backup/rclone.conf 私有副本；若 .env 中设置了 RCLONE_REMOTE，backup 将拒绝运行。' >&2
    fi
  fi
  chown -R "$BACKUP_UID:$BACKUP_GID" "$BACKUP_HOME"
  chmod 700 "$BACKUP_HOME" "${BACKUP_HOME}/.config" "${BACKUP_HOME}/.config/rclone"
  if [ -n "${RCLONE_REMOTE:-}" ] && ! su-exec "$BACKUP_USER:$BACKUP_USER" test -r "$RCLONE_COPY"; then
    configuration_error '已设置 RCLONE_REMOTE，但 backup 用户无法读取私有 rclone 配置；请检查 backup/rclone.conf 的挂载和权限。'
  fi
  exec su-exec "$BACKUP_USER:$BACKUP_USER" /bin/bash "$0" "$@"
fi

if [ "$(id -u)" != "$BACKUP_UID" ] || [ "$(id -g)" != "$BACKUP_GID" ]; then
  configuration_error "当前进程 UID/GID 与配置 ${BACKUP_UID}:${BACKUP_GID} 不一致。"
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
    # A retry reuses a local set already published for this due period (remote-only retry).
    should_run=2
  fi

  if (( should_run > 0 )); then
    if ! monitor_state_load || ! monitor_mark_attempt "$now_epoch" "$minute_epoch"; then
      echo '[Backup][FATAL] 无法更新漏备监测状态，拒绝运行无监测保护的备份。' >&2
      exit 1
    fi
    period_due="$MONITOR_NEXT_DUE"
    reuse_since=''
    if (( should_run == 2 )); then reuse_since="$period_due"; fi
    if JH_BACKUP_PERIOD_DUE="$period_due" JH_BACKUP_REUSE_SINCE="$reuse_since" /scripts/backup.sh; then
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
