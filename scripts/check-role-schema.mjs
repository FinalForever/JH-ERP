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
    // v2.1.56（角色版本 8）：runtime 不属于任何租户 LOGIN 角色；每个已登记账套都必须有独立 LOGIN。
    // 租户角色只允许访问自己的 schema，且不得拥有任何角色成员关系（fail-closed）。
    const runtimeUser = (process.env.ERP_RUNTIME_USER || '').trim();
    const who = (await client.query('SELECT current_user AS u')).rows[0]?.u;
    if (expectedVersion >= 8 && runtimeUser && who === runtimeUser) {
      const registry = await client.query("SELECT to_regclass('public.tenants') IS NOT NULL AS ok");
      if (registry.rows[0]?.ok) {
        const problems = [];
        const runtime = (await client.query(`
          SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls
            FROM pg_roles r WHERE r.rolname = current_user`)).rows[0];
        if (!runtime || runtime.rolsuper || runtime.rolcreatedb || runtime.rolcreaterole || runtime.rolreplication || runtime.rolbypassrls) {
          problems.push('运行账号具有超出应用需要的数据库角色属性');
        }

        const rows = (await client.query(`
          SELECT t.schema_name,
                 jh_erp_meta.tenant_role_name(t.schema_name) AS tenant_role,
                 EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = t.schema_name) AS schema_present,
                 EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = jh_erp_meta.tenant_role_name(t.schema_name)) AS role_present,
                 has_schema_privilege(current_user, t.schema_name, 'USAGE') AS runtime_usage,
                 has_schema_privilege(current_user, t.schema_name, 'CREATE') AS runtime_create
            FROM public.tenants t
           WHERE t.schema_name <> 'public'
           ORDER BY t.schema_name`)).rows;
        const activeRoles = new Set(rows.map((r) => r.tenant_role));
        for (const r of rows) {
          if (!r.schema_present) { problems.push(`${r.schema_name}: 已登记账套 schema 缺失`); continue; }
          if (!r.role_present) { problems.push(`${r.schema_name}: 独立 LOGIN 角色缺失`); continue; }
          if (r.runtime_usage || r.runtime_create) problems.push(`${r.schema_name}: 运行账号仍直接拥有该账套 schema 权限`);

          const p = (await client.query(`
            SELECT role.rolcanlogin,
                   role.rolsuper, role.rolcreatedb, role.rolcreaterole, role.rolreplication, role.rolbypassrls,
                   has_schema_privilege(role.rolname, $2, 'USAGE') AS own_schema_usage,
                   has_schema_privilege(role.rolname, 'public', 'USAGE') AS public_schema_usage,
                   pg_has_role(current_user, role.rolname, 'SET') AS runtime_can_set,
                   pg_has_role(current_user, role.rolname, 'USAGE') AS runtime_inherits,
                   EXISTS (
                     SELECT 1 FROM pg_namespace n
                      WHERE n.nspname <> $2
                        AND (n.nspname = 'public'
                             OR n.nspname ~ '^jh_t_[a-z0-9_]{3,40}$'
                             OR n.nspname ~ '^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$')
                        AND has_schema_privilege(role.rolname, n.oid, 'USAGE')
                   ) AS other_schema_usage,
                   EXISTS (
                     SELECT 1 FROM pg_auth_members am
                      WHERE am.roleid = role.oid OR am.member = role.oid
                   ) AS has_memberships
              FROM pg_roles role WHERE role.rolname = $1`,
            [r.tenant_role, r.schema_name],
          )).rows[0];
          if (!p) { problems.push(`${r.schema_name}: 角色信息读取失败`); continue; }
          if (!p.rolcanlogin) problems.push(`${r.schema_name}: 租户角色没有启用 LOGIN`);
          if (p.rolsuper || p.rolcreatedb || p.rolcreaterole || p.rolreplication || p.rolbypassrls) problems.push(`${r.schema_name}: 租户角色具有超出 DML 所需的角色属性`);
          if (!p.own_schema_usage) problems.push(`${r.schema_name}: 租户角色缺少本账套 schema USAGE`);
          if (p.public_schema_usage || p.other_schema_usage) problems.push(`${r.schema_name}: 租户角色可访问公共或其他账套 schema`);
          if (p.runtime_can_set || p.runtime_inherits) problems.push(`${r.schema_name}: 运行账号可切换或继承租户角色`);
          if (p.has_memberships) problems.push(`${r.schema_name}: 租户角色仍存在角色成员关系`);
        }

        const managed = (await client.query(`
          SELECT r.rolname, r.rolcanlogin,
                 EXISTS (SELECT 1 FROM pg_auth_members am WHERE am.roleid = r.oid OR am.member = r.oid) AS has_memberships
            FROM pg_roles r
           WHERE coalesce(shobj_description(r.oid, 'pg_authid'), '') = 'JH-ERP managed tenant role v8:' || current_database()
           ORDER BY r.rolname`)).rows;
        for (const r of managed) {
          if (r.has_memberships) problems.push(`${r.rolname}: 角色成员关系未清除`);
          if (!activeRoles.has(r.rolname) && r.rolcanlogin) problems.push(`${r.rolname}: 未登记租户角色仍可登录`);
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
