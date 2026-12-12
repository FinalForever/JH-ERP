import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const connectionString = process.env.DATABASE_MIGRATOR_URL || '';

if (!connectionString) {
  console.error('[ERP][MIGRATION][ERROR] DATABASE_MIGRATOR_URL 未设置，无法删除旧备份策略列。');
  process.exit(1);
}

const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
try {
  await client.connect();
  await client.query('BEGIN');
  await client.query(`
    ALTER TABLE IF EXISTS public.platform_settings
      DROP COLUMN IF EXISTS backup_retention_days,
      DROP COLUMN IF EXISTS backup_cron,
      DROP COLUMN IF EXISTS backup_remote
  `);
  await client.query('COMMIT');
  console.log('[ERP][MIGRATION] 已幂等移除平台设置中的旧备份策略列（不存在时跳过）。');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  const code = typeof error?.code === 'string' ? ` (${error.code})` : '';
  console.error(`[ERP][MIGRATION][ERROR] 删除旧备份策略列失败${code}；schema 同步已中止。`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
