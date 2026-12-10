import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('v2.1.31 app 默认 fail-closed，旧单容器必须显式 opt-in', () => {
  const entry = read('docker-entrypoint.sh');
  assert.match(entry, /缺少 ERP_SCHEMA_PROVISIONER_URL[\s\S]*ERP_ALLOW_LEGACY_SINGLE_CONTAINER=1/);
  assert.match(entry, /ERP_ALLOW_LEGACY_SINGLE_CONTAINER:-false/);
  assert.match(entry, /unset ERP_MIGRATOR_PASSWORD DATABASE_MIGRATOR_URL/);
  assert.match(entry, /ERP_SCHEMA_PROVISIONER_URL/);

  const compose = read('docker-compose.yml');
  const app = compose.slice(compose.indexOf('\n  app:'), compose.indexOf('\n  provisioner:'));
  const provisioner = compose.slice(compose.indexOf('\n  provisioner:'), compose.indexOf('\n  db:'));
  assert.match(app, /ERP_SCHEMA_PROVISIONER_URL: http:\/\/provisioner:3001/);
  assert.doesNotMatch(app, /ERP_MIGRATOR_PASSWORD|DATABASE_MIGRATOR_URL/);
  assert.match(app, /provisioner:\n\s+condition: service_healthy/);
  assert.match(provisioner, /ERP_MIGRATOR_PASSWORD:/);
  assert.doesNotMatch(provisioner, /ports:/);

  const install = read('INSTALL.md');
  assert.match(install, /纯 Docker[\s\S]*先启动同镜像 provisioner[\s\S]*再启动 app/);
  assert.match(install, /app 环境中不得出现 `ERP_MIGRATOR_PASSWORD` 或 `DATABASE_MIGRATOR_URL`/);
});

test('ExcelJS is externalized for the Node server so unzipper optional S3 SDK stays lazy', () => {
  const nextConfig = read('next.config.ts');
  assert.match(nextConfig, /serverExternalPackages:\s*\[\s*['"]exceljs['"]\s*\]/);
  assert.match(nextConfig, /optional S3-only AWS SDK require/);
  assert.match(read('src/app/api/customers/import/route.ts'), /import ExcelJS from 'exceljs'/);
});

test('tenant registration advisory lock returns a Prisma-decodable value', () => {
  const tenant = read('src/lib/tenant.ts');
  assert.match(tenant, /pg_advisory_xact_lock\(hashtext\('jh-erp-tenant-lifecycle'\), hashtext\(\$\{schemaName\}\)\) IS NOT NULL AS lock_acquired/);
});

test('恢复允许 bootstrap owner 与 legacy owner 不同，但 unknown owner 仍 fail-closed', () => {
  const sql = read('database/roles/application-roles.sql');
  assert.match(sql, /bootstrap_user/);
  assert.match(sql, /LEGACY_DATABASE_USER, POSTGRES_USER \(bootstrap\), or ERP_MIGRATOR_USER/);
  assert.match(sql, /NOT IN \(SELECT oid FROM pg_roles WHERE rolname IN \(:'legacy_user', :'migrator_user', :'bootstrap_user'\)\)/);
  assert.match(read('backup/restore.sh'), /POSTGRES_USER="\$\{PGUSER:-\}"/);
  assert.match(read('backup/restore.sh'), /LEGACY_DATABASE_USER="\$\{LEGACY_DATABASE_USER:-\$\{PGUSER:-\}\}"/);
  assert.match(sql, /ALTER TABLE %I\.%I OWNER TO %I/);
  assert.match(sql, /ALTER SCHEMA %I OWNER TO %I/);
});

test('角色版本 6 收敛 migrator 与 bootstrap 的全局及 schema PUBLIC 默认权限', () => {
  const sql = read('database/roles/application-roles.sql');
  for (const objectType of ['TABLES', 'SEQUENCES', 'FUNCTIONS', 'TYPES']) {
    assert.match(sql, new RegExp(`ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON ${objectType} FROM PUBLIC`));
    assert.match(sql, new RegExp(`IN SCHEMA %I REVOKE ALL ON ${objectType} FROM PUBLIC`));
  }
  assert.match(read('scripts/schema-provisioner.mjs'), /ALTER DEFAULT PRIVILEGES IN SCHEMA \$\{qi\(archive\)\} REVOKE ALL ON \$\{objectType\} FROM PUBLIC, \$\{qi\(runtimeRole\)\}/);
  assert.match(read('src/lib/prisma-migrator.ts'), /ALTER DEFAULT PRIVILEGES IN SCHEMA \$\{a\} REVOKE ALL ON \$\{objectType\} FROM PUBLIC, \$\{runtime\}/);
  assert.equal(JSON.parse(read('src/lib/role-schema-version.json')).expectedVersion, 7);
  assert.match(read('docker-compose.yml'), /ERP_ROLE_SCHEMA_VERSION: "7"/);
  assert.match(read('tests/v2.1.25-deploy.test.mjs'), /expected\.expectedVersion, 7/);
});

test('租户创建/登记/回滚/归档锁顺序一致；物理回滚仅限空 schema，归档与租户行删除原子提交', () => {
  const service = read('scripts/schema-provisioner.mjs');
  const tenant = read('src/lib/tenant.ts');
  const migrator = read('src/lib/prisma-migrator.ts');
  const archive = read('scripts/archive-maint.mjs');
  assert.match(service.slice(service.indexOf('async function provision'), service.indexOf('async function rollback')), /pg_advisory_xact_lock/);
  assert.match(tenant, /pg_advisory_xact_lock[\s\S]*SELECT EXISTS \(SELECT 1 FROM pg_namespace/);
  const rollback = service.slice(service.indexOf('async function rollback'), service.indexOf('async function archiveWith'));
  assert.match(rollback, /createdByMe\.get/);
  assert.match(rollback, /ROLLBACK_WINDOW_MS/);
  assert.match(rollback, /provisioned_schemas WHERE schema_name/);
  assert.match(rollback, /AS has_objects/);
  assert.match(rollback, /DROP SCHEMA \$\{qi\(schemaName\)\}`/);
  assert.doesNotMatch(rollback, /CASCADE/);
  const archiveTx = service.slice(service.indexOf('const archiveTenant'), service.indexOf('async function sweepAbandoned'));
  assert.match(archiveTx, /pg_advisory_xact_lock/);
  assert.match(archiveTx, /LOCK TABLE public\.tenants IN SHARE ROW EXCLUSIVE MODE/);
  assert.ok(archiveTx.indexOf('archiveWith(c, schemaName') < archiveTx.indexOf('DELETE FROM public\.tenants'));
  assert.match(archiveTx, /tenant registry changed during archive; transaction rolled back/);
  assert.match(service.slice(service.indexOf('async function sweepAbandoned'), service.indexOf('function authOk')), /pg_advisory_xact_lock[\s\S]*LOCK TABLE public\.tenants IN SHARE MODE/);
  assert.match(migrator, /legacyCreatedSchemas/);
  assert.match(migrator, /schema 非空，拒绝物理删除/);
  const legacyArchive = migrator.slice(migrator.indexOf('export async function archiveTenantSchemaAsMigrator'));
  assert.match(legacyArchive, /pg_advisory_xact_lock[\s\S]*LOCK TABLE public\.tenants IN SHARE ROW EXCLUSIVE MODE/);
  assert.match(archive, /pg_advisory_xact_lock[\s\S]*LOCK TABLE public\.tenants IN SHARE ROW EXCLUSIVE MODE/);
  assert.match(archive, /Per-object manual ACLs are not a supported configuration/);
  assert.match(archive, /ALTER DEFAULT PRIVILEGES IN SCHEMA/);
});

test('归档与恢复使用 PostgreSQL 支持的逐类型 ACL 语法', () => {
  const provisioner = read('scripts/schema-provisioner.mjs');
  const archive = read('scripts/archive-maint.mjs');
  const migrator = read('src/lib/prisma-migrator.ts');
  assert.doesNotMatch(provisioner, /REVOKE USAGE ON ALL TYPES/);
  assert.match(provisioner, /async function revokeSchemaTypeUsage/);
  assert.match(provisioner, /REVOKE USAGE ON TYPE \$\{qi\(schemaName\)\}\.\$\{qi\(typname\)\}/);
  assert.doesNotMatch(archive, /USAGE ON ALL TYPES/);
  assert.match(archive, /async function schemaTypes/);
  assert.match(archive, /REVOKE USAGE ON TYPE \$\{qi\(target\)\}\.\$\{qi\(typname\)\}/);
  // v2.1.55（角色版本 7）：恢复后的授权改由 jh_erp_meta.ensure_tenant_role() 授予账套角色，不再直接授予运行账号
  assert.doesNotMatch(archive, /GRANT USAGE ON TYPE \$\{qi\(target\)\}\.\$\{qi\(typname\)\} TO \$\{role\}/);
  assert.match(archive, /jh_erp_meta\.ensure_tenant_role\(\$1\)/);
  assert.doesNotMatch(migrator, /USAGE ON ALL TYPES/);
  assert.match(migrator, /FROM pg_type t JOIN pg_namespace n[\s\S]*?WHERE n\.nspname = \$1[\s\S]*?REVOKE USAGE ON TYPE \$\{a\}\.\$\{quoteIdentifier\(typname\)\}/);
});
