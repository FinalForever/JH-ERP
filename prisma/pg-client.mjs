// v2.0：运维脚本直接用 pg 连接数据库（Prisma 7 的客户端是生成的 TS 代码，纯 node 脚本不再引用它）
import pg from 'pg';

export function createPgClient() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL 未设置');
  const url = new URL(raw);
  for (const key of ['schema', 'connection_limit', 'pool_timeout', 'connect_timeout']) url.searchParams.delete(key);
  return new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
}
