import { Client } from 'pg';

const TENANT_SCHEMA_RE = /^jh_t_[a-z0-9_]{3,40}$/;
const LEGACY_ROLLBACK_WINDOW_MS = 30 * 60 * 1000;
const legacyCreatedSchemas = new Map<string, number>();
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
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', schemaName]);
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${runtimeRole}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${runtimeRole}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE, SELECT ON SEQUENCES TO ${runtimeRole}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE ON TYPES TO ${runtimeRole}`);
      await client.query('COMMIT');
      legacyCreatedSchemas.set(schemaName, Date.now());
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

export async function dropTenantSchemaAsMigrator(schemaName: string): Promise<void> {
  if (!TENANT_SCHEMA_RE.test(schemaName)) throw new Error(`拒绝删除不安全的租户 Schema 名称：${schemaName}`);
  const createdAt = legacyCreatedSchemas.get(schemaName);
  if (!createdAt || Date.now() - createdAt > LEGACY_ROLLBACK_WINDOW_MS) throw new Error('仅允许回滚本进程 30 分钟内创建的 schema');
  await withMigratorClient(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', schemaName]);
      await client.query('LOCK TABLE public.tenants IN SHARE MODE');
      const registered = await client.query('SELECT 1 FROM public.tenants WHERE schema_name = $1 LIMIT 1', [schemaName]);
      if (registered.rowCount) throw new Error('schema 已登记为正式账套，拒绝回滚');
      const objects = await client.query(
        `SELECT EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1))
           OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1))
           OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)) AS has_objects`,
        [schemaName],
      );
      if (objects.rows[0]?.has_objects) throw new Error('schema 非空，拒绝物理删除；维护清扫会将其归档');
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)}`);
      await client.query('COMMIT');
      legacyCreatedSchemas.delete(schemaName);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}


/**
 * v2.1.30：非 Compose（未启用 provisioner）部署下的账套删除 = 归档，与 provisioner 行为一致：
 * 只接受已登记的非主账套；schema 改名为 jh_d_*、收回运行账号权限，并在 jh_erp_prov.archived_schemas 登记。
 */
export async function archiveTenantSchemaAsMigrator(schemaName: string): Promise<string> {
  if (!TENANT_SCHEMA_RE.test(schemaName)) throw new Error(`拒绝归档不安全的租户 Schema 名称：${schemaName}`);
  const runtime = quoteIdentifier(runtimeRoleName());
  return withMigratorClient(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', schemaName]);
      await client.query('LOCK TABLE public.tenants IN SHARE ROW EXCLUSIVE MODE');
      const t = (await client.query('SELECT to_jsonb(t) AS row, t.is_owner FROM public.tenants t WHERE t.schema_name = $1 LIMIT 1', [schemaName])).rows[0];
      if (!t) throw new Error('该 schema 不是已登记的账套，拒绝归档');
      if (t.is_owner) throw new Error('禁止归档平台主账套');
      const archive = `jh_d_${schemaName.slice('jh_t_'.length)}_${Math.floor(Date.now() / 1000)}`;
      const a = quoteIdentifier(archive);
      await client.query(`ALTER SCHEMA ${quoteIdentifier(schemaName)} RENAME TO ${a}`);
      await client.query(`REVOKE ALL ON SCHEMA ${a} FROM ${runtime}`);
      await client.query(`REVOKE ALL ON SCHEMA ${a} FROM PUBLIC`);
      await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${a} FROM PUBLIC, ${runtime}`);
      await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${a} FROM PUBLIC, ${runtime}`);
      await client.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${a} FROM PUBLIC, ${runtime}`);
      const archivedTypes = await client.query(
        `SELECT t.typname
           FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = $1
            AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
            AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
            AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
          ORDER BY t.typname`,
        [archive],
      );
      for (const { typname } of archivedTypes.rows) {
        await client.query(`REVOKE USAGE ON TYPE ${a}.${quoteIdentifier(typname)} FROM PUBLIC, ${runtime}`);
      }
      for (const objectType of ['TABLES', 'SEQUENCES', 'FUNCTIONS', 'TYPES']) {
        await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${a} REVOKE ALL ON ${objectType} FROM PUBLIC, ${runtime}`);
      }
      await client.query('INSERT INTO jh_erp_prov.archived_schemas (archive_name, original_schema, tenant_row, reason) VALUES ($1, $2, $3, $4)', [archive, schemaName, t.row, 'tenant-delete']);
      const deleted = await client.query('DELETE FROM public.tenants WHERE id = $1 AND schema_name = $2', [t.row.id, schemaName]);
      if (deleted.rowCount !== 1) throw new Error('tenant registry changed during archive; transaction rolled back');
      await client.query('COMMIT');
      return archive;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}
