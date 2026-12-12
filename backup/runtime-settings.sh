#!/bin/bash

# Load backup policy from the database. Secrets remain exclusively in rclone.conf.
load_backup_runtime_settings() {
  local result
  if ! result=$(psql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 -F $'\t' -c \
    "SELECT COALESCE(backup_retention_days, 30), COALESCE(backup_disk_low_used_percent, 85), COALESCE(backup_cron, '0 3 * * *'), COALESCE(NULLIF(backup_remote, ''), '__NONE__') FROM public.platform_settings WHERE id = 1" 2>/dev/null); then
    return 1
  fi

  if [[ -z "$result" ]]; then
    BACKUP_RETENTION_DAYS=30
    BACKUP_DISK_LOW_USED_PERCENT=85
    BACKUP_CRON='0 3 * * *'
    RCLONE_REMOTE=''
  else
    IFS=$'\t' read -r BACKUP_RETENTION_DAYS BACKUP_DISK_LOW_USED_PERCENT BACKUP_CRON RCLONE_REMOTE <<< "$result"
    [[ "$RCLONE_REMOTE" == '__NONE__' ]] && RCLONE_REMOTE=''
  fi

  [[ "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]] && (( BACKUP_RETENTION_DAYS >= 1 && BACKUP_RETENTION_DAYS <= 3650 )) || return 1
  [[ "$BACKUP_DISK_LOW_USED_PERCENT" =~ ^[0-9]+$ ]] && (( BACKUP_DISK_LOW_USED_PERCENT >= 1 && BACKUP_DISK_LOW_USED_PERCENT <= 99 )) || return 1
  cron_expression_valid "$BACKUP_CRON" || return 1
  [[ "$RCLONE_REMOTE" != *$'\n'* && "$RCLONE_REMOTE" != *$'\r'* ]] || return 1
  export BACKUP_RETENTION_DAYS BACKUP_DISK_LOW_USED_PERCENT BACKUP_CRON RCLONE_REMOTE
}
