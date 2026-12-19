import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createPgClient } from './pg-client.mjs';
import { ensureOrderSearchIndexes, ensureOrderUpdatedAtIndexes, ensureTrgmExtension } from './order-search-indexes.mjs';
import { ensureDefaultUniqueIndexes } from './order-search-indexes.mjs';
import { buildSchemaDatabaseUrl, isTenantSchema } from './tenant-schema-sync-utils.mjs';
import { tenantDatabaseNameFromUrl, tenantLoginCredentials, tenantRoleName } from '../src/lib/tenant-login-credentials.mjs';


async function main() {
  const baseUrl = process.env.DATABASE_MIGRATOR_URL || process.env.DATABASE_URL;
  if (!baseUrl) throw new Error('DATABASE_MIGRATOR_URL 未设置，无法同步租户 Schema');
  const tenantDatabaseName = tenantDatabaseNameFromUrl(baseUrl);
  // 只取平台注册表中的租户，不能按 information_schema 模糊匹配无关 Schema。
  const client = createPgClient({ useMigrator: true });
  await client.connect();
  let rows;
  try {
    rows = (await client.query("SELECT schema_name FROM public.tenants WHERE schema_name <> 'public' ORDER BY schema_name")).rows;
  } finally {
    await client.end();
  }
  const schemaNames = [...new Set(rows.map((row) => String(row.schema_name || '')))];

  const prismaCli = path.join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
  for (const schemaName of schemaNames) {
    if (!isTenantSchema(schemaName)) {
      throw new Error(`public.tenants 中存在不受支持的租户 Schema 名称：${schemaName}`);
    }

    console.log(`[ERP] 同步租户 Schema：${schemaName}`);
    execFileSync(
      process.execPath,
      [prismaCli, 'db', 'push'],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CI: process.env.CI || 'true',
          DATABASE_URL: buildSchemaDatabaseUrl(baseUrl, schemaName),
          DATABASE_MIGRATOR_URL: buildSchemaDatabaseUrl(baseUrl, schemaName),
        },
        stdio: 'inherit',
        timeout: 120000,
      }
    );
  }

  // v2.1.56：同步后为每个租户 LOGIN 角色补齐/收敛当前密码与对象权限，覆盖新增表、类型及密钥轮换。
  if (schemaNames.length) {
    const roleClient = createPgClient({ useMigrator: true });
    await roleClient.connect();
    try {
      for (const schemaName of schemaNames) {
        const { password } = tenantLoginCredentials(schemaName, undefined, tenantDatabaseName);
        const r = await roleClient.query('SELECT jh_erp_meta.ensure_tenant_role($1, $2) AS role', [schemaName, password]);
        if (r.rows[0]?.role !== tenantRoleName(schemaName, tenantDatabaseName)) throw new Error(`账套角色名称不一致：${schemaName}`);
      }
    } finally {
      await roleClient.end();
    }
    console.log(`[ERP] 已为 ${schemaNames.length} 个独立租户 Schema 收敛数据库账套角色`);
  }

  // v2.1.76：单据号包含式搜索索引（pg_trgm GIN）。启动时幂等创建，失败只告警不阻止启动；
  // 新开通的账套也会在下次启动时被覆盖，本轮即时建立由建表服务负责。
  {
    const indexClient = createPgClient({ useMigrator: true });
    try {
      await indexClient.connect();
      const trgmReady = await ensureTrgmExtension(indexClient);
      if (!trgmReady) console.warn('[ERP][WARN] pg_trgm 扩展不可用，已跳过单据号模糊搜索索引（不影响启动）');
      let created = 0;
      for (const schemaName of ['public', ...schemaNames]) {
        const result = await ensureOrderSearchIndexes(indexClient, schemaName, { trgmReady });
        created += result.created;
        for (const warning of result.warnings) console.warn(`[ERP][WARN] ${warning}`);
        // v2.1.77：单据解密检索索引的 max(updated_at) 指纹需要 updated_at 索引（与 pg_trgm 无关）
        const updatedAt = await ensureOrderUpdatedAtIndexes(indexClient, schemaName);
        const defaultUnique = await ensureDefaultUniqueIndexes(indexClient, schemaName);
        for (const w of defaultUnique.warnings) console.warn(`[sync-tenant-columns] ${w}`);
        for (const warning of updatedAt.warnings) console.warn(`[ERP][WARN] ${warning}`);
      }
      if (trgmReady) console.log(`[ERP] 已就绪 ${created} 个单据号模糊搜索索引`);
    } catch (err) {
      console.warn('[ERP][WARN] 单据号模糊搜索索引未完成（不影响启动）：', err?.message || err);
    } finally {
      await indexClient.end().catch(() => {});
    }
  }

  // v2.1.58：禁用「所属数据库已不存在」的 v8 账套 LOGIN 角色（如恢复演练库删除后遗留）。只看 pg_database，
  // 不触碰任何现存数据库（含在线库）的角色；失败只告警，不阻止启动。
  {
    const orphanClient = createPgClient({ useMigrator: true });
    try {
      await orphanClient.connect();
      const r = await orphanClient.query('SELECT jh_erp_meta.disable_orphan_tenant_roles() AS n');
      const n = Number(r.rows[0]?.n || 0);
      if (n > 0) console.log(`[ERP] 已禁用 ${n} 个所属数据库已不存在的账套登录角色`);
    } catch (err) {
      console.warn('[ERP][WARN] 孤儿账套登录角色检查未完成（不影响启动）：', err?.message || err);
    } finally {
      await orphanClient.end().catch(() => {});
    }
  }

  console.log(`[ERP] 已完成 ${schemaNames.length} 个独立租户 Schema 的表结构同步`);
}

main()
  .catch((err) => {
    console.error('[ERP][ERROR] 租户 Schema 表结构同步失败；为避免租户表结构不一致，拒绝启动：', err?.message || err);
    process.exitCode = 1;
  })
  ;
