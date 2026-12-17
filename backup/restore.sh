#!/bin/bash
set -euo pipefail

# backup 容器按 BACKUP_UID/BACKUP_GID 运行（默认 1011:1011）。root 用 docker exec 执行本脚本时，先降权为容器内 backup 用户。
if [ "$(id -u)" = "0" ] && command -v su-exec >/dev/null 2>&1 && id backup >/dev/null 2>&1; then
  exec su-exec backup:backup "$0" "$@"
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
HMAC_HELPER="${SCRIPT_DIR}/hmac-sha256.py"


# 只修复目标 PGDATABASE 的应用角色/授权；此分支不校验、不读取备份，也不运行 restore。
if [ "${RESTORE_GRANTS_ONLY:-0}" = "1" ]; then
  : "${PGDATABASE:? [Restore][ERROR] PGDATABASE 未设置；请先指定要修复的数据库。}"
  BOOTSTRAP_USER="${PGUSER:-${POSTGRES_USER:-}}"
  BOOTSTRAP_PASSWORD="${PGPASSWORD:-${POSTGRES_PASSWORD:-}}"
  ROLE_SCRIPT="${JH_ERP_ROLE_SCRIPT:-/run/jh-erp-db/apply-application-roles.sh}"
  ROLE_SQL="${JH_ERP_ROLES_SQL:-/run/jh-erp-db/roles/application-roles.sql}"
  if [ -z "$BOOTSTRAP_USER" ] || [ -z "$BOOTSTRAP_PASSWORD" ] ||
     [ -z "${ERP_RUNTIME_USER:-}" ] || [ -z "${ERP_RUNTIME_PASSWORD:-}" ] ||
     [ -z "${ERP_MIGRATOR_USER:-}" ] || [ -z "${ERP_MIGRATOR_PASSWORD:-}" ] ||
     [ -z "${ERP_TENANT_LOGIN_SECRET:-}" ] ||
     [ -z "${ERP_ROLE_SCHEMA_VERSION:-}" ] || [ ! -r "$ROLE_SCRIPT" ] || [ ! -r "$ROLE_SQL" ]; then
    echo '[Restore][ERROR] grants-only 模式缺少 PostgreSQL/角色配置或只读授权脚本；未读取备份、未执行 restore。' >&2
    echo '[Restore][RECOVERY] 请确认 backup 容器已在启动时准备 /run/jh-erp-db 私有角色 SQL 副本，并设置 ERP_RUNTIME_*、ERP_MIGRATOR_*、ERP_TENANT_LOGIN_SECRET、ERP_ROLE_SCHEMA_VERSION。' >&2
    exit 2
  fi
  echo "[Restore] grants-only：仅为目标数据库 ${PGDATABASE} 重做角色授权与版本元数据；不会读取备份或执行 restore。"
  if ! POSTGRES_USER="$BOOTSTRAP_USER" POSTGRES_PASSWORD="$BOOTSTRAP_PASSWORD" POSTGRES_DB="$PGDATABASE" \
       ERP_TENANT_LOGIN_SECRET="$ERP_TENANT_LOGIN_SECRET" \
       JH_ERP_ROLES_SQL="$ROLE_SQL" PGHOST="${PGHOST:-}" PGPORT="${PGPORT:-5432}" \
       sh "$ROLE_SCRIPT"; then
    echo "[Restore][ERROR] 目标数据库 ${PGDATABASE} 的 grants-only 修复失败；数据库未执行 restore。" >&2
    echo '[Restore][RECOVERY] 检查上方错误后，在 backup 容器终端执行：PGDATABASE=<目标库> RESTORE_GRANTS_ONLY=1 /scripts/restore.sh' >&2
    exit 1
  fi
  echo "[Restore] grants-only 完成：${PGDATABASE} 的角色授权与版本元数据已更新；数据库内容未恢复或覆盖。"
  exit 0
fi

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
verify() { # 校验密文 HMAC；失败直接退出（密钥由 helper 从环境变量读取，不进 argv）
  [ -f "$1.mac" ] || { echo "[Restore][ERROR] 缺少认证标签 $1.mac。拒绝恢复旧格式或不完整备份。"; exit 1; }
  local actual expected
  actual=$(python3 "$HMAC_HELPER" backup-mac "$1") || { echo "[Restore][ERROR] 无法计算备份认证标签：$1"; exit 1; }
  expected=$(tr -d '\r\n' < "$1.mac")
  [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]] || { echo "[Restore][ERROR] 认证标签格式无效：$1.mac"; exit 1; }
  expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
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
EXISTING_TABLES=$(psql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema', 'jh_erp_meta', 'jh_erp_prov') AND table_type = 'BASE TABLE'")
[[ "$EXISTING_TABLES" =~ ^[0-9]+$ ]] || { echo '[Restore][ERROR] 无法确认目标数据库是否为空'; exit 1; }
if [ "$EXISTING_TABLES" -gt 0 ]; then
  echo "[Restore][ERROR] 目标数据库 ${PGDATABASE} 已有 ${EXISTING_TABLES} 张业务表；拒绝合并/覆盖。请在全新空数据库中恢复并验证后再切换。"
  exit 1
fi

echo "[Restore] 认证通过，目标数据库为空；将在单一事务中恢复到 ${PGDATABASE}..."
openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -pass env:BACKUP_ENCRYPTION_KEY -in "$ENC_FILE" | gzip -dc | psql --no-psqlrc -X -v ON_ERROR_STOP=1 --single-transaction
echo '[Restore] 数据库恢复完成'
DB_RESTORED=1

# pg_dump --no-owner --no-acl 恢复出的对象归 bootstrap 账号所有；在同一事务授权迁移角色，
# 并把角色 Schema 版本记录到恢复目标库。RESTORE_SKIP_ROLE_GRANTS=1 仅用于离线核对库。
apply_role_grants() {
  local role_script="${JH_ERP_ROLE_SCRIPT:-/run/jh-erp-db/apply-application-roles.sh}"
  local role_sql="${JH_ERP_ROLES_SQL:-/run/jh-erp-db/roles/application-roles.sql}"
  if [ "${RESTORE_SKIP_ROLE_GRANTS:-0}" = 1 ]; then
    echo '[Restore][WARN] 已按 RESTORE_SKIP_ROLE_GRANTS=1 跳过角色授权；启动 app 前，在 backup 容器终端执行：PGDATABASE=<目标库> RESTORE_GRANTS_ONLY=1 /scripts/restore.sh'
    return 0
  fi
  if [ ! -r "$role_script" ] || [ ! -r "$role_sql" ] || [ -z "${ERP_RUNTIME_USER:-}" ] || [ -z "${ERP_MIGRATOR_USER:-}" ] || [ -z "${ERP_TENANT_LOGIN_SECRET:-}" ] || [ -z "${ERP_ROLE_SCHEMA_VERSION:-}" ]; then
    echo '[Restore][ERROR] 数据库已恢复，但无法自动配置应用角色授权：backup 容器缺少 /run/jh-erp-db 私有 SQL 副本或角色/版本环境变量。' >&2
    echo '[Restore][RECOVERY] 修复挂载/环境变量后，在 backup 容器终端执行：PGDATABASE=<目标库> RESTORE_GRANTS_ONLY=1 /scripts/restore.sh' >&2
    return 1
  fi
  echo "[Restore] 正在为 ${PGDATABASE} 配置应用角色、对象权限和版本元数据..."
  if ! POSTGRES_USER="${PGUSER:-}" POSTGRES_PASSWORD="${PGPASSWORD:-}" POSTGRES_DB="$PGDATABASE" \
       ERP_ROLE_SCHEMA_VERSION="$ERP_ROLE_SCHEMA_VERSION" \
       ERP_TENANT_LOGIN_SECRET="$ERP_TENANT_LOGIN_SECRET" \
       JH_ERP_ROLES_SQL="$role_sql" PGHOST="${PGHOST:-}" PGPORT="${PGPORT:-5432}" \
       sh "$role_script"; then
    echo "[Restore][ERROR] 数据库 ${PGDATABASE} 已恢复，但角色授权/版本更新失败；在 backup 容器终端检查后执行：PGDATABASE=${PGDATABASE} RESTORE_GRANTS_ONLY=1 /scripts/restore.sh" >&2
    return 1
  fi
  echo "[Restore] ${PGDATABASE} 的角色授权与版本元数据已完成。"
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
