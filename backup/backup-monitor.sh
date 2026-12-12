#!/bin/bash

BACKUP_MONITOR_GRACE_SECONDS=7200
BACKUP_MONITOR_RETRY_SECONDS=900
BACKUP_MONITOR_STATE="${BACKUP_MONITOR_STATE:-${BACKUP_DIR:-/backups}/.jh-erp-backup-monitor}"

monitor_cron_fingerprint() {
  printf '%s' "${BACKUP_CRON:-}" | sha256sum | awk '{print $1}'
}

monitor_state_load() {
  [ -f "$BACKUP_MONITOR_STATE" ] || return 1
  local -a state=()
  mapfile -t state < "$BACKUP_MONITOR_STATE" || return 1
  [ "${#state[@]}" -eq 5 ] || [ "${#state[@]}" -eq 7 ] || return 1
  [[ "${state[0]}" =~ ^[0-9]+$ && "${state[1]}" =~ ^[0-9]+$ && "${state[2]}" =~ ^[0-9]+$ && "${state[3]}" =~ ^[0-9]+$ && "${state[4]}" =~ ^[0-9]+$ ]] || return 1
  MONITOR_NEXT_DUE="${state[0]}"
  MONITOR_LAST_SUCCESS="${state[1]}"
  MONITOR_ALERTED_DUE="${state[2]}"
  MONITOR_LAST_ATTEMPT="${state[3]}"
  MONITOR_LAST_RUN_SLOT="${state[4]}"
  if [ "${#state[@]}" -eq 7 ]; then
    [[ "${state[5]}" =~ ^[0-9a-f]{64}$ && "${state[6]}" =~ ^[0-9]+$ ]] || return 1
    MONITOR_CRON_FINGERPRINT="${state[5]}"
    MONITOR_SYNC_ALERTED_DUE="${state[6]}"
  else
    # v2.1.62 and earlier stored five fields. Initialize the new fields on the
    # next state write; an overdue due date is retained so it can still catch up.
    MONITOR_CRON_FINGERPRINT=''
    MONITOR_SYNC_ALERTED_DUE=0
  fi
}

monitor_state_save() {
  local next_due="$1" last_success="$2" alerted_due="$3" last_attempt="$4" last_run_slot="$5"
  local cron_fingerprint="${6:-${MONITOR_CRON_FINGERPRINT:-}}"
  local sync_alerted_due="${7:-${MONITOR_SYNC_ALERTED_DUE:-0}}"
  local temp_file="${BACKUP_MONITOR_STATE}.tmp.$$"
  [[ "$next_due" =~ ^[0-9]+$ && "$last_success" =~ ^[0-9]+$ && "$alerted_due" =~ ^[0-9]+$ && "$last_attempt" =~ ^[0-9]+$ && "$last_run_slot" =~ ^[0-9]+$ && "$sync_alerted_due" =~ ^[0-9]+$ ]] || return 1
  if [[ ! "$cron_fingerprint" =~ ^[0-9a-f]{64}$ ]]; then
    cron_fingerprint=$(monitor_cron_fingerprint) || return 1
  fi
  umask 077
  printf '%s\n%s\n%s\n%s\n%s\n%s\n%s\n' \
    "$next_due" "$last_success" "$alerted_due" "$last_attempt" "$last_run_slot" \
    "$cron_fingerprint" "$sync_alerted_due" > "$temp_file" || return 1
  chmod 600 "$temp_file" 2>/dev/null || true
  mv -f "$temp_file" "$BACKUP_MONITOR_STATE"
  MONITOR_NEXT_DUE="$next_due"
  MONITOR_LAST_SUCCESS="$last_success"
  MONITOR_ALERTED_DUE="$alerted_due"
  MONITOR_LAST_ATTEMPT="$last_attempt"
  MONITOR_LAST_RUN_SLOT="$last_run_slot"
  MONITOR_CRON_FINGERPRINT="$cron_fingerprint"
  MONITOR_SYNC_ALERTED_DUE="$sync_alerted_due"
}

initialize_backup_monitor() {
  mkdir -p "${BACKUP_DIR:-/backups}" || return 1
  local now current_fingerprint next_due alerted_due sync_alerted_due
  now=$(date +%s) || return 1
  current_fingerprint=$(monitor_cron_fingerprint) || return 1
  if [ -e "$BACKUP_MONITOR_STATE" ]; then
    monitor_state_load || return 1
    if [ -z "$MONITOR_CRON_FINGERPRINT" ] || [ "$MONITOR_CRON_FINGERPRINT" != "$current_fingerprint" ]; then
      next_due="$MONITOR_NEXT_DUE"
      alerted_due="$MONITOR_ALERTED_DUE"
      sync_alerted_due="$MONITOR_SYNC_ALERTED_DUE"
      if (( MONITOR_NEXT_DUE > now )); then
        # A future deadline follows the current BACKUP_CRON. Never let a
        # configuration change erase an already-overdue retry deadline.
        next_due=$(cron_next_epoch "$BACKUP_CRON" "$now") || return 1
        if [ "$next_due" != "$MONITOR_NEXT_DUE" ]; then
          alerted_due=0
          sync_alerted_due=0
        fi
      fi
      monitor_state_save "$next_due" "$MONITOR_LAST_SUCCESS" "$alerted_due" \
        "$MONITOR_LAST_ATTEMPT" "$MONITOR_LAST_RUN_SLOT" "$current_fingerprint" "$sync_alerted_due" || return 1
    fi
    return 0
  fi
  next_due=$(cron_next_epoch "$BACKUP_CRON" "$now") || return 1
  monitor_state_save "$next_due" 0 0 0 0 "$current_fingerprint" 0
}

monitor_set_due() {
  local due="$1" sync_alerted_due="$MONITOR_SYNC_ALERTED_DUE"
  if [ "$due" != "$MONITOR_NEXT_DUE" ]; then sync_alerted_due=0; fi
  monitor_state_save "$due" "$MONITOR_LAST_SUCCESS" 0 "$MONITOR_LAST_ATTEMPT" \
    "$MONITOR_LAST_RUN_SLOT" "$MONITOR_CRON_FINGERPRINT" "$sync_alerted_due"
}

monitor_mark_attempt() {
  local attempted_at="$1" run_slot="$2"
  monitor_state_save "$MONITOR_NEXT_DUE" "$MONITOR_LAST_SUCCESS" "$MONITOR_ALERTED_DUE" \
    "$attempted_at" "$run_slot" "$MONITOR_CRON_FINGERPRINT" "$MONITOR_SYNC_ALERTED_DUE"
}

monitor_mark_sync_failure_alerted() {
  local due="$1"
  [[ "$due" =~ ^[0-9]+$ ]] || return 1
  monitor_state_load || return 1
  [ "$MONITOR_NEXT_DUE" = "$due" ] || return 1
  monitor_state_save "$MONITOR_NEXT_DUE" "$MONITOR_LAST_SUCCESS" "$MONITOR_ALERTED_DUE" \
    "$MONITOR_LAST_ATTEMPT" "$MONITOR_LAST_RUN_SLOT" "$MONITOR_CRON_FINGERPRINT" "$due"
}

record_backup_success() {
  local now next_due current_fingerprint
  now=$(date +%s) || return 1
  next_due=$(cron_next_epoch "$BACKUP_CRON" "$now") || return 1
  current_fingerprint=$(monitor_cron_fingerprint) || return 1
  monitor_state_save "$next_due" "$now" 0 "$MONITOR_LAST_ATTEMPT" \
    "$MONITOR_LAST_RUN_SLOT" "$current_fingerprint" 0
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
    echo "[Backup][ALERT] 计划备份到期后超过 2 小时仍未成功；本期到期时间戳 ${MONITOR_NEXT_DUE}。请检查备份日志与存储空间。" >&2
    monitor_state_save "$MONITOR_NEXT_DUE" "$MONITOR_LAST_SUCCESS" "$MONITOR_NEXT_DUE" \
      "$MONITOR_LAST_ATTEMPT" "$MONITOR_LAST_RUN_SLOT" "$MONITOR_CRON_FINGERPRINT" "$MONITOR_SYNC_ALERTED_DUE" || return 1
  fi
  return 0
}
