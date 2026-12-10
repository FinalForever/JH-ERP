import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createPgClient } from './pg-client.mjs';
import { buildSchemaDatabaseUrl, isTenantSchema } from './tenant-schema-sync-utils.mjs';


async function main() {
  const baseUrl = process.env.DATABASE_MIGRATOR_URL || process.env.DATABASE_URL;
  if (!baseUrl) throw new Error('DATABASE_MIGRATOR_URL 未设置，无法同步租户 Schema');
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

  // v2.1.55：同步后为每个账套补齐/收敛数据库账套角色（jh_tr_*）。db 容器升级到角色版本 7 时已统一建好；
  // 这里在 provisioner 每次启动时再执行一次，覆盖新版本新增的表、类型等对象。函数由 db 端以 bootstrap 身份安装。
  if (schemaNames.length) {
    const roleClient = createPgClient({ useMigrator: true });
    await roleClient.connect();
    try {
      for (const schemaName of schemaNames) {
        const r = await roleClient.query('SELECT jh_erp_meta.ensure_tenant_role($1) AS role', [schemaName]);
        if (r.rows[0]?.role !== `jh_tr_${schemaName.slice('jh_t_'.length)}`) throw new Error(`账套角色名称不一致：${schemaName}`);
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
