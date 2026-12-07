// 运维脚本用 pg 直连；结构变更路径可显式选择独立迁移账号。
import pg from 'pg';
export function createPgClient({ useMigrator = false } = {}) {
  const raw = useMigrator
    ? process.env.DATABASE_MIGRATOR_URL || process.env.DATABASE_URL
    : process.env.DATABASE_URL || process.env.DATABASE_MIGRATOR_URL;
  if (!raw) throw new Error('DATABASE_URL 未设置');
  const url = new URL(raw);
  for (const key of ['schema', 'connection_limit', 'pool_timeout', 'connect_timeout', 'pgbouncer', 'statement_cache_size']) url.searchParams.delete(key);
  return new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
}
