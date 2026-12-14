# ============================================
# 阶段 1: 依赖安装
# ============================================
FROM node:24-alpine AS deps
RUN apk add --no-cache libc6-compat openssl tzdata
RUN npm install --global npm@11.19.1
WORKDIR /app
COPY package.json package-lock.json* .npmrc ./
RUN npm ci

# ============================================
# 阶段 2: 构建 Next.js 应用、Prisma Client 与独立种子脚本
# ============================================
FROM node:24-alpine AS builder
RUN apk add --no-cache libc6-compat openssl tzdata
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ENV TZ=Asia/Shanghai
RUN npx prisma generate
# v1.51.2：上传接口目录曾被 .dockerignore 的 **/uploads 误排除，构建前先确认它在
RUN test -f src/app/api/uploads/route.ts || (echo '[ERP][BUILD] 缺少 src/app/api/uploads/route.ts（上传接口），请检查 .dockerignore' && exit 1)
RUN npm run build
RUN test -d .next/server/app/api/uploads || (echo '[ERP][BUILD] 构建产物中没有上传接口' && exit 1)

# ============================================
# 阶段 3: 生产运行镜像 (严格非 root 用户运行)
# ============================================
FROM node:24-alpine AS runner
RUN apk add --no-cache openssl tzdata chromium font-noto-cjk su-exec
ENV CHROMIUM_PATH=/usr/bin/chromium-browser
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV TZ=Asia/Shanghai
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

WORKDIR /app

# 创建非 root 系统用户与组
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# 拷贝构建产物、静态资源与完整 node_modules（确保 Prisma 7 CLI 全部传递依赖齐全）
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma/schema.prisma ./prisma/schema.prisma
COPY --from=builder /app/prisma/sync-tenant-columns.mjs ./prisma/sync-tenant-columns.mjs
COPY --from=builder /app/prisma/order-search-indexes.mjs ./prisma/order-search-indexes.mjs
COPY --from=builder /app/prisma/tenant-schema-sync-utils.mjs ./prisma/tenant-schema-sync-utils.mjs
COPY --from=builder /app/prisma/pg-client.mjs ./prisma/pg-client.mjs
COPY --from=builder /app/prisma/reset-superadmin.mjs ./prisma/reset-superadmin.mjs
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts

# v2.1.25（N1）：PDF HTML 净化 worker 线程脚本（纯 JS，运行时由 /app/src/lib/pdf-sanitize-worker.mjs 加载，依赖 node_modules/parse5）
COPY --from=builder /app/src/lib/pdf-html-sanitizer.mjs /app/src/lib/pdf-sanitize-worker.mjs ./src/lib/

COPY scripts/peer-stamp.cjs ./peer-stamp.cjs
# v2.1.54：peer-stamp 在 Node HTTP 层先行执行请求体上限检查
COPY scripts/request-body-guard.cjs ./request-body-guard.cjs
# v2.1.25（N4/N5）：入口脚本在启动前用它校验 JWT_SECRET
COPY scripts/check-jwt-secret.mjs ./check-jwt-secret.mjs
# v2.1.28：启动前以应用代码中的期望值核验数据库角色 Schema 元数据
COPY --from=builder /app/scripts/check-role-schema.mjs ./scripts/check-role-schema.mjs
# v2.1.30：内部数据库结构服务（provisioner 容器用同一镜像，ERP_SERVICE_MODE=provisioner）
COPY --from=builder /app/scripts/schema-provisioner.mjs ./scripts/schema-provisioner.mjs
COPY --from=builder /app/scripts/schema-provisioner-errors.mjs ./scripts/schema-provisioner-errors.mjs
COPY --from=builder /app/scripts/archive-maint.mjs ./scripts/archive-maint.mjs
# v2.1.58：entrypoint 在 provisioner 启动时执行的一次性数据修复脚本（缺失会导致 provisioner 崩溃循环）
COPY --from=builder /app/scripts/backfill-login-attempt-window-start.mjs ./scripts/backfill-login-attempt-window-start.mjs
COPY --from=builder /app/scripts/migrate-backup-runtime-settings.mjs ./scripts/migrate-backup-runtime-settings.mjs
COPY --from=builder /app/scripts/migrate-print-templates.mjs ./scripts/migrate-print-templates.mjs
COPY --from=builder /app/src/lib/print-template-layout.mjs ./src/lib/print-template-layout.mjs
COPY --from=builder /app/src/lib/upload-reference.mjs ./src/lib/upload-reference.mjs
COPY --from=builder /app/src/lib/role-schema-version.json ./src/lib/role-schema-version.json
COPY --from=builder /app/src/lib/tenant-login-credentials.mjs ./src/lib/tenant-login-credentials.mjs
COPY docker-entrypoint.sh ./docker-entrypoint.sh
# Keep application code immutable to UID 1001; only Next's cache and persistent state directories are writable.
# v2.1.25：显式设定运行期脚本的权限，不依赖源码包解压后的文件模式（0600 的文件 UID 1001 读不到）。
RUN chmod 755 ./docker-entrypoint.sh && \
    chmod 644 ./package.json ./peer-stamp.cjs ./request-body-guard.cjs ./check-jwt-secret.mjs ./scripts/check-role-schema.mjs ./scripts/schema-provisioner.mjs ./scripts/schema-provisioner-errors.mjs ./scripts/archive-maint.mjs ./scripts/backfill-login-attempt-window-start.mjs ./scripts/migrate-backup-runtime-settings.mjs ./scripts/migrate-print-templates.mjs ./src/lib/print-template-layout.mjs ./src/lib/upload-reference.mjs ./src/lib/role-schema-version.json ./src/lib/tenant-login-credentials.mjs ./src/lib/pdf-html-sanitizer.mjs ./src/lib/pdf-sanitize-worker.mjs \
      ./prisma/schema.prisma ./prisma/*.mjs ./prisma.config.ts && \
    chmod 755 ./src ./src/lib ./prisma && \
    mkdir -p /app/.next/cache /app/uploads /app/tenant-backups && \
    chmod -R go-w /app && \
    chown -R nextjs:nodejs /app/.next/cache /app/uploads /app/tenant-backups

# v1.51.2：以 root 启动入口脚本，只做一件事——把挂载进来的 ./uploads 交给 nextjs 用户，随后立刻降权为 nextjs 运行应用。
# 原先直接 USER nextjs：宿主机 ./uploads 归 root，所有附件写入失败（被静默写到容器临时目录，重建即丢）。

EXPOSE 3000

ENTRYPOINT ["./docker-entrypoint.sh"]
