#!/bin/bash
set -euo pipefail
if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo '用法: /scripts/restore.sh /backups/jh_erp_YYYYMMDD_HHMMSS.sql.gz.enc [附件恢复目录]'
  echo '      附件恢复目录默认 ${RESTORE_UPLOADS_DIR:-/restore-uploads}，必须为空目录；附件先在其内暂存并验证，通过后才恢复数据库。'
  exit 1
fi
ENC_FILE="$1"
UPLOADS_ENC="${ENC_FILE%.sql.gz.enc}.uploads.tar.gz.enc"
UPLOADS_DEST="${2:-${RESTORE_UPLOADS_DIR:-/restore-uploads}}"
UPLOADS_STAGE=''
DB_RESTORED=0
cleanup() {
  if [ -n "$UPLOADS_STAGE" ] && [ -d "$UPLOADS_STAGE" ]; then
    if [ "$DB_RESTORED" -eq 0 ]; then
      rm -rf -- "$UPLOADS_STAGE" || true
    else
      echo "[Restore][WARN] 数据库已恢复，但附件发布未完成；附件暂存保留于 ${UPLOADS_STAGE}，请停止 app 并人工完成附件替换。" >&2
    fi
  fi
}
trap cleanup EXIT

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
  UPLOADS_STAGE=$(mktemp -d "${UPLOADS_DEST%/}/.jh-erp-restore.XXXXXX")
  echo '[Restore] 正在解密并预检附件归档；此阶段尚未修改数据库...'
  if ! openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -pass env:BACKUP_ENCRYPTION_KEY -in "$UPLOADS_ENC" | tar -C "$UPLOADS_STAGE" --no-same-owner -xzf -; then
    echo '[Restore][ERROR] 附件备份解密或解包失败；数据库尚未修改。' >&2
    exit 1
  fi
  COUNT=$(find "$UPLOADS_STAGE" -type f | wc -l | tr -d ' ')
  echo "[Restore] 附件归档预检通过，已暂存 ${COUNT} 个文件；数据库尚未修改。"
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
DB_RESTORED=1

# v2.1.25（N7）：备份用 pg_dump --no-owner --no-acl 生成，恢复出的对象归 bootstrap 账号所有，
# 应用运行账号（erp_runtime）此时没有任何权限。这里自动重跑与 db-roles 相同的幂等角色授权脚本，
# 恢复完成即可直接启动 app，无需手工步骤。设置 RESTORE_SKIP_ROLE_GRANTS=1 可跳过（例如恢复到只做核对的离线库）。
apply_role_grants() {
  local role_script="${JH_ERP_ROLE_SCRIPT:-/jh-erp-db/init/10-application-roles.sh}"
  local role_sql="${JH_ERP_ROLES_SQL:-/jh-erp-db/roles/application-roles.sql}"
  if [ "${RESTORE_SKIP_ROLE_GRANTS:-0}" = 1 ]; then
    echo '[Restore][WARN] 已按 RESTORE_SKIP_ROLE_GRANTS=1 跳过角色授权；启动 app 前必须对该库运行 db-roles（docker compose run --rm db-roles）。'
    return 0
  fi
  if [ ! -r "$role_script" ] || [ ! -r "$role_sql" ] || [ -z "${ERP_RUNTIME_USER:-}" ] || [ -z "${ERP_MIGRATOR_USER:-}" ]; then
    echo '[Restore][ERROR] 数据库已恢复，但无法自动配置应用角色授权：备份容器缺少 /jh-erp-db 挂载或 ERP_RUNTIME_*/ERP_MIGRATOR_* 环境变量。' >&2
    echo '[Restore][ERROR] 启动 app 前请对恢复库运行：docker compose run --rm db-roles（纯 Docker 见 INSTALL 第五节第 4 步，POSTGRES_DB 指向恢复库）。' >&2
    return 1
  fi
  echo "[Restore] 正在为 ${PGDATABASE} 配置应用角色与对象权限（runtime/migrator）..."
  if ! POSTGRES_USER="${PGUSER:-}" POSTGRES_PASSWORD="${PGPASSWORD:-}" POSTGRES_DB="$PGDATABASE" \
       LEGACY_DATABASE_USER="${LEGACY_DATABASE_USER:-${PGUSER:-}}" JH_ERP_ROLES_SQL="$role_sql" \
       sh "$role_script"; then
    echo '[Restore][ERROR] 数据库已恢复，但角色授权失败；请检查上方错误后运行 docker compose run --rm db-roles，再启动 app。' >&2
    return 1
  fi
  echo '[Restore] 应用角色授权已完成，恢复库可直接供 app 使用。'
}
ROLE_GRANTS_OK=1
apply_role_grants || ROLE_GRANTS_OK=0

if [ "$HAS_UPLOADS" = 1 ]; then
  shopt -s dotglob nullglob
  STAGED_ITEMS=("$UPLOADS_STAGE"/*)
  shopt -u dotglob nullglob
  for ITEM in "${STAGED_ITEMS[@]}"; do
    mv -- "$ITEM" "$UPLOADS_DEST/"
  done
  rmdir "$UPLOADS_STAGE"
  UPLOADS_STAGE=''
  COUNT=$(find "$UPLOADS_DEST" -type f | wc -l | tr -d ' ')
  echo "[Restore] 附件已验证并恢复到 ${UPLOADS_DEST}（${COUNT} 个文件）。停止 app 容器后，用它整体替换宿主机的 ./uploads 目录，再启动 app。"
fi

if [ "$ROLE_GRANTS_OK" != 1 ]; then
  exit 3
fi
echo '[Restore] 全部完成。'
