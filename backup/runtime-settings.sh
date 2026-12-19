#!/bin/bash

validate_backup_strategy() {
  BACKUP_CONFIG_ERROR=''
  if [[ ! "${BACKUP_RETENTION_DAYS:-}" =~ ^[0-9]{1,4}$ ]]; then
    BACKUP_CONFIG_ERROR='BACKUP_RETENTION_DAYS 必须是 1–3650 的整数。'
    return 1
  fi
  local retention_days=$((10#$BACKUP_RETENTION_DAYS))
  if (( retention_days < 1 || retention_days > 3650 )); then
    BACKUP_CONFIG_ERROR='BACKUP_RETENTION_DAYS 必须是 1–3650 的整数。'
    return 1
  fi
  BACKUP_RETENTION_DAYS="$retention_days"
  if [[ -z "${BACKUP_CRON:-}" ]] || [ "${#BACKUP_CRON}" -gt 128 ] || ! cron_expression_valid "$BACKUP_CRON"; then
    BACKUP_CONFIG_ERROR='BACKUP_CRON 必须是可触发的五段数字 Cron 表达式。'
    return 1
  fi
  if [ -n "${RCLONE_REMOTE:-}" ] && ! valid_rclone_remote "$RCLONE_REMOTE"; then
    BACKUP_CONFIG_ERROR='RCLONE_REMOTE 必须是 remote-name:subdirectory 格式，不能指向远端根目录或路径穿越。'
    return 1
  fi
  export BACKUP_RETENTION_DAYS BACKUP_CRON RCLONE_REMOTE
}

# Only this alert threshold remains database-managed. A database read/validation
# failure falls back to the conservative built-in 85%; it never changes schedule,
# retention, or the remote destination.
load_backup_runtime_settings() {
  local result threshold=85
  if result=$(psql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 -c \
    "SELECT COALESCE(backup_disk_low_used_percent, 85) FROM public.platform_settings WHERE id = 1" 2>/dev/null); then
    if [[ "$result" =~ ^[0-9]{1,2}$ ]]; then
      local parsed=$((10#$result))
      if (( parsed >= 1 && parsed <= 99 )); then
        threshold="$parsed"
      fi
    fi
  fi
  BACKUP_DISK_LOW_USED_PERCENT="$threshold"
  export BACKUP_DISK_LOW_USED_PERCENT
}

valid_rclone_remote() {
  local remote="$1" name path segment
  [[ ${#remote} -le 512 ]] || return 1
  [[ "$remote" =~ ^([A-Za-z0-9][A-Za-z0-9_.-]{0,63}):(.+)$ ]] || return 1
  name="${BASH_REMATCH[1]}"
  path="${BASH_REMATCH[2]}"
  [ -n "$name" ] && [ -n "$path" ] || return 1
  [[ "$path" != /* && "$path" != */ && "$path" != *//* ]] || return 1
  case "$path" in
    *$'\n'*|*$'\r'*|*$'\t'*|*'*'*|*'?'*|*'['*|*']'*|*'{'*|*'}'*|*'!'*|*':'*|*\\*) return 1 ;;
  esac
  local -a segments=()
  IFS='/' read -r -a segments <<< "$path"
  for segment in "${segments[@]}"; do
    [[ "$segment" != '.' && "$segment" != '..' ]] || return 1
  done
  return 0
}
