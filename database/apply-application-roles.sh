#!/bin/sh
set -eu

log_ts() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
log_err() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2; }

: "${POSTGRES_USER:?POSTGRES_USER 必须是 PostgreSQL 管理账号}"
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD 必须设置}"
: "${POSTGRES_DB:?POSTGRES_DB 必须设置}"
: "${ERP_RUNTIME_USER:?ERP_RUNTIME_USER 必须设置}"
: "${ERP_RUNTIME_PASSWORD:?ERP_RUNTIME_PASSWORD 必须设置}"
: "${ERP_MIGRATOR_USER:?ERP_MIGRATOR_USER 必须设置}"
: "${ERP_MIGRATOR_PASSWORD:?ERP_MIGRATOR_PASSWORD 必须设置}"
: "${ERP_TENANT_LOGIN_SECRET:?ERP_TENANT_LOGIN_SECRET 必须设置}"
: "${ERP_ROLE_SCHEMA_VERSION:?ERP_ROLE_SCHEMA_VERSION 必须设置}"
case "$ERP_ROLE_SCHEMA_VERSION" in
  ''|*[!0-9]*|0) log_err '[JH-ERP][ERROR] ERP_ROLE_SCHEMA_VERSION 必须是正整数。'; exit 2 ;;
esac


validate_role_name() {
  case "$1" in
    ''|[0-9]*|*[!a-zA-Z0-9_]*) log_err '[JH-ERP][ERROR] 数据库角色名只能含字母、数字和下划线，且不能以数字开头。'; exit 2 ;;
  esac
  if [ "${#1}" -gt 63 ]; then
    log_err '[JH-ERP][ERROR] 数据库角色名不得超过 63 个字符。'
    exit 2
  fi
}
validate_role_name "$ERP_RUNTIME_USER"
validate_role_name "$ERP_MIGRATOR_USER"
if [ "$ERP_RUNTIME_USER" = "$ERP_MIGRATOR_USER" ] ||
   [ "$ERP_RUNTIME_USER" = "$POSTGRES_USER" ] ||
   [ "$ERP_MIGRATOR_USER" = "$POSTGRES_USER" ]; then
  log_err '[JH-ERP][ERROR] runtime、migrator 与 bootstrap 角色必须互不相同。'
  exit 2
fi
if [ "${#ERP_RUNTIME_PASSWORD}" -lt 32 ] || [ "${#ERP_MIGRATOR_PASSWORD}" -lt 32 ] ||
   [ "$ERP_RUNTIME_PASSWORD" = "$ERP_MIGRATOR_PASSWORD" ] ||
   [ "$ERP_RUNTIME_PASSWORD" = "$POSTGRES_PASSWORD" ] ||
   [ "$ERP_MIGRATOR_PASSWORD" = "$POSTGRES_PASSWORD" ]; then
  log_err '[JH-ERP][ERROR] runtime、migrator 与 bootstrap 口令必须是互不相同的至少 32 字符随机值。'
  exit 2
fi
# v2.1.58：拒绝 .env.example 的占位值（恢复/纯 Docker 授权路径同样适用）。
for jh_placeholder_check in "$POSTGRES_PASSWORD" "$ERP_RUNTIME_PASSWORD" "$ERP_MIGRATOR_PASSWORD"; do
  case "$jh_placeholder_check" in
    *CHANGE_ME*|*change_me*|*REPLACE_WITH*|*replace_with*)
      log_err '[JH-ERP][ERROR] 数据库口令仍是 .env.example 中的占位值；请先按 INSTALL.md 生成随机值。'
      exit 2 ;;
  esac
done
unset jh_placeholder_check
case "$ERP_TENANT_LOGIN_SECRET" in
  *[!a-fA-F0-9]*|'') log_err '[JH-ERP][ERROR] ERP_TENANT_LOGIN_SECRET 必须是 64 位随机十六进制值。'; exit 2 ;;
esac
if [ "${#ERP_TENANT_LOGIN_SECRET}" -ne 64 ]; then
  log_err '[JH-ERP][ERROR] ERP_TENANT_LOGIN_SECRET 必须是 64 位随机十六进制值。'
  exit 2
fi

# 角色 SQL 位于只读 database 挂载目录；数据库容器入口也会复制为固定权限供本脚本使用。
# 查找顺序：JH_ERP_ROLES_SQL → /usr/local/share 中的固定副本 → 与本脚本同目录的 roles/。
ROLES_SQL="${JH_ERP_ROLES_SQL:-}"
if [ -z "$ROLES_SQL" ]; then
  for candidate in /usr/local/share/jh-erp/application-roles.sql "$(dirname "$0")/roles/application-roles.sql" /jh-erp-db/roles/application-roles.sql; do
    if [ -r "$candidate" ]; then
      ROLES_SQL="$candidate"
      break
    fi
  done
fi
if [ -z "$ROLES_SQL" ] || [ ! -r "$ROLES_SQL" ]; then
  log_err '[JH-ERP][ERROR] 找不到可读的 application-roles.sql；请挂载项目的 database 目录或设置 JH_ERP_ROLES_SQL。'
  exit 2
fi

# Password is passed to psql only through its environment; never a process argument or log field.
export PGPASSWORD="$POSTGRES_PASSWORD"
export PGOPTIONS="${PGOPTIONS:+$PGOPTIONS }-c jh_erp.tenant_login_secret=$ERP_TENANT_LOGIN_SECRET"
if [ -n "${PGHOST:-}" ]; then
  psql -X -q --single-transaction -v ON_ERROR_STOP=1 -h "$PGHOST" -p "${PGPORT:-5432}" -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -f "$ROLES_SQL"
else
  psql -X -q --single-transaction -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -f "$ROLES_SQL"
fi
unset PGPASSWORD
unset PGOPTIONS
log_ts "[JH-ERP] 应用数据库角色和 Schema 权限已配置，角色 Schema 版本 ${ERP_ROLE_SCHEMA_VERSION}。"
