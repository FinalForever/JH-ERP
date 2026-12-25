#!/bin/sh
set -e

log_ts() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
log_err() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2; }

# v2.1.30：同一镜像的两种角色。provisioner = 内部数据库结构服务（唯一持有迁移账号口令，不对外）；默认 = 应用。
SERVICE_MODE="${ERP_SERVICE_MODE:-app}"
if [ "$SERVICE_MODE" = "provisioner" ] && [ "$(id -u)" = "0" ]; then
  exec su-exec nextjs:nodejs "$0" "$@"
fi

# v1.51.2 / v2.2.68：root 身份启动时，按需修正附件与备份目录归属，再降权为 nextjs 重新执行本脚本
if [ "$(id -u)" = "0" ]; then
  APP_OWNER="$(id -u nextjs 2>/dev/null || echo 1001):$(id -g nextjs 2>/dev/null || echo 1001)"
  UPLOAD_PATH="${UPLOAD_DIR:-/app/uploads}"
  mkdir -p "$UPLOAD_PATH"
  if [ "${ERP_FORCE_CHOWN:-0}" = "1" ] || [ "$(stat -c '%u:%g' "$UPLOAD_PATH" 2>/dev/null || true)" != "$APP_OWNER" ]; then
    if ! chown -R nextjs:nodejs "$UPLOAD_PATH" 2>/dev/null; then
      log_ts "[ERP][WARN] 无法修改 ${UPLOAD_PATH} 的归属（如 NAS 共享目录禁止 chown），请在宿主机执行：chown -R 1001:1001 ./uploads"
    fi
  fi
  # v1.52：账套全量备份目录（只有超级管理员能通过界面访问）
  TENANT_BACKUP_PATH="${TENANT_BACKUP_DIR:-/app/tenant-backups}"
  mkdir -p "$TENANT_BACKUP_PATH"
  chmod 700 "$TENANT_BACKUP_PATH" 2>/dev/null || true
  if [ "${ERP_FORCE_CHOWN:-0}" = "1" ] || [ "$(stat -c '%u:%g' "$TENANT_BACKUP_PATH" 2>/dev/null || true)" != "$APP_OWNER" ]; then
    if ! chown -R nextjs:nodejs "$TENANT_BACKUP_PATH" 2>/dev/null; then
      log_ts "[ERP][WARN] 无法修改 ${TENANT_BACKUP_PATH} 的归属（如 NAS 共享目录禁止 chown），请在宿主机执行：chown -R 1001:1001 ./tenant-backups"
    fi
  fi
  exec su-exec nextjs:nodejs "$0" "$@"
fi

if [ "$SERVICE_MODE" != "provisioner" ]; then
# 附件目录必须可写，否则上传会失败；启动时就给出明确提示
UPLOAD_PATH="${UPLOAD_DIR:-/app/uploads}"
if ! ( mkdir -p "$UPLOAD_PATH" && touch "$UPLOAD_PATH/.write-test" && rm -f "$UPLOAD_PATH/.write-test" ) 2>/dev/null; then
  log_ts "[ERP][ERROR] 附件目录 ${UPLOAD_PATH} 不可写：图片、印章、PDF 附件都无法上传。请在宿主机执行：chown -R 1001:1001 ./uploads"
  exit 1
fi

TENANT_BACKUP_PATH="${TENANT_BACKUP_DIR:-/app/tenant-backups}"
if ! ( mkdir -p "$TENANT_BACKUP_PATH" && touch "$TENANT_BACKUP_PATH/.write-test" && rm -f "$TENANT_BACKUP_PATH/.write-test" ) 2>/dev/null; then
  log_ts "[ERP][ERROR] 账套备份目录 ${TENANT_BACKUP_PATH} 不可写：账套定时备份、初始化前自动备份都会失败（初始化会被拒绝）。请在宿主机执行：chown -R 1001:1001 ./tenant-backups"
  exit 1
fi
fi

# v2.2.73：为后续所有 Node 启动/迁移/服务子进程统一注入逐行时间戳预加载模块（可通过 JH_LOG_TIMESTAMPS=0 关闭）
if [ "${JH_LOG_TIMESTAMPS:-1}" != "0" ] && [ -f ./peer-stamp.cjs ]; then
  case " ${NODE_OPTIONS:-} " in
    *"peer-stamp.cjs"*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }-r ${PWD}/peer-stamp.cjs" ;;
  esac
fi

# v2.1.25（N4/N5）：生产环境在任何数据库操作之前校验 JWT_SECRET；不合规直接以 1 退出（容器显示 Exited(1)），
# 不再出现“进程在跑、所有请求 500”。规则与应用内 src/lib/jwt-secret-config.ts 一致。
if [ "${NODE_ENV:-production}" = "production" ]; then
  if ! node ./check-jwt-secret.mjs; then
    exit 1
  fi
fi

# Prefer distinct runtime and migrator credentials; URL objects encode userinfo without placing secrets in arguments or logs.
make_database_url() {
  JH_LOG_TIMESTAMPS=0 DB_URL_USER="$1" DB_URL_PASSWORD="$2" DB_URL_HOST="${POSTGRES_HOST:-db}" \
  DB_URL_PORT="${POSTGRES_PORT:-5432}" DB_URL_NAME="${POSTGRES_DB:-jh_erp}" node - <<'NODE'
const url = new URL('postgresql://localhost:5432/jh_erp');
url.username = process.env.DB_URL_USER || '';
url.password = process.env.DB_URL_PASSWORD || '';
url.hostname = process.env.DB_URL_HOST || 'db';
url.port = process.env.DB_URL_PORT || '5432';
url.pathname = `/${process.env.DB_URL_NAME || 'jh_erp'}`;
url.searchParams.set('schema', 'public');
process.stdout.write(url.toString());
NODE
}

database_url_user() {
  JH_LOG_TIMESTAMPS=0 DATABASE_URL_TO_CHECK="$1" node - <<'NODE'
try {
  const url = new URL(process.env.DATABASE_URL_TO_CHECK || '');
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') process.exit(2);
  process.stdout.write(decodeURIComponent(url.username));
} catch {
  process.exit(2);
}
NODE
}

validate_database_url_user() {
  expected_user="$1"
  connection_url="$2"
  variable_name="$3"
  actual_user="$(database_url_user "$connection_url")" || {
    log_err "[ERP][ERROR] ${variable_name} 必须是有效的 PostgreSQL 连接 URL；凭据已隐藏。"
    return 1
  }
  if [ "$actual_user" != "$expected_user" ]; then
    log_err "[ERP][ERROR] ${variable_name} 的用户名必须与 ${variable_name} 对应的数据库角色配置一致；连接凭据已隐藏。"
    return 1
  fi
}

database_url_target_is_expected() {
  DATABASE_URL_TO_CHECK="$1" \
  EXPECTED_DB_HOST="${POSTGRES_HOST:-db}" \
  EXPECTED_DB_PORT="${POSTGRES_PORT:-5432}" \
  JH_LOG_TIMESTAMPS=0 EXPECTED_DB_NAME="${POSTGRES_DB:-jh_erp}" node - <<'NODE'
try {
  const url = new URL(process.env.DATABASE_URL_TO_CHECK || '');
  const expectedHost = (process.env.EXPECTED_DB_HOST || 'db').toLowerCase();
  const expectedPort = process.env.EXPECTED_DB_PORT || '5432';
  const expectedDatabase = process.env.EXPECTED_DB_NAME || 'jh_erp';
  const actualDatabase = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  if (!['postgresql:', 'postgres:'].includes(url.protocol)
      || url.hostname.toLowerCase() !== expectedHost
      || (url.port || '5432') !== expectedPort
      || actualDatabase !== expectedDatabase) process.exit(2);
} catch {
  process.exit(2);
}
NODE
}

if [ "$SERVICE_MODE" = "provisioner" ]; then
  # 结构服务只需要运行账号的“名字”（用于授权），不需要运行账号口令。
  : "${ERP_RUNTIME_USER:?ERP_RUNTIME_USER 必须设置}"
  : "${ERP_MIGRATOR_USER:?ERP_MIGRATOR_USER 必须设置}"
  : "${ERP_MIGRATOR_PASSWORD:?ERP_MIGRATOR_PASSWORD 必须设置}"
  DATABASE_MIGRATOR_URL="$(make_database_url "$ERP_MIGRATOR_USER" "$ERP_MIGRATOR_PASSWORD")"
  validate_database_url_user "$ERP_MIGRATOR_USER" "$DATABASE_MIGRATOR_URL" 'DATABASE_MIGRATOR_URL'
  DATABASE_URL="$DATABASE_MIGRATOR_URL"
elif [ -n "${ERP_SCHEMA_PROVISIONER_URL:-}" ]; then
  # 应用：结构变更交给 provisioner，进程内只有运行账号口令（只能增删改查）。
  : "${ERP_RUNTIME_USER:?ERP_RUNTIME_USER 必须设置}"
  : "${ERP_RUNTIME_PASSWORD:?ERP_RUNTIME_PASSWORD 必须设置}"
  if [ -n "${ERP_MIGRATOR_PASSWORD:-}${DATABASE_MIGRATOR_URL:-}" ]; then
    log_ts '[ERP][WARN] 已启用数据库结构服务，但 app 仍收到迁移账号口令；请从 app 的环境变量中移除 ERP_MIGRATOR_PASSWORD / DATABASE_MIGRATOR_URL。'
  fi
  unset ERP_MIGRATOR_PASSWORD DATABASE_MIGRATOR_URL
  if [ -z "${DATABASE_URL:-}" ]; then
    DATABASE_URL="$(make_database_url "$ERP_RUNTIME_USER" "$ERP_RUNTIME_PASSWORD")"
  fi
  validate_database_url_user "$ERP_RUNTIME_USER" "$DATABASE_URL" 'DATABASE_URL'
  DATABASE_MIGRATOR_URL="$DATABASE_URL"
else
  case "$(printf '%s' "${ERP_ALLOW_LEGACY_SINGLE_CONTAINER:-false}" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on)
      log_ts '[ERP][WARN] 已显式启用 ERP_ALLOW_LEGACY_SINGLE_CONTAINER：app 将在本进程执行数据库结构同步并持有 migrator 凭据。请迁移到独立 provisioner。'
      ;;
    *)
      log_err '[ERP][ERROR] 缺少 ERP_SCHEMA_PROVISIONER_URL；为避免 app 持有建表凭据，默认拒绝启动。仅在明确接受旧单容器风险时设置 ERP_ALLOW_LEGACY_SINGLE_CONTAINER=1。'
      exit 1
      ;;
  esac
  ROLE_CONFIGURED="${ERP_RUNTIME_USER:-}${ERP_RUNTIME_PASSWORD:-}${ERP_MIGRATOR_USER:-}${ERP_MIGRATOR_PASSWORD:-}"
  if [ -n "$ROLE_CONFIGURED" ]; then
    : "${ERP_RUNTIME_USER:?ERP_RUNTIME_USER 必须设置}"
    : "${ERP_RUNTIME_PASSWORD:?ERP_RUNTIME_PASSWORD 必须设置}"
    : "${ERP_MIGRATOR_USER:?ERP_MIGRATOR_USER 必须设置}"
    : "${ERP_MIGRATOR_PASSWORD:?ERP_MIGRATOR_PASSWORD 必须设置}"
    if [ -z "${DATABASE_URL:-}" ]; then
      DATABASE_URL="$(make_database_url "$ERP_RUNTIME_USER" "$ERP_RUNTIME_PASSWORD")"
    fi
    if [ -z "${DATABASE_MIGRATOR_URL:-}" ]; then
      DATABASE_MIGRATOR_URL="$(make_database_url "$ERP_MIGRATOR_USER" "$ERP_MIGRATOR_PASSWORD")"
    fi
    validate_database_url_user "$ERP_RUNTIME_USER" "$DATABASE_URL" 'DATABASE_URL'
    validate_database_url_user "$ERP_MIGRATOR_USER" "$DATABASE_MIGRATOR_URL" 'DATABASE_MIGRATOR_URL'
  else
    # Backward-compatible single-URL mode for non-Compose installations; Compose requires separate credentials.
    if [ -z "${DATABASE_URL:-}" ]; then
      : "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD 必须设置，或显式提供 DATABASE_URL}"
      DATABASE_URL="$(make_database_url "${POSTGRES_USER:-erp_user}" "$POSTGRES_PASSWORD")"
    fi
    if [ -z "${DATABASE_MIGRATOR_URL:-}" ]; then
      DATABASE_MIGRATOR_URL="$DATABASE_URL"
      log_ts '[ERP][WARN] 未配置迁移账号，当前使用单账号兼容模式。'
    fi
  fi
fi
if ! database_url_target_is_expected "$DATABASE_URL"; then
  log_err '[ERP][ERROR] DATABASE_URL 必须指向配置的 PostgreSQL 主机、端口和数据库；连接凭据已隐藏。'
  exit 1
fi
if ! database_url_target_is_expected "$DATABASE_MIGRATOR_URL"; then
  log_err '[ERP][ERROR] DATABASE_MIGRATOR_URL 必须指向与 DATABASE_URL 相同的 PostgreSQL 主机、端口和数据库；连接凭据已隐藏。'
  exit 1
fi
export DATABASE_URL DATABASE_MIGRATOR_URL

# v2.1.28：应用以镜像代码中的期望版本核对数据库角色授权元数据；不匹配时禁止做 schema sync 或启动。
if ! node ./scripts/check-role-schema.mjs; then
  exit 1
fi

# 仅迁移权限路径在 public schema 同步前执行幂等迁移；常规 app 运行账号不执行。
if [ "$SERVICE_MODE" = "provisioner" ] || [ -z "${ERP_SCHEMA_PROVISIONER_URL:-}" ]; then
  node ./scripts/backfill-login-attempt-window-start.mjs
  node ./scripts/migrate-backup-runtime-settings.mjs
fi

if [ "$SERVICE_MODE" = "provisioner" ]; then
  log_ts "[ERP][PROVISIONER] 同步表结构..."
  node ./node_modules/prisma/build/index.js db push --config ./prisma.config.ts
  node ./prisma/sync-tenant-columns.mjs
  # v2.1.58：旧格式打印模板一次性迁移（幂等；无法转换的跳过并记日志，不阻止启动）
  node ./scripts/migrate-print-templates.mjs
  exec node ./scripts/schema-provisioner.mjs
fi

if [ -n "${ERP_SCHEMA_PROVISIONER_URL:-}" ]; then
  # 表结构已由 provisioner 在启动时同步（app 依赖其 healthy 后才启动），app 没有建表权限。
  unset DATABASE_MIGRATOR_URL
else
  log_ts "[ERP] 等待数据库就绪并同步表结构..."
  node ./node_modules/prisma/build/index.js db push --config ./prisma.config.ts
  node ./prisma/sync-tenant-columns.mjs
  node ./scripts/migrate-print-templates.mjs
fi

log_ts "[ERP] 启动 Next.js 生产服务 (Port ${PORT:-3000})..."
# v1.37：peer-stamp 在 Node HTTP 层写入真实来源 IP，供 http 白名单与 Cookie Secure 判定
exec node -r ./peer-stamp.cjs server.js
