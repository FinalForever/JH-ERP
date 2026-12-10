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
    'SELECT schema_version FROM jh_erp_meta.role_schema_metadata WHERE id = 1',
  );
  const actualVersion = Number(result.rows[0]?.schema_version);
  if (actualVersion !== expectedVersion) {
    console.error(`[ERP][ERROR] 数据库角色 Schema 版本不匹配：数据库=${Number.isFinite(actualVersion) ? actualVersion : '缺失'}，应用需要=${expectedVersion}。请完成数据库角色升级/恢复后再启动。`);
    process.exitCode = 1;
  } else {
    console.log(`[ERP] PostgreSQL 角色 Schema 版本 ${actualVersion} 已验证。`);
    // v2.1.55（角色版本 7）：以运行账号启动时自检数据库层租户隔离——运行账号对任何账套 schema 不得有直接权限，
    // 并且必须能 SET ROLE（不继承）到每个已登记账套的角色。任何一项不满足都拒绝启动（fail-closed）。
    const runtimeUser = (process.env.ERP_RUNTIME_USER || '').trim();
    const who = (await client.query('SELECT current_user AS u')).rows[0]?.u;
    if (expectedVersion >= 7 && runtimeUser && who === runtimeUser) {
      const registry = await client.query("SELECT to_regclass('public.tenants') IS NOT NULL AS ok");
      if (registry.rows[0]?.ok) {
        const rows = (await client.query(`
          SELECT t.schema_name,
                 'jh_tr_' || substr(t.schema_name, 6) AS tenant_role,
                 EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = t.schema_name) AS schema_present,
                 EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = 'jh_tr_' || substr(t.schema_name, 6)) AS role_present
            FROM public.tenants t
           WHERE t.schema_name <> 'public'
           ORDER BY t.schema_name`)).rows;
        const problems = [];
        for (const r of rows) {
          if (!r.schema_present) continue;
          if (!r.role_present) { problems.push(`${r.schema_name}: 账套角色缺失`); continue; }
          const p = (await client.query(
            `SELECT has_schema_privilege(current_user, $1, 'USAGE') AS direct,
                    pg_has_role(current_user, $2, 'SET') AS can_set,
                    pg_has_role(current_user, $2, 'USAGE') AS inherits,
                    has_schema_privilege($2, $1, 'USAGE') AS role_usage`,
            [r.schema_name, r.tenant_role],
          )).rows[0];
          if (p.direct) problems.push(`${r.schema_name}: 运行账号仍直接拥有该账套 schema 权限`);
          if (!p.can_set) problems.push(`${r.schema_name}: 运行账号无法切换到账套角色`);
          if (p.inherits) problems.push(`${r.schema_name}: 运行账号继承了账套角色权限`);
          if (!p.role_usage) problems.push(`${r.schema_name}: 账套角色没有本账套 schema 权限`);
        }
        if (problems.length) {
          console.error(`[ERP][ERROR] 数据库层账套隔离自检失败（${problems.length} 项）：${problems.slice(0, 5).join('；')}。请重启 db 与 provisioner 容器以重新收敛授权。`);
          process.exitCode = 1;
        } else {
          console.log(`[ERP] 数据库层账套隔离自检通过（${rows.length} 个独立账套）。`);
        }
      }
    }
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : 'unknown error';
  console.error(`[ERP][ERROR] 无法验证 PostgreSQL 角色 Schema 版本（应用需要 ${expectedVersion}）；数据库权限未就绪或元数据缺失。请修复数据库后重试。详情：${detail}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
