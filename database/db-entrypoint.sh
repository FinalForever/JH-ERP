#!/bin/sh
# v2.1.30：包装 PostgreSQL 官方入口，数据库启动后通过 TCP 一次性核验并补齐角色授权。
# 持久 marker 只作快速路径；只有同时确认数据库元数据版本匹配时才允许跳过授权脚本。
set -eu

log_ts() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
log_err() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2; }

SRC_DIR="${JH_ERP_DB_DIR:-/jh-erp-db}"
: "${POSTGRES_USER:?POSTGRES_USER 必须设置}"
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD 必须设置}"
: "${POSTGRES_DB:?POSTGRES_DB 必须设置}"
: "${ERP_TENANT_LOGIN_SECRET:?ERP_TENANT_LOGIN_SECRET 必须设置}"
: "${ERP_ROLE_SCHEMA_VERSION:?ERP_ROLE_SCHEMA_VERSION 必须设置}"

# v2.1.58：拒绝 .env.example 的占位值，避免用公开已知的口令初始化数据库（不输出变量值）。
reject_placeholder() {
  case "$2" in
    *CHANGE_ME*|*change_me*|*REPLACE_WITH*|*replace_with*)
      log_err "[JH-ERP][ERROR] $1 仍是 .env.example 中的占位值；请先按 INSTALL.md 生成随机值再启动。"
      exit 2 ;;
  esac
}
reject_placeholder POSTGRES_PASSWORD "$POSTGRES_PASSWORD"
reject_placeholder ERP_RUNTIME_PASSWORD "${ERP_RUNTIME_PASSWORD:-}"
reject_placeholder ERP_MIGRATOR_PASSWORD "${ERP_MIGRATOR_PASSWORD:-}"

install -d -m 0755 /usr/local/share/jh-erp
install -m 0755 "$SRC_DIR/apply-application-roles.sh" /usr/local/share/jh-erp/apply-application-roles.sh
install -m 0644 "$SRC_DIR/roles/application-roles.sql" /usr/local/share/jh-erp/application-roles.sql
install -m 0644 "$SRC_DIR/roles/prov-registry.sql" /usr/local/share/jh-erp/prov-registry.sql

# marker 放在卷根目录而不是 PGDATA：PGDATA 里出现 root 0600 文件会让 pg_basebackup 等以 postgres 身份读取整个目录的工具失败。
ROLE_MARKER="${ROLE_SCHEMA_MARKER:-/var/lib/postgresql/.jh-erp-role-schema.marker}"
rm -f "${PGDATA:-/var/lib/postgresql/18/docker}/.jh-erp-role-schema.marker" 2>/dev/null || true
SERVER_PID=''
# 原样转发停止信号：官方镜像 STOPSIGNAL 是 SIGINT（fast shutdown，断开连接并干净落盘）。
# 若把 SIGINT 改成 SIGTERM（smart shutdown），app 连接池不断开时 postgres 会一直等，10 秒后被 SIGKILL，下次启动走崩溃恢复。
stop_server() {
  sig="$1"
  trap - INT TERM HUP
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "-$sig" "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "$SERVER_PID" ]; then wait "$SERVER_PID" 2>/dev/null || true; fi
  exit 0
}
trap 'stop_server INT' INT
trap 'stop_server TERM' TERM
trap 'stop_server HUP' HUP

docker-entrypoint.sh "$@" &
SERVER_PID=$!
log_ts '[JH-ERP] 等待 PostgreSQL 官方实例在 TCP 上就绪…'
while ! pg_isready -h 127.0.0.1 -p "${PGPORT:-5432}" -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    wait "$SERVER_PID" || exit $?
    log_err '[JH-ERP][ERROR] PostgreSQL 官方入口在 TCP 就绪前退出。'
    exit 1
  fi
  sleep 1
done

read_role_schema_version() {
  PGPASSWORD="$POSTGRES_PASSWORD" psql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 \
    -h 127.0.0.1 -p "${PGPORT:-5432}" -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT CASE WHEN to_regclass('jh_erp_meta.role_schema_metadata') IS NULL THEN '' ELSE (xpath('/row/v/text()', query_to_xml('SELECT schema_version AS v FROM jh_erp_meta.role_schema_metadata WHERE id = 1', false, false, '')))[1]::text END" 2>/dev/null || true
}
# marker 内容 = 版本 + 授权输入指纹。改了 .env 里的角色名/口令或替换了授权 SQL，指纹就变，必然重新授权（支持口令轮换）。
INPUT_FINGERPRINT=$( { printf '%s\n' "$POSTGRES_DB" "$POSTGRES_USER" "$POSTGRES_PASSWORD" "${ERP_RUNTIME_USER:-}" "${ERP_RUNTIME_PASSWORD:-}" \
    "${ERP_MIGRATOR_USER:-}" "${ERP_MIGRATOR_PASSWORD:-}" "${ERP_TENANT_LOGIN_SECRET}" "$ERP_ROLE_SCHEMA_VERSION"; \
  cat /usr/local/share/jh-erp/application-roles.sql /usr/local/share/jh-erp/prov-registry.sql /usr/local/share/jh-erp/apply-application-roles.sh; } | sha256sum | cut -d' ' -f1)
EXPECTED_MARKER="${POSTGRES_DB}
${ERP_ROLE_SCHEMA_VERSION}
${INPUT_FINGERPRINT}"
MARKER_CONTENT=''
if [ -r "$ROLE_MARKER" ]; then MARKER_CONTENT=$(cat "$ROLE_MARKER"); fi
ACTUAL_ROLE_SCHEMA_VERSION=$(read_role_schema_version | tr -d '\r\n')

if [ "$MARKER_CONTENT" = "$EXPECTED_MARKER" ] && [ "$ACTUAL_ROLE_SCHEMA_VERSION" = "$ERP_ROLE_SCHEMA_VERSION" ]; then
  log_ts "[JH-ERP] 角色 Schema 元数据版本 ${ACTUAL_ROLE_SCHEMA_VERSION} 与 marker 一致，授权输入未变化，跳过重复授权。"
else
  log_ts "[JH-ERP] 正在为 ${POSTGRES_DB} 配置应用角色并记录版本 ${ERP_ROLE_SCHEMA_VERSION}…"
  if ! JH_ERP_ROLES_SQL=/usr/local/share/jh-erp/application-roles.sql \
       PGHOST=127.0.0.1 PGPORT="${PGPORT:-5432}" \
       sh /usr/local/share/jh-erp/apply-application-roles.sh; then
    log_err '[JH-ERP][ERROR] PostgreSQL 角色授权/版本迁移失败；不写入成功 marker。'
    if kill -0 "$SERVER_PID" 2>/dev/null; then kill -TERM "$SERVER_PID" 2>/dev/null || true; fi
    wait "$SERVER_PID" 2>/dev/null || true
    exit 1
  fi
  MARKER_TMP="${ROLE_MARKER}.tmp.$$"
  umask 077
  printf '%s' "$EXPECTED_MARKER" > "$MARKER_TMP"
  mv -f "$MARKER_TMP" "$ROLE_MARKER"
  log_ts '[JH-ERP] 角色授权成功，版本元数据已提交并写入快速路径 marker。'
fi

wait "$SERVER_PID"
