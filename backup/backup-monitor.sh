#!/bin/bash

BACKUP_MONITOR_GRACE_SECONDS=7200
BACKUP_MONITOR_RETRY_SECONDS=900
BACKUP_MONITOR_STATE="${BACKUP_MONITOR_STATE:-${BACKUP_DIR:-/backups}/.jh-erp-backup-monitor}"

monitor_state_load() {
  [ -f "$BACKUP_MONITOR_STATE" ] || return 1
  local -a state=()
  mapfile -t state < "$BACKUP_MONITOR_STATE" || return 1
  [ "${#state[@]}" -eq 5 ] || return 1
  [[ "${state[0]}" =~ ^[0-9]+$ && "${state[1]}" =~ ^[0-9]+$ && "${state[2]}" =~ ^[0-9]+$ && "${state[3]}" =~ ^[0-9]+$ && "${state[4]}" =~ ^[0-9]+$ ]] || return 1
  MONITOR_NEXT_DUE="${state[0]}"
  MONITOR_LAST_SUCCESS="${state[1]}"
  MONITOR_ALERTED_DUE="${state[2]}"
  MONITOR_LAST_ATTEMPT="${state[3]}"
  MONITOR_LAST_RUN_SLOT="${state[4]}"
}

monitor_state_save() {
  local next_due="$1" last_success="$2" alerted_due="$3" last_attempt="$4" last_run_slot="$5"
  local temp_file="${BACKUP_MONITOR_STATE}.tmp.$$"
  umask 077
  printf '%s\n%s\n%s\n%s\n%s\n' "$next_due" "$last_success" "$alerted_due" "$last_attempt" "$last_run_slot" > "$temp_file" || return 1
  chmod 600 "$temp_file" 2>/dev/null || true
  mv -f "$temp_file" "$BACKUP_MONITOR_STATE"
  MONITOR_NEXT_DUE="$next_due"
  MONITOR_LAST_SUCCESS="$last_success"
  MONITOR_ALERTED_DUE="$alerted_due"
  MONITOR_LAST_ATTEMPT="$last_attempt"
  MONITOR_LAST_RUN_SLOT="$last_run_slot"
}

initialize_backup_monitor() {
  mkdir -p "${BACKUP_DIR:-/backups}" || return 1
  if [ -e "$BACKUP_MONITOR_STATE" ]; then
    monitor_state_load || return 1
    return 0
  fi
  local now next_due
  now=$(date +%s) || return 1
  next_due=$(cron_next_epoch "$BACKUP_CRON" "$now") || return 1
  monitor_state_save "$next_due" 0 0 0 0
}

monitor_set_due() {
  local due="$1"
  monitor_state_save "$due" "$MONITOR_LAST_SUCCESS" 0 "$MONITOR_LAST_ATTEMPT" "$MONITOR_LAST_RUN_SLOT"
}

monitor_mark_attempt() {
  local attempted_at="$1" run_slot="$2"
  monitor_state_save "$MONITOR_NEXT_DUE" "$MONITOR_LAST_SUCCESS" "$MONITOR_ALERTED_DUE" "$attempted_at" "$run_slot"
}

record_backup_success() {
  local now next_due
  now=$(date +%s) || return 1
  next_due=$(cron_next_epoch "$BACKUP_CRON" "$now") || return 1
  monitor_state_save "$next_due" "$now" 0 "$MONITOR_LAST_ATTEMPT" "$MONITOR_LAST_RUN_SLOT"
}

monitor_is_overdue() {
  local now="$1"
  [[ "$now" =~ ^[0-9]+$ && "${MONITOR_NEXT_DUE:-}" =~ ^[0-9]+$ ]] || return 0
  (( now > MONITOR_NEXT_DUE + BACKUP_MONITOR_GRACE_SECONDS ))
}

monitor_log_overdue_once() {
  local now="$1"
  monitor_is_overdue "$now" || return 1
  if [ "$MONITOR_ALERTED_DUE" != "$MONITOR_NEXT_DUE" ]; then
    echo "[Backup][ALERT] 計劃備份到期後已超過 2 小時仍未成功；下次到期時間戳 ${MONITOR_NEXT_DUE}。請檢查備份日誌與存储空间。" >&2
    monitor_state_save "$MONITOR_NEXT_DUE" "$MONITOR_LAST_SUCCESS" "$MONITOR_NEXT_DUE" "$MONITOR_LAST_ATTEMPT" "$MONITOR_LAST_RUN_SLOT" || return 1
  fi
  return 0
}
