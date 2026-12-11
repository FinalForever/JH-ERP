import { Client } from 'pg';

const connectionString = process.env.DATABASE_MIGRATOR_URL || process.env.DATABASE_URL;
if (!connectionString) {
  console.error('[ERP][DB][ERROR] 回填 login_attempts.window_start 需要数据库连接 URL。');
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(connectionString);
} catch {
  console.error('[ERP][DB][ERROR] 回填 login_attempts.window_start 的数据库连接 URL 无效。');
  process.exit(1);
}
if (parsedUrl.protocol !== 'postgres:' && parsedUrl.protocol !== 'postgresql:') {
  console.error('[ERP][DB][ERROR] 回填 login_attempts.window_start 只支持 PostgreSQL。');
  process.exit(1);
}

const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
try {
  await client.connect();
  const shape = await client.query(`
    SELECT
      EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'login_attempts'
      ) AS table_exists,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'login_attempts' AND column_name = 'window_start'
      ) AS column_exists
  `);
  const { table_exists: tableExists, column_exists: columnExists } = shape.rows[0] || {};
  if (!tableExists || !columnExists) {
    console.log('[ERP][DB] login_attempts 表或 window_start 列尚不存在，跳过一次性回填。');
  } else {
    const result = await client.query(`
      UPDATE public.login_attempts
      SET window_start = CURRENT_TIMESTAMP
      WHERE window_start IS NULL
    `);
    console.log(`[ERP][DB] login_attempts.window_start 回填完成；修复 ${result.rowCount || 0} 行 NULL。`);
  }
} catch (error) {
  console.error('[ERP][DB][ERROR] login_attempts.window_start 回填失败；拒绝继续 schema 同步。', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
