#!/bin/bash

cron_field_matches() {
  local value="$1" field="$2" min="$3" max="$4" allow_seven="$5"
  [[ "$field" =~ ^[0-9*,/-]+$ ]] || return 1
  local -a parts=()
  IFS=',' read -r -a parts <<< "$field"
  [ "${#parts[@]}" -gt 0 ] || return 1

  local part base step start end candidate selected_max
  for part in "${parts[@]}"; do
    [ -n "$part" ] || return 1
    base="$part"
    step=1
    if [[ "$part" == */* ]]; then
      base="${part%/*}"
      step="${part##*/}"
      [[ "$step" =~ ^[0-9]+$ ]] && [ "$step" -ge 1 ] || return 1
      step=$((10#$step))
    fi

    if [ "$base" = '*' ]; then
      start="$min"
      end="$max"
    elif [[ "$base" =~ ^([0-9]+)-([0-9]+)$ ]]; then
      start="${BASH_REMATCH[1]}"
      end="${BASH_REMATCH[2]}"
    elif [[ "$base" =~ ^[0-9]+$ ]]; then
      start="$base"
      if [[ "$part" == */* ]]; then end="$max"; else end="$base"; fi
    else
      return 1
    fi

    selected_max="$max"
    [ "$allow_seven" = 'yes' ] && selected_max=7
    [[ "$start" =~ ^[0-9]+$ && "$end" =~ ^[0-9]+$ ]] || return 1
    start=$((10#$start))
    end=$((10#$end))
    [ "$start" -ge "$min" ] && [ "$start" -le "$selected_max" ] || return 1
    [ "$end" -ge "$min" ] && [ "$end" -le "$selected_max" ] && [ "$start" -le "$end" ] || return 1

    for ((candidate = start; candidate <= end; candidate += step)); do
      if [ "$allow_seven" = 'yes' ] && [ "$candidate" -eq 7 ]; then
        [ "$value" -eq 0 ] && return 0
      elif [ "$candidate" -eq "$value" ]; then
        return 0
      fi
    done
  done
  return 1
}

cron_matches_fields() {
  local expression="$1" minute="$2" hour="$3" day_of_month="$4" month="$5" day_of_week="$6"
  local field_minute field_hour field_dom field_month field_dow extra
  read -r field_minute field_hour field_dom field_month field_dow extra <<< "$expression"
  [ -n "$field_minute" ] && [ -n "$field_hour" ] && [ -n "$field_dom" ] && [ -n "$field_month" ] && [ -n "$field_dow" ] && [ -z "${extra:-}" ] || return 2

  cron_field_matches "$minute" "$field_minute" 0 59 no || return 1
  cron_field_matches "$hour" "$field_hour" 0 23 no || return 1
  cron_field_matches "$month" "$field_month" 1 12 no || return 1
  local dom_matches=1 dow_matches=1
  cron_field_matches "$day_of_month" "$field_dom" 1 31 no && dom_matches=0
  cron_field_matches "$day_of_week" "$field_dow" 0 6 yes && dow_matches=0

  if [ "$field_dom" = '*' ] && [ "$field_dow" = '*' ]; then return 0; fi
  if [ "$field_dom" = '*' ]; then [ "$dow_matches" -eq 0 ]; return $?; fi
  if [ "$field_dow" = '*' ]; then [ "$dom_matches" -eq 0 ]; return $?; fi
  [ "$dom_matches" -eq 0 ] || [ "$dow_matches" -eq 0 ]
}

cron_matches_at() {
  local expression="$1" instant="$2" parts
  parts=$(date -d "$instant" '+%M %H %d %m %w' 2>/dev/null) || return 2
  local minute hour day_of_month month day_of_week
  read -r minute hour day_of_month month day_of_week <<< "$parts"
  cron_matches_fields "$expression" "$((10#$minute))" "$((10#$hour))" "$((10#$day_of_month))" "$((10#$month))" "$((10#$day_of_week))"
}

cron_matches_now() {
  local parts
  parts=$(date '+%M %H %d %m %w') || return 2
  local minute hour day_of_month month day_of_week
  read -r minute hour day_of_month month day_of_week <<< "$parts"
  cron_matches_fields "$1" "$((10#$minute))" "$((10#$hour))" "$((10#$day_of_month))" "$((10#$month))" "$((10#$day_of_week))"
}

cron_expression_valid() {
  local expression="$1" minute hour day_of_month month day_of_week extra
  read -r minute hour day_of_month month day_of_week extra <<< "$expression"
  [ -n "$minute" ] && [ -n "$hour" ] && [ -n "$day_of_month" ] && [ -n "$month" ] && [ -n "$day_of_week" ] && [ -z "${extra:-}" ] || return 1
  local field min max allow candidate matched
  for spec in "$minute:0:59:no" "$hour:0:23:no" "$day_of_month:1:31:no" "$month:1:12:no" "$day_of_week:0:6:yes"; do
    IFS=: read -r field min max allow <<< "$spec"
    matched=0
    for ((candidate = min; candidate <= max; candidate += 1)); do
      if cron_field_matches "$candidate" "$field" "$min" "$max" "$allow"; then matched=1; break; fi
    done
    [ "$matched" -eq 1 ] || return 1
  done
  return 0
}
