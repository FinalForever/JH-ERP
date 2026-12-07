import { defineConfig } from 'prisma/config';
/**
 * Prisma 7 CLI 配置：数据库结构变更优先使用独立迁移连接；DATABASE_URL 仅作为单账号兼容回退。
 * 只做 generate 时不需要连接数据库，给一个占位地址即可。
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_MIGRATOR_URL || process.env.DATABASE_URL || 'postgresql://placeholder@localhost:5432/placeholder',
  },
});
