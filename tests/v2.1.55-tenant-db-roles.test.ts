import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTenantDatabaseUrl, buildTenantSessionOptions, enterTenantSchema, getPrismaForSchema, requireValidTenantSchema, tenantRoleForSchema } from '../src/lib/prisma';

const read = (p: string) => readFileSync(p, 'utf8');

test('v2.1.55 账套角色命名：jh_t_<后缀> → jh_tr_<后缀>，public 与非法名称没有账套角色', () => {
  assert.equal(tenantRoleForSchema('jh_t_shop_abc123'), 'jh_tr_shop_abc123');
  assert.equal(tenantRoleForSchema('public'), null);
  assert.equal(tenantRoleForSchema('jh_t_x'), null);
  assert.equal(tenantRoleForSchema('jh_t_a"; drop'), null);
  // 角色名长度：schema 最长 45 字符，角色最长 46 字符，低于 PostgreSQL 63 字节上限
  assert.ok(`jh_tr_${'a'.repeat(40)}`.length < 63);
});

test('v2.1.55 账套连接在握手阶段以启动参数进入账套角色，public 连接不切换角色', () => {
  assert.equal(buildTenantSessionOptions('jh_t_shop_abc123'), '-c search_path="jh_t_shop_abc123" -c role=jh_tr_shop_abc123');
  assert.equal(buildTenantSessionOptions('public'), '-c search_path="public"');
  // 非法名称直接拒绝（不回退 public，也不会拼接任意字符串进启动参数）
  assert.throws(() => buildTenantSessionOptions('jh_t_bad name'), /非法的账套 schema/);
  assert.throws(() => buildTenantSessionOptions(''), /非法的账套 schema/);
  const src = read('src/lib/prisma.ts');
  assert.match(src, /options: buildTenantSessionOptions\(safe\)/);
});

test('v2.1.55 角色 SQL：运行账号只在 public 上有 DML，账套 schema 只授权给账套角色', () => {
  const sql = read('database/roles/application-roles.sql');
  assert.doesNotMatch(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I\.%I TO %I'[^\n]*\n[^\n]*\n[^\n]*\nWHERE \(n\.nspname = 'public' OR n\.nspname ~ '\^jh_t_/);
  for (const m of sql.matchAll(/SELECT format\('(?:GRANT|ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT)[^']*TO %I'[^\n]*runtime_user'\)\n(?:FROM|JOIN|WHERE)[\s\S]*?\\gexec/g)) {
    assert.doesNotMatch(m[0], /jh_t_/, '运行账号的授权语句不得覆盖账套 schema');
  }
  assert.match(sql, /CREATE OR REPLACE FUNCTION jh_erp_meta\.ensure_tenant_role\(p_schema text\)/);
  assert.match(sql, /SECURITY DEFINER SET search_path = pg_catalog, pg_temp/);
  assert.match(sql, /GRANT %I TO %I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE/);
  assert.match(sql, /NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS/);
  assert.match(sql, /REVOKE ALL ON FUNCTION jh_erp_meta\.ensure_tenant_role\(text\) FROM PUBLIC/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION jh_erp_meta\.ensure_tenant_role\(text\) TO %I', :'migrator_user'/);
  assert.match(sql, /tenant_isolation_ok/);
  // 元数据版本最后写入：隔离不变量失败则整个事务回滚、版本不变
  assert.ok(sql.indexOf('tenant_isolation_ok') < sql.indexOf('INSERT INTO jh_erp_meta.role_schema_metadata'));
  // 同一集群恢复到第二个库时不能整体撤销运行账号对账套角色的成员关系
  assert.match(sql, /AND NOT \(member\.rolname = :'runtime_user'\s+AND granted\.rolname ~ '\^jh_tr_/);
  assert.equal(JSON.parse(read('src/lib/role-schema-version.json')).expectedVersion, 7);
});

test('v2.1.55 provisioner / 兼容迁移器 / 归档维护都经 ensure_tenant_role() 授权，不再直接授予运行账号', () => {
  const prov = read('scripts/schema-provisioner.mjs');
  const provisionFn = prov.slice(prov.indexOf('async function provision('), prov.indexOf('async function rollback('));
  assert.match(provisionFn, /await ensureTenantRole\(c, schemaName\)/);
  assert.doesNotMatch(provisionFn, /TO \$\{role\}/);
  assert.doesNotMatch(provisionFn, /runtimeRole/);
  assert.match(prov, /REVOKE ALL ON SCHEMA \$\{qi\(archive\)\} FROM \$\{qi\(tenantRole\)\}/);
  const migrator = read('src/lib/prisma-migrator.ts');
  const create = migrator.slice(migrator.indexOf('export async function createTenantSchemaForRuntime'), migrator.indexOf('async function ensureTenantRoleWith'));
  assert.match(create, /ensureTenantRoleWith\(client, schemaName\)/);
  assert.doesNotMatch(create, /GRANT/);
  assert.match(read('scripts/archive-maint.mjs'), /SELECT jh_erp_meta\.ensure_tenant_role\(\$1\)/);
  assert.match(read('prisma/sync-tenant-columns.mjs'), /SELECT jh_erp_meta\.ensure_tenant_role\(\$1\)/);
  assert.match(read('src/lib/tenant.ts'), /await ensureTenantRoleAsMigrator\(schemaName\)/);
});

test('v2.1.55 账套备份/恢复只经该账套自己的连接池访问账套 schema', () => {
  const src = read('src/lib/tenant-backup.ts');
  assert.match(src, /await getPrismaForSchema\(schema\)\.\$transaction\(/);
  assert.match(src, /await getPrismaForSchema\(targetSchema\)\.\$transaction\(/);
  assert.doesNotMatch(src, /publicPrisma\.\$transaction\(/);
});

test('v2.1.55 启动自检：运行账号对账套 schema 有直接权限或无法切换账套角色时拒绝启动', () => {
  const check = read('scripts/check-role-schema.mjs');
  assert.match(check, /has_schema_privilege\(current_user, \$1, 'USAGE'\) AS direct/);
  assert.match(check, /pg_has_role\(current_user, \$2, 'SET'\) AS can_set/);
  assert.match(check, /pg_has_role\(current_user, \$2, 'USAGE'\) AS inherits/);
  assert.match(check, /process\.exitCode = 1/);
});

test('v2.1.55 非法账套名称 fail-closed：enterTenantSchema / getPrismaForSchema / 连接串都拒绝，不回退 public', () => {
  for (const bad of ['', 'PUBLIC', 'jh_t_x', 'jh_t_a"; drop', 'jh_d_abc_1234567890', 'pg_catalog']) {
    assert.throws(() => requireValidTenantSchema(bad), /非法的账套 schema/);
    assert.throws(() => enterTenantSchema(bad), /非法的账套 schema/);
    assert.throws(() => getPrismaForSchema(bad), /非法的账套 schema/);
    assert.throws(() => buildTenantDatabaseUrl(bad), /非法的账套 schema/);
  }
  assert.equal(requireValidTenantSchema('public'), 'public');
  assert.equal(requireValidTenantSchema('jh_t_shop_abc123'), 'jh_t_shop_abc123');
  const src = read('src/lib/prisma.ts');
  assert.doesNotMatch(src, /isValidTenantSchema\(schemaName\) \? schemaName : 'public'/);
  const auth = read('src/lib/auth.ts');
  assert.match(auth, /Object\.prototype\.hasOwnProperty\.call\(payload, 'tenantSchema'\)/);
  assert.match(auth, /hasTenantSchema && \(typeof payload\.tenantSchema !== 'string' \|\| !isValidTenantSchema\(payload\.tenantSchema\)\)/);
  assert.match(auth, /hasTenantSchema \? payload\.tenantSchema as string : 'public'/);
});
