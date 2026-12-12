#!/bin/bash

cleanup_remote_backups() {
  local config="$1" remote="$2" retention_days="$3"
  local listing name
  listing=$(mktemp "${TMPDIR:-/tmp}/jh-erp-rclone-list.XXXXXX") || return 1
  if ! rclone --config "$config" lsf "$remote" --files-only --max-depth 1 --min-age "${retention_days}d" > "$listing" 2>/dev/null; then
    rm -f "$listing"
    echo '[Backup][ERROR] 无法列出远端备份目录中的过期文件。' >&2
    return 1
  fi

  while IFS= read -r name || [ -n "$name" ]; do
    [ -n "$name" ] || continue
    # lsf is restricted to depth 1; retain a second guard before exact-path deletion.
    [[ "$name" != */* ]] || continue
    [[ "$name" =~ ^jh_erp_[0-9]{8}_[0-9]{6}\.(sql\.gz\.enc|uploads\.tar\.gz\.enc)(\.mac)?$ ]] || continue
    if ! rclone --config "$config" deletefile "${remote%/}/${name}" >/dev/null 2>&1; then
      rm -f "$listing"
      echo '[Backup][ERROR] 删除一个符合命名规则的远端过期备份失败。' >&2
      return 1
    fi
  done < "$listing"
  rm -f "$listing"
  return 0
}
