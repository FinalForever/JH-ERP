import { Client } from 'pg';

const TENANT_SCHEMA_RE = /^jh_t_[a-z0-9_]{3,40}$/;
const PRISMA_ONLY_PARAMS = [
  'schema',
  'connection_limit',
  'pool_timeout',
  'connect_timeout',
  'pgbouncer',
  'statement_cache_size',
];

function migrationUrl(): URL {
  const raw = process.env.DATABASE_MIGRATOR_URL || process.env.DATABASE_URL || '';
  if (!raw) throw new Error('DATABASE_MIGRATOR_URL 未设置，无法执行数据库结构变更');
  const url = new URL(raw);
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new Error('DATABASE_MIGRATOR_URL 必须使用 PostgreSQL 协议');
  }
  return url;
}

function quoteIdentifier(value: string): string {
  if (!value) throw new Error('数据库角色名不能为空');
  return `"${value.replace(/"/g, '""')}"`;
}

function runtimeRoleName(): string {
  const configured = process.env.ERP_RUNTIME_USER?.trim();
  if (configured) return configured;
  const raw = process.env.DATABASE_URL || '';
  if (!raw) throw new Error('DATABASE_URL 未设置，无法确定运行账号');
  const username = decodeURIComponent(new URL(raw).username);
  if (!username) throw new Error('DATABASE_URL 未包含运行账号');
  return username;
}

export function buildTenantMigratorDatabaseUrl(schemaName: string): string {
  if (!TENANT_SCHEMA_RE.test(schemaName)) throw new Error(`拒绝使用不安全的租户 Schema 名称：${schemaName}`);
  const url = migrationUrl();
  url.searchParams.set('schema', schemaName);
  if (schemaName !== 'public' && !url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', '5');
  return url.toString();
}

function migratorConnectionString(): string {
  const url = migrationUrl();
  for (const key of PRISMA_ONLY_PARAMS) url.searchParams.delete(key);
  return url.toString();
}

async function withMigratorClient<T>(operation: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: migratorConnectionString(), connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

export async function createTenantSchemaForRuntime(schemaName: string): Promise<void> {
  if (!TENANT_SCHEMA_RE.test(schemaName)) throw new Error(`拒绝创建不安全的租户 Schema 名称：${schemaName}`);
  const runtimeRole = quoteIdentifier(runtimeRoleName());
  const schema = quoteIdentifier(schemaName);
  await withMigratorClient(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${runtimeRole}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${runtimeRole}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE, SELECT ON SEQUENCES TO ${runtimeRole}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE ON TYPES TO ${runtimeRole}`);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

export async function dropTenantSchemaAsMigrator(schemaName: string): Promise<void> {
  if (!TENANT_SCHEMA_RE.test(schemaName)) throw new Error(`拒绝删除不安全的租户 Schema 名称：${schemaName}`);
  await withMigratorClient(async (client) => {
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`);
  });
}
