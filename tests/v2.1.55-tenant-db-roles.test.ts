import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPgConnectionString, buildTenantDatabaseUrl, buildTenantSessionOptions, enterTenantSchema, getPrismaForSchema, requireValidTenantSchema, tenantRoleForSchema } from '../src/lib/prisma';
import { tenantLoginCredentials } from '../src/lib/tenant-login-credentials.mjs';

const read = (p: string) => readFileSync(p, 'utf8');
const TEST_SECRET = 'ab'.repeat(32);

test('v2.1.56 账套角色命名与凭据派生：非法名称、public 和非法密钥 fail-closed', () => {
  const databaseName = 'jh_erp_proto';
  const a = tenantLoginCredentials('jh_t_shop_abc123', TEST_SECRET, databaseName);
  assert.equal(tenantRoleForSchema('jh_t_shop_abc123', databaseName), a.roleName);
  assert.equal(tenantRoleForSchema('public'), null);
  assert.equal(tenantRoleForSchema('jh_t_x'), null);
  assert.equal(tenantRoleForSchema('jh_t_a"; drop'), null);
  assert.ok(tenantLoginCredentials(`jh_t_${'a'.repeat(40)}`, TEST_SECRET, databaseName).roleName.length <= 63);

  const b = tenantLoginCredentials('jh_t_other_abc123', TEST_SECRET, databaseName);
  const otherDatabase = tenantLoginCredentials('jh_t_shop_abc123', TEST_SECRET, 'jh_erp_restore');
  assert.match(a.password, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.password, b.password);
  assert.notEqual(a.roleName, otherDatabase.roleName);
  assert.notEqual(a.password, otherDatabase.password);
  assert.throws(() => tenantLoginCredentials('public', TEST_SECRET), /非法账套 Schema/);
  assert.throws(() => tenantLoginCredentials('jh_t_shop_abc123', 'short', databaseName), /64 位十六进制/);
});

test('v2.1.56 账套连接直接使用专属 LOGIN 凭据；PG session options 不再 SET ROLE', () => {
  const beforeSecret = process.env.ERP_TENANT_LOGIN_SECRET;
  const beforeUrl = process.env.DATABASE_URL;
  const beforeMigratorUrl = process.env.DATABASE_MIGRATOR_URL;
  process.env.ERP_TENANT_LOGIN_SECRET = TEST_SECRET;
  process.env.DATABASE_URL = 'postgresql://shared_runtime:runtime-password@db.example/jh_erp?schema=public&connection_limit=12';
  try {
    const tenantUrl = new URL(buildTenantDatabaseUrl('jh_t_shop_abc123'));
    const expected = tenantLoginCredentials('jh_t_shop_abc123', TEST_SECRET, 'jh_erp');
    assert.equal(tenantUrl.username, expected.roleName);
    assert.equal(tenantUrl.password, expected.password);
    assert.equal(tenantUrl.searchParams.get('schema'), 'jh_t_shop_abc123');
    assert.equal(tenantUrl.searchParams.get('connection_limit'), '12');

    const tenantPgUrl = new URL(buildPgConnectionString('jh_t_shop_abc123'));
    assert.equal(tenantPgUrl.username, expected.roleName);
    assert.equal(tenantPgUrl.password, expected.password);
    assert.equal(tenantPgUrl.searchParams.has('schema'), false);
    assert.equal(tenantPgUrl.searchParams.has('connection_limit'), false);

    const publicUrl = new URL(buildTenantDatabaseUrl('public'));
    assert.equal(publicUrl.username, 'shared_runtime');
    assert.equal(publicUrl.password, 'runtime-password');
    assert.equal(publicUrl.searchParams.get('schema'), 'public');
    const publicPgUrl = new URL(buildPgConnectionString('public'));
    assert.equal(publicPgUrl.username, 'shared_runtime');
    assert.equal(publicPgUrl.password, 'runtime-password');
    assert.equal(publicPgUrl.searchParams.has('schema'), false);
    assert.equal(publicPgUrl.searchParams.has('connection_limit'), false);

    assert.equal(buildTenantSessionOptions('jh_t_shop_abc123'), '-c search_path="jh_t_shop_abc123"');
    assert.equal(buildTenantSessionOptions('public'), '-c search_path="public"');
    assert.throws(() => buildTenantSessionOptions('jh_t_bad name'), /非法的账套 schema/);
    assert.throws(() => buildTenantSessionOptions(''), /非法的账套 schema/);
    const src = read('src/lib/prisma.ts');
    assert.match(src, /connectionString: buildPgConnectionString\(safe\)/);
    assert.doesNotMatch(src, /user: tenantCredentials\.roleName/);
    assert.match(src, /options: buildTenantSessionOptions\(safe\)/);
    assert.doesNotMatch(src, /role=jh_tr_|-c role=/);

    process.env.DATABASE_MIGRATOR_URL = 'postgresql://migrator:migrator-password@db.example/jh_erp';
    delete process.env.DATABASE_URL;
    assert.throws(() => buildTenantDatabaseUrl('jh_t_shop_abc123'), /DATABASE_URL 缺失/);
    assert.throws(() => buildPgConnectionString('jh_t_shop_abc123'), /DATABASE_URL 缺失/);
    process.env.DATABASE_URL = 'postgresql://shared_runtime:runtime-password@db.example/jh_erp?schema=public&connection_limit=12';

    delete process.env.ERP_TENANT_LOGIN_SECRET;
    assert.throws(() => buildTenantDatabaseUrl('jh_t_shop_abc123'), /ERP_TENANT_LOGIN_SECRET/);
    assert.throws(() => buildPgConnectionString('jh_t_shop_abc123'), /ERP_TENANT_LOGIN_SECRET/);
  } finally {
    if (beforeSecret === undefined) delete process.env.ERP_TENANT_LOGIN_SECRET;
    else process.env.ERP_TENANT_LOGIN_SECRET = beforeSecret;
    if (beforeUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = beforeUrl;
    if (beforeMigratorUrl === undefined) delete process.env.DATABASE_MIGRATOR_URL;
    else process.env.DATABASE_MIGRATOR_URL = beforeMigratorUrl;
  }
});

test('v2.1.56 角色 SQL：v7 SET-only 升级为独立 LOGIN，且 runtime 无成员资格', () => {
  const sql = read('database/roles/application-roles.sql');
  assert.doesNotMatch(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I\.%I TO %I'[^\n]*\n[^\n]*\n[^\n]*\nWHERE \(n\.nspname = 'public' OR n\.nspname ~ '\^jh_t_/);
  for (const m of sql.matchAll(/SELECT format\('(?:GRANT|ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT)[^']*TO %I'[^\n]*runtime_user'\)\n(?:FROM|JOIN|WHERE)[\s\S]*?\\gexec/g)) {
    assert.doesNotMatch(m[0], /jh_t_/, '运行账号的授权语句不得覆盖账套 schema');
  }
  assert.match(sql, /CREATE OR REPLACE FUNCTION jh_erp_meta\.ensure_tenant_role\(p_schema text, p_password text\)/);
  assert.match(sql, /SECURITY DEFINER SET search_path = pg_catalog, pg_temp/);
  assert.match(sql, /ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L/);
  assert.match(sql, /DROP FUNCTION IF EXISTS jh_erp_meta\.ensure_tenant_role\(text\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION jh_erp_meta\.ensure_tenant_role\(text, text\) FROM PUBLIC/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION jh_erp_meta\.ensure_tenant_role\(text, text\) TO %I', :'migrator_user'/);
  assert.match(sql, /jh_erp_meta\.hmac_sha256/);
  assert.match(sql, /tenant_login_password/);
  assert.match(sql, /jh-erp-tenant-db-login-v2:/);
  assert.match(sql, /tenant_role_marker\(\)/);
  assert.match(sql, /substr\(encode\(sha256\(convert_to\(current_database\(\), 'UTF8'\)\), 'hex'\), 1, 16\)/);
  assert.match(sql, /has_schema_privilege\(:'runtime_user', n\.oid, 'USAGE'\)/);
  assert.match(sql, /OR pg_has_role\(:'runtime_user', jh_erp_meta\.tenant_role_name\(n\.nspname\), 'SET'\)/);
  assert.match(sql, /tenant_isolation_ok/);
  assert.match(sql, /NOLOGIN PASSWORD NULL/);
  assert.match(sql, /WHERE m\.rolname = v_role OR g\.rolname = v_role/);
  assert.ok(sql.indexOf('tenant_isolation_ok') < sql.indexOf('INSERT INTO jh_erp_meta.role_schema_metadata'));
  assert.equal(JSON.parse(read('src/lib/role-schema-version.json')).expectedVersion, 8);
});

test('v2.1.56 provisioner / 兼容迁移器 / 归档维护均调用有凭据参数的角色生命周期函数', () => {
  const prov = read('scripts/schema-provisioner.mjs');
  const provisionFn = prov.slice(prov.indexOf('async function provision('), prov.indexOf('async function rollback('));
  assert.match(provisionFn, /await ensureTenantRole\(c, schemaName\)/);
  assert.doesNotMatch(provisionFn, /TO \$\{role\}/);
  assert.doesNotMatch(provisionFn, /runtimeRole/);
  assert.match(prov, /tenantLoginCredentials\(schemaName, tenantLoginSecret, tenantDatabaseName\)/);
  assert.match(prov, /await disableTenantRole\(c, schemaName\)/);
  assert.match(prov, /REVOKE ALL ON SCHEMA \$\{qi\(archive\)\} FROM \$\{qi\(tenantRole\)\}/);

  const migrator = read('src/lib/prisma-migrator.ts');
  const create = migrator.slice(migrator.indexOf('export async function createTenantSchemaForRuntime'), migrator.indexOf('async function ensureTenantRoleWith'));
  assert.match(create, /ensureTenantRoleWith\(client, schemaName\)/);
  assert.doesNotMatch(create, /GRANT/);
  assert.match(migrator, /await disableTenantRoleWith\(client, schemaName\)/);
  assert.match(migrator, /await ensureTenantRoleWith\(client, schemaName\)/);
  assert.match(migrator, /tenantRoleName\(schemaName, migratorDatabaseName\(\)\)/);
  assert.match(read('scripts/archive-maint.mjs'), /SELECT jh_erp_meta\.ensure_tenant_role\(\$1, \$2\)/);
  assert.match(read('prisma/sync-tenant-columns.mjs'), /SELECT jh_erp_meta\.ensure_tenant_role\(\$1, \$2\)/);
  assert.match(read('src/lib/tenant.ts'), /await ensureTenantRoleAsMigrator\(schemaName\)/);
});

test('v2.1.56 账套备份/恢复只经该账套自己的 LOGIN 连接池访问账套 schema', () => {
  const src = read('src/lib/tenant-backup.ts');
  assert.match(src, /await getPrismaForSchema\(schema\)\.\$transaction\(/);
  assert.match(src, /await getPrismaForSchema\(targetSchema\)\.\$transaction\(/);
  assert.doesNotMatch(src, /publicPrisma\.\$transaction\(/);
});

test('v2.1.56 启动自检要求独立 LOGIN、无成员关系且 runtime 不可 SET ROLE', () => {
  const check = read('scripts/check-role-schema.mjs');
  assert.match(check, /expectedVersion >= 8/);
  assert.match(check, /role\.rolcanlogin/);
  assert.match(check, /pg_has_role\(current_user, role\.rolname, 'SET'\)/);
  assert.match(check, /has_memberships/);
  assert.match(check, /other_schema_usage/);
  assert.doesNotMatch(check, /\bcan_set\b|运行账号无法切换到账套角色/);
  assert.match(check, /process\.exitCode = 1/);
});

test('v2.1.56 非法账套名称 fail-closed：enterTenantSchema / getPrismaForSchema / 连接串都拒绝', () => {
  for (const bad of ['', 'PUBLIC', 'jh_t_x', 'jh_t_a"; drop', 'jh_d_abc_1234567890', 'pg_catalog']) {
    assert.throws(() => requireValidTenantSchema(bad), /非法的账套 schema/);
    assert.throws(() => enterTenantSchema(bad), /非法的账套 schema/);
    assert.throws(() => getPrismaForSchema(bad), /非法的账套 schema/);
    assert.throws(() => buildTenantDatabaseUrl(bad), /非法的账套 schema/);
  }
  assert.equal(requireValidTenantSchema('public'), 'public');
  assert.equal(requireValidTenantSchema('jh_t_shop_abc123'), 'jh_t_shop_abc123');
  const auth = read('src/lib/auth.ts');
  assert.match(auth, /Object\.prototype\.hasOwnProperty\.call\(payload, 'tenantSchema'\)/);
  assert.match(auth, /!hasTenantSchema \|\| typeof payload\.tenantSchema !== 'string' \|\| !isValidTenantSchema\(payload\.tenantSchema\)/);
  assert.doesNotMatch(auth, /payload\.tenantSchema as string : 'public'/);
  assert.match(auth, /if \(!isValidTenantSchema\(parsed\.tenantSchema\)\) return null/);
});
