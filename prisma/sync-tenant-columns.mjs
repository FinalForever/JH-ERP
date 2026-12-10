import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createPgClient } from './pg-client.mjs';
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

  console.log(`[ERP] 已完成 ${schemaNames.length} 个独立租户 Schema 的表结构同步`);
}

main()
  .catch((err) => {
    console.error('[ERP][ERROR] 租户 Schema 表结构同步失败；为避免租户表结构不一致，拒绝启动：', err?.message || err);
    process.exitCode = 1;
  })
  ;
