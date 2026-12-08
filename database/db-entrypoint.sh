#!/bin/sh
# v2.1.28：包装 PostgreSQL 官方入口，数据库启动后通过 TCP 一次性核验并补齐角色授权。
# 持久 marker 只作快速路径；只有同时确认数据库元数据版本匹配时才允许跳过授权脚本。
set -eu

SRC_DIR="${JH_ERP_DB_DIR:-/jh-erp-db}"
: "${POSTGRES_USER:?POSTGRES_USER 必须设置}"
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD 必须设置}"
: "${POSTGRES_DB:?POSTGRES_DB 必须设置}"
: "${ERP_ROLE_SCHEMA_VERSION:?ERP_ROLE_SCHEMA_VERSION 必须设置}"

install -d -m 0755 /usr/local/share/jh-erp
install -m 0755 "$SRC_DIR/apply-application-roles.sh" /usr/local/share/jh-erp/apply-application-roles.sh
install -m 0644 "$SRC_DIR/roles/application-roles.sql" /usr/local/share/jh-erp/application-roles.sql

ROLE_MARKER="${ROLE_SCHEMA_MARKER:-${PGDATA:-/var/lib/postgresql/18/docker}/.jh-erp-role-schema.marker}"
SERVER_PID=''
stop_server() {
  trap - INT TERM HUP
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "$SERVER_PID" ]; then wait "$SERVER_PID" 2>/dev/null || true; fi
  exit 0
}
trap stop_server INT TERM HUP

docker-entrypoint.sh "$@" &
SERVER_PID=$!
echo '[JH-ERP] 等待 PostgreSQL 官方实例在 TCP 上就绪…'
while ! pg_isready -h 127.0.0.1 -p "${PGPORT:-5432}" -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    wait "$SERVER_PID" || exit $?
    echo '[JH-ERP][ERROR] PostgreSQL 官方入口在 TCP 就绪前退出。' >&2
    exit 1
  fi
  sleep 1
done

read_role_schema_version() {
  PGPASSWORD="$POSTGRES_PASSWORD" psql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 \
    -h 127.0.0.1 -p "${PGPORT:-5432}" -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c 'SELECT schema_version::text FROM public.jh_erp_role_schema_metadata WHERE id = 1' 2>/dev/null || true
}
EXPECTED_MARKER="${POSTGRES_DB}
${ERP_ROLE_SCHEMA_VERSION}"
MARKER_CONTENT=''
if [ -r "$ROLE_MARKER" ]; then MARKER_CONTENT=$(cat "$ROLE_MARKER"); fi
ACTUAL_ROLE_SCHEMA_VERSION=$(read_role_schema_version | tr -d '\r\n')

if [ "$MARKER_CONTENT" = "$EXPECTED_MARKER" ] && [ "$ACTUAL_ROLE_SCHEMA_VERSION" = "$ERP_ROLE_SCHEMA_VERSION" ]; then
  echo "[JH-ERP] 角色 Schema 元数据版本 ${ACTUAL_ROLE_SCHEMA_VERSION} 与 marker 一致，跳过重复授权。"
else
  echo "[JH-ERP] 正在为 ${POSTGRES_DB} 配置应用角色并记录版本 ${ERP_ROLE_SCHEMA_VERSION}…"
  if ! JH_ERP_ROLES_SQL=/usr/local/share/jh-erp/application-roles.sql \
       PGHOST=127.0.0.1 PGPORT="${PGPORT:-5432}" \
       sh /usr/local/share/jh-erp/apply-application-roles.sh; then
    echo '[JH-ERP][ERROR] PostgreSQL 角色授权/版本迁移失败；不写入成功 marker。' >&2
    if kill -0 "$SERVER_PID" 2>/dev/null; then kill -TERM "$SERVER_PID" 2>/dev/null || true; fi
    wait "$SERVER_PID" 2>/dev/null || true
    exit 1
  fi
  MARKER_TMP="${ROLE_MARKER}.tmp.$$"
  umask 077
  printf '%s' "$EXPECTED_MARKER" > "$MARKER_TMP"
  mv -f "$MARKER_TMP" "$ROLE_MARKER"
  echo '[JH-ERP] 角色授权成功，版本元数据已提交并写入快速路径 marker。'
fi

wait "$SERVER_PID"
