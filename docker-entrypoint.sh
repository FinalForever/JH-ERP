#!/bin/sh
set -e

# v1.51.2：root 身份启动时，先修正附件目录归属，再降权为 nextjs 重新执行本脚本
if [ "$(id -u)" = "0" ]; then
  UPLOAD_PATH="${UPLOAD_DIR:-/app/uploads}"
  mkdir -p "$UPLOAD_PATH"
  if ! chown -R nextjs:nodejs "$UPLOAD_PATH" 2>/dev/null; then
    echo "[ERP][WARN] 无法修改 ${UPLOAD_PATH} 的归属（如 NAS 共享目录禁止 chown），请在宿主机执行：chown -R 1001:1001 ./uploads"
  fi
  # v1.52：账套全量备份目录（只有超级管理员能通过界面访问）
  TENANT_BACKUP_PATH="${TENANT_BACKUP_DIR:-/app/tenant-backups}"
  mkdir -p "$TENANT_BACKUP_PATH"
  chmod 700 "$TENANT_BACKUP_PATH" 2>/dev/null || true
  if ! chown -R nextjs:nodejs "$TENANT_BACKUP_PATH" 2>/dev/null; then
    echo "[ERP][WARN] 无法修改 ${TENANT_BACKUP_PATH} 的归属，请在宿主机执行：chown -R 1001:1001 ./tenant-backups"
  fi
  exec su-exec nextjs:nodejs "$0" "$@"
fi

# 附件目录必须可写，否则上传会失败；启动时就给出明确提示
UPLOAD_PATH="${UPLOAD_DIR:-/app/uploads}"
if ! ( mkdir -p "$UPLOAD_PATH" && touch "$UPLOAD_PATH/.write-test" && rm -f "$UPLOAD_PATH/.write-test" ) 2>/dev/null; then
  echo "[ERP][ERROR] 附件目录 ${UPLOAD_PATH} 不可写：图片、印章、PDF 附件都无法上传。请在宿主机执行：chown -R 1001:1001 ./uploads"
fi

TENANT_BACKUP_PATH="${TENANT_BACKUP_DIR:-/app/tenant-backups}"
if ! ( mkdir -p "$TENANT_BACKUP_PATH" && touch "$TENANT_BACKUP_PATH/.write-test" && rm -f "$TENANT_BACKUP_PATH/.write-test" ) 2>/dev/null; then
  echo "[ERP][ERROR] 账套备份目录 ${TENANT_BACKUP_PATH} 不可写：账套定时备份、初始化前自动备份都会失败（初始化会被拒绝）。请在宿主机执行：chown -R 1001:1001 ./tenant-backups"
fi

# Compose 传入原始凭证，由 URL API 负责编码 userinfo，避免特殊字符破坏 Prisma 连接串。
# 纯 Docker 部署若已显式传 DATABASE_URL，则保留用户提供的连接字符串。
if [ -z "${DATABASE_URL:-}" ]; then
  : "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD 必须设置，或显式提供 DATABASE_URL}"
  DATABASE_URL="$(node - <<'NODE'
const url = new URL('postgresql://localhost:5432/jh_erp');
url.username = process.env.POSTGRES_USER || 'erp_user';
url.password = process.env.POSTGRES_PASSWORD || '';
url.hostname = process.env.POSTGRES_HOST || 'db';
url.port = process.env.POSTGRES_PORT || '5432';
url.pathname = `/${process.env.POSTGRES_DB || 'jh_erp'}`;
url.searchParams.set('schema', 'public');
process.stdout.write(url.toString());
NODE
)"
  export DATABASE_URL
fi

echo "[ERP] 等待数据库就绪并同步表结构..."
node ./node_modules/prisma/build/index.js db push --config ./prisma.config.ts
node ./prisma/sync-tenant-columns.mjs

echo "[ERP] 启动 Next.js 生产服务 (Port ${PORT:-3000})..."
# v1.37：peer-stamp 在 Node HTTP 层写入真实来源 IP，供 http 白名单与 Cookie Secure 判定
exec node -r ./peer-stamp.cjs server.js
