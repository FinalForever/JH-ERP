#!/bin/bash
set -euo pipefail
if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo '用法: /scripts/restore.sh /backups/jh_erp_YYYYMMDD_HHMMSS.sql.gz.enc [附件恢复目录]'
  echo '      附件恢复目录默认 ${RESTORE_UPLOADS_DIR:-/restore-uploads}，必须为空目录；恢复后再整体替换到应用的 uploads 目录。'
  exit 1
fi
ENC_FILE="$1"
UPLOADS_ENC="${ENC_FILE%.sql.gz.enc}.uploads.tar.gz.enc"
UPLOADS_DEST="${2:-${RESTORE_UPLOADS_DIR:-/restore-uploads}}"
[ -f "$ENC_FILE" ] || { echo '[Restore][ERROR] 文件不存在'; exit 1; }
[ -n "${BACKUP_ENCRYPTION_KEY:-}" ] || { echo '[Restore][ERROR] 请先设置 BACKUP_ENCRYPTION_KEY'; exit 1; }
[ -n "${PGDATABASE:-}" ] || { echo '[Restore][ERROR] PGDATABASE 未设置'; exit 1; }
MAC_KEY=$(printf 'jh-erp-backup-mac-v1:%s' "$BACKUP_ENCRYPTION_KEY" | sha256sum | awk '{print $1}')
verify() { # 校验密文 HMAC；失败直接退出
  [ -f "$1.mac" ] || { echo "[Restore][ERROR] 缺少认证标签 $1.mac。拒绝恢复旧格式或不完整备份。"; exit 1; }
  local actual expected
  actual=$(openssl dgst -sha256 -mac HMAC -macopt "hexkey:$MAC_KEY" "$1" | awk '{print $NF}')
  expected=$(tr -d '\r\n' < "$1.mac")
  [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]] || { echo "[Restore][ERROR] 认证标签格式无效：$1.mac"; exit 1; }
  if ! printf '%s' "$actual" | cmp -s - <(printf '%s' "$expected"); then echo "[Restore][ERROR] 认证失败：$1 损坏或密钥错误，未执行恢复"; exit 1; fi
}

verify "$ENC_FILE"
HAS_UPLOADS=0
if [ -f "$UPLOADS_ENC" ]; then
  verify "$UPLOADS_ENC"
  HAS_UPLOADS=1
  mkdir -p "$UPLOADS_DEST"
  if [ -n "$(ls -A "$UPLOADS_DEST" 2>/dev/null)" ]; then
    echo "[Restore][ERROR] 附件恢复目录 ${UPLOADS_DEST} 不是空目录；拒绝覆盖。请指定一个空目录。"
    exit 1
  fi
else
  echo "[Restore][WARN] 未找到同一时间戳的附件备份 ${UPLOADS_ENC}（v1.50 之前的备份不含附件）；只恢复数据库"
fi

# 从不把备份合并进已有数据库：即使有事务包裹，重复行或对象也不是安全的覆盖方式。
EXISTING_TABLES=$(psql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE'")
[[ "$EXISTING_TABLES" =~ ^[0-9]+$ ]] || { echo '[Restore][ERROR] 无法确认目标数据库是否为空'; exit 1; }
if [ "$EXISTING_TABLES" -gt 0 ]; then
  echo "[Restore][ERROR] 目标数据库 ${PGDATABASE} 已有 ${EXISTING_TABLES} 张业务表；拒绝合并/覆盖。请在全新空数据库中恢复并验证后再切换。"
  exit 1
fi

echo "[Restore] 认证通过，目标数据库为空；将在单一事务中恢复到 ${PGDATABASE}..."
openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -pass env:BACKUP_ENCRYPTION_KEY -in "$ENC_FILE" | gzip -dc | psql --no-psqlrc -X -v ON_ERROR_STOP=1 --single-transaction
echo '[Restore] 数据库恢复完成'

if [ "$HAS_UPLOADS" = 1 ]; then
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -pass env:BACKUP_ENCRYPTION_KEY -in "$UPLOADS_ENC" | tar -C "$UPLOADS_DEST" --no-same-owner -xzf -
  COUNT=$(find "$UPLOADS_DEST" -type f | wc -l | tr -d ' ')
  echo "[Restore] 附件已解包到 ${UPLOADS_DEST}（${COUNT} 个文件）。停止 app 容器后，用它整体替换宿主机的 ./uploads 目录，再启动 app。"
fi
