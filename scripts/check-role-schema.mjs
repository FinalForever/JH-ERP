import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const configUrl = new URL('../src/lib/role-schema-version.json', import.meta.url);
const { expectedVersion } = JSON.parse(await readFile(configUrl, 'utf8'));

if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
  console.error('[ERP][ERROR] 内置角色 Schema 期望版本配置无效；拒绝启动。');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('[ERP][ERROR] DATABASE_URL 未设置，无法检查 PostgreSQL 角色 Schema 版本；拒绝启动。');
  process.exit(1);
}

const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
try {
  await client.connect();
  const result = await client.query(
    'SELECT schema_version FROM public.jh_erp_role_schema_metadata WHERE id = 1',
  );
  const actualVersion = Number(result.rows[0]?.schema_version);
  if (actualVersion !== expectedVersion) {
    console.error(`[ERP][ERROR] 数据库角色 Schema 版本不匹配：数据库=${Number.isFinite(actualVersion) ? actualVersion : '缺失'}，应用需要=${expectedVersion}。请完成数据库角色升级/恢复后再启动。`);
    process.exitCode = 1;
  } else {
    console.log(`[ERP] PostgreSQL 角色 Schema 版本 ${actualVersion} 已验证。`);
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : 'unknown error';
  console.error(`[ERP][ERROR] 无法验证 PostgreSQL 角色 Schema 版本（应用需要 ${expectedVersion}）；数据库权限未就绪或元数据缺失。请修复数据库后重试。详情：${detail}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
