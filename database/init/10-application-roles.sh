#!/bin/sh
set -eu

: "${POSTGRES_USER:?POSTGRES_USER 必须是 PostgreSQL 管理账号}"
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD 必须设置}"
: "${POSTGRES_DB:?POSTGRES_DB 必须设置}"
: "${ERP_RUNTIME_USER:?ERP_RUNTIME_USER 必须设置}"
: "${ERP_RUNTIME_PASSWORD:?ERP_RUNTIME_PASSWORD 必须设置}"
: "${ERP_MIGRATOR_USER:?ERP_MIGRATOR_USER 必须设置}"
: "${ERP_MIGRATOR_PASSWORD:?ERP_MIGRATOR_PASSWORD 必须设置}"

LEGACY_DATABASE_USER="${LEGACY_DATABASE_USER:-$POSTGRES_USER}"
export LEGACY_DATABASE_USER

validate_role_name() {
  case "$1" in
    ''|[0-9]*|*[!a-zA-Z0-9_]*) echo '[JH-ERP][ERROR] 数据库角色名只能含字母、数字和下划线，且不能以数字开头。' >&2; exit 2 ;;
  esac
  if [ "${#1}" -gt 63 ]; then
    echo '[JH-ERP][ERROR] 数据库角色名不得超过 63 个字符。' >&2
    exit 2
  fi
}
validate_role_name "$ERP_RUNTIME_USER"
validate_role_name "$ERP_MIGRATOR_USER"
validate_role_name "$LEGACY_DATABASE_USER"
if [ "$ERP_RUNTIME_USER" = "$ERP_MIGRATOR_USER" ] ||
   [ "$ERP_RUNTIME_USER" = "$POSTGRES_USER" ] ||
   [ "$ERP_MIGRATOR_USER" = "$POSTGRES_USER" ] ||
   [ "$ERP_RUNTIME_USER" = "$LEGACY_DATABASE_USER" ] ||
   [ "$ERP_MIGRATOR_USER" = "$LEGACY_DATABASE_USER" ]; then
  echo '[JH-ERP][ERROR] runtime、migrator、bootstrap 与 legacy 角色必须互不相同。' >&2
  exit 2
fi
if [ "${#ERP_RUNTIME_PASSWORD}" -lt 32 ] || [ "${#ERP_MIGRATOR_PASSWORD}" -lt 32 ] ||
   [ "$ERP_RUNTIME_PASSWORD" = "$ERP_MIGRATOR_PASSWORD" ] ||
   [ "$ERP_RUNTIME_PASSWORD" = "$POSTGRES_PASSWORD" ] ||
   [ "$ERP_MIGRATOR_PASSWORD" = "$POSTGRES_PASSWORD" ]; then
  echo '[JH-ERP][ERROR] runtime、migrator 与 bootstrap 口令必须是互不相同的至少 32 字符随机值。' >&2
  exit 2
fi

# v2.1.25（N2）：SQL 不再放在 initdb.d 里（避免被官方入口再执行一次），由本脚本显式读取。
# 查找顺序：JH_ERP_ROLES_SQL → 数据库容器入口复制的 /usr/local/share/jh-erp/application-roles.sql
#           → 与本脚本同仓库的 ../roles/application-roles.sql（db-roles / backup 容器挂载 ./database 时）
ROLES_SQL="${JH_ERP_ROLES_SQL:-}"
if [ -z "$ROLES_SQL" ]; then
  for candidate in /usr/local/share/jh-erp/application-roles.sql "$(dirname "$0")/../roles/application-roles.sql" /jh-erp-db/roles/application-roles.sql; do
    if [ -r "$candidate" ]; then
      ROLES_SQL="$candidate"
      break
    fi
  done
fi
if [ -z "$ROLES_SQL" ] || [ ! -r "$ROLES_SQL" ]; then
  echo '[JH-ERP][ERROR] 找不到可读的 application-roles.sql；请挂载项目的 database 目录或设置 JH_ERP_ROLES_SQL。' >&2
  exit 2
fi

# Password is passed to psql only through its environment; never a process argument or log field.
export PGPASSWORD="$POSTGRES_PASSWORD"
if [ -n "${PGHOST:-}" ]; then
  psql -X -q --single-transaction -v ON_ERROR_STOP=1 -h "$PGHOST" -p "${PGPORT:-5432}" -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -f "$ROLES_SQL"
else
  psql -X -q --single-transaction -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -f "$ROLES_SQL"
fi
unset PGPASSWORD
echo '[JH-ERP] 应用数据库角色和 Schema 权限已配置。'
