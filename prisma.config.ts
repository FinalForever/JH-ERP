import { defineConfig } from 'prisma/config';

/**
 * v2.0：Prisma 7 的 CLI 配置（db push、generate 读这里）。
 * Prisma 7 不再自动读取 .env，连接地址直接取进程环境变量 DATABASE_URL（Docker 由 compose / 入口脚本注入）。
 * 只做 generate 时不需要连接数据库，给一个占位地址即可。
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL || 'postgresql://placeholder@localhost:5432/placeholder',
  },
});
