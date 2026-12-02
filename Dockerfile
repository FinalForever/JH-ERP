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
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nextjs:nodejs /app/prisma/schema.prisma ./prisma/schema.prisma
COPY --from=builder --chown=nextjs:nodejs /app/prisma/sync-tenant-columns.mjs ./prisma/sync-tenant-columns.mjs
COPY --from=builder --chown=nextjs:nodejs /app/prisma/tenant-schema-sync-utils.mjs ./prisma/tenant-schema-sync-utils.mjs
COPY --from=builder --chown=nextjs:nodejs /app/prisma/pg-client.mjs ./prisma/pg-client.mjs
COPY --from=builder --chown=nextjs:nodejs /app/prisma/reset-superadmin.mjs ./prisma/reset-superadmin.mjs
COPY --from=builder --chown=nextjs:nodejs /app/prisma.config.ts ./prisma.config.ts

COPY --chown=nextjs:nodejs scripts/peer-stamp.cjs ./peer-stamp.cjs
COPY --chown=nextjs:nodejs docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh && \
    mkdir -p /app/uploads /app/tenant-backups && \
    chown -R nextjs:nodejs /app/uploads /app/tenant-backups

# v1.51.2：以 root 启动入口脚本，只做一件事——把挂载进来的 ./uploads 交给 nextjs 用户，随后立刻降权为 nextjs 运行应用。
# 原先直接 USER nextjs：宿主机 ./uploads 归 root，所有附件写入失败（被静默写到容器临时目录，重建即丢）。

EXPOSE 3000

ENTRYPOINT ["./docker-entrypoint.sh"]
