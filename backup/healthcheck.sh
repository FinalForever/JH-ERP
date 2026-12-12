#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/cron-matcher.sh"
source "${SCRIPT_DIR}/runtime-settings.sh"
source "${SCRIPT_DIR}/backup-monitor.sh"

validate_backup_strategy || exit 1
monitor_state_load || exit 1
now_epoch=$(date +%s)
if monitor_is_overdue "$now_epoch"; then exit 1; fi
exit 0
