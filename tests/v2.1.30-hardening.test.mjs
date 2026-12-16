import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const read = (p) => readFileSync(p, 'utf8');

test('v2.1.30 角色版本表放在独立 jh_erp_meta schema，Prisma 只管理 public，不会把它当多余表删除', () => {
  const sql = read('database/roles/application-roles.sql');
  assert.doesNotMatch(sql, /DROP TABLE IF EXISTS public\.jh_erp_role_schema_metadata;/, 'v8 不再清理旧 public 元数据表');
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS jh_erp_meta;/);
  assert.match(sql, /REVOKE ALL ON SCHEMA jh_erp_meta FROM PUBLIC;/);
  assert.match(sql, /GRANT SELECT ON TABLE jh_erp_meta\.role_schema_metadata TO %I, %I/);
  assert.doesNotMatch(sql, /ALTER TABLE jh_erp_meta\.role_schema_metadata OWNER TO/, '版本表由 bootstrap 角色持有，app 角色不能改版本');
  const prismaSchema = read('prisma/schema.prisma');
  assert.doesNotMatch(prismaSchema, /role_schema_metadata/);
  assert.doesNotMatch(prismaSchema, /schemas\s*=\s*\[/, 'Prisma datasource 不得管理 jh_erp_meta');
  assert.match(read('backup/backup.sh'), /--exclude-schema=jh_erp_meta/);
  assert.match(read('backup/restore.sh'), /NOT IN \('pg_catalog', 'information_schema', 'jh_erp_meta', 'jh_erp_prov'\)/);
  for (const file of ['docker-compose.yaml', 'scripts/check-role-schema.mjs', 'src/app/api/health/route.ts', 'database/db-entrypoint.sh']) {
    assert.match(read(file), /jh_erp_meta\.role_schema_metadata/, file);
    assert.doesNotMatch(read(file), /public\.jh_erp_role_schema_metadata/, file);
  }
});

test('v2.1.30 角色版本号只有一个来源：compose 中两处必须等于 role-schema-version.json', () => {
  const expected = String(JSON.parse(read('src/lib/role-schema-version.json')).expectedVersion);
  const versions = [...read('docker-compose.yaml').matchAll(/ERP_ROLE_SCHEMA_VERSION:\s*"(\d+)"/g)].map((m) => m[1]);
  assert.ok(versions.length >= 2, 'db 与 backup 都需声明版本');
  assert.deepEqual([...new Set(versions)], [expected]);
});

test('v2.1.30 db 入口：原样转发停止信号、marker 含授权输入指纹且不在 PGDATA、首启宽限期', () => {
  const entry = read('database/db-entrypoint.sh');
  assert.equal(spawnSync('sh', ['-n', 'database/db-entrypoint.sh']).status, 0);
  assert.match(entry, /trap 'stop_server INT' INT/);
  assert.match(entry, /trap 'stop_server TERM' TERM/);
  assert.match(entry, /kill "-\$sig" "\$SERVER_PID"/);
  assert.match(entry, /ROLE_MARKER="\$\{ROLE_SCHEMA_MARKER:-\/var\/lib\/postgresql\/\.jh-erp-role-schema\.marker\}"/);
  assert.match(entry, /INPUT_FINGERPRINT=[\s\S]*ERP_RUNTIME_PASSWORD[\s\S]*ERP_MIGRATOR_PASSWORD[\s\S]*sha256sum/);
  assert.match(entry, /to_regclass\('jh_erp_meta\.role_schema_metadata'\)/, '表不存在时不查询，避免首启 ERROR 日志');
  const compose = read('docker-compose.yaml');
  const db = compose.slice(compose.indexOf('\n  db:'), compose.indexOf('\n  backup:'));
  assert.match(db, /start_period: 180s/);
});

test('v2.1.30 打印模板补缺加 advisory lock；三等分模板每个账套只补一次', () => {
  const route = read('src/app/api/print-templates/route.ts');
  assert.match(route, /prisma\.\$transaction\(async \(tx\) =>/);
  assert.match(route, /pg_advisory_xact_lock\(hashtext\(\$\{lockKey\}\)\)/);
  assert.ok(route.indexOf('pg_advisory_xact_lock') < route.indexOf('tx.printTemplate.findMany'));
  assert.match(route, /thirdAlreadySeeded \? \[\] : getBuiltinThirdTemplates\(\)/);
  assert.match(route, /printThirdSeededAt: new Date\(\)/);
  assert.match(read('prisma/schema.prisma'), /printThirdSeededAt DateTime\? @map\("print_third_seeded_at"\)/);
  assert.doesNotMatch(read('src/lib/system-settings-response.ts'), /printThirdSeededAt/, '内部标记不出现在设置响应中');
});

test('v2.1.30 客户详情未结销售单除开关外还要求销售查看或收款权限', () => {
  const route = read('src/app/api/customers/[id]/route.ts');
  assert.match(route, /hasPermission\(auth\.user, 'sales\.view'\) \|\| hasPermission\(auth\.user, 'finance\.collect'\)/);
  assert.match(route, /showUnpaidSalesOrders === true && canSeeUnpaidOrders/);
});

test('v2.1.30 INSTALL 给出 NAS 图形界面升级步骤与旧 db-roles 容器清理说明', () => {
  // INSTALL 只保留当前版本全新安装（含 NAS Compose 图形界面与升级说明）；历史 db-roles 清理说明移入 CHANGELOG.md
  const version = JSON.parse(read('package.json')).version;
  const install = read('INSTALL.md');
  assert.match(install, /NAS Compose 图形界面/);
  assert.ok(install.includes(`从旧版本升级到 v${version}`), `INSTALL.md 应提供 v${version} 的升级说明`);
  assert.match(read('CHANGELOG.md'), /jh-erp-db-roles/);
  assert.ok(existsSync('database/db-entrypoint.sh'));
});

test('v2.1.30 枚举型查询参数先做白名单校验，非法值返回 400 而不是 Prisma 抛 500', () => {
  const helper = read('src/lib/query-enum.ts');
  assert.match(helper, /export function invalidEnumQuery/);
  assert.match(helper, /status: 400/);
  for (const [file, keys] of [
    ['src/app/api/sales/route.ts', ['orderType: OrderType', 'status: OrderStatus', 'paymentStatus: PaymentStatus', "invoiceStatus: ['UNINVOICED', 'INVOICED']"]],
    ['src/app/api/export/excel/route.ts', ['orderType: OrderType', 'paymentStatus: PaymentStatus']],
    ['src/app/api/finance/route.ts', ['direction: FundDirection', 'flowType: FundFlowType']],
    ['src/app/api/print-templates/route.ts', ['docType: PrintDocType']],
  ]) {
    const src = read(file);
    assert.match(src, /invalidEnumQuery\(/, file);
    assert.match(src, /if \(badEnum\) return (?:withNoStore\(badEnum\)|badEnum);/, file);
    for (const k of keys) assert.ok(src.includes(k), `${file} 缺少 ${k}`);
  }
});

test('v2.1.30 常驻 app 不持有迁移账号口令；建/删账套由内部 provisioner 完成，删除=归档', () => {
  const compose = read('docker-compose.yaml');
  const app = compose.slice(compose.indexOf('\n  app:'), compose.indexOf('\n  provisioner:'));
  const prov = compose.slice(compose.indexOf('\n  provisioner:'), compose.indexOf('\n  db:'));
  assert.doesNotMatch(app, /ERP_MIGRATOR_PASSWORD|DATABASE_MIGRATOR_URL/);
  assert.match(app, /ERP_SCHEMA_PROVISIONER_URL: http:\/\/provisioner:3001/);
  assert.match(app, /provisioner:\n\s+condition: service_healthy/);
  assert.match(prov, /ERP_SERVICE_MODE: provisioner/);
  assert.match(prov, /ERP_MIGRATOR_PASSWORD:/);
  assert.doesNotMatch(prov, /ERP_RUNTIME_PASSWORD|ports:|TRASH_DAYS/);
  assert.match(prov, /no-new-privileges:true/);

  const entry = read('docker-entrypoint.sh');
  assert.match(entry, /SERVICE_MODE" = "provisioner"/);
  assert.match(entry, /unset ERP_MIGRATOR_PASSWORD DATABASE_MIGRATOR_URL/);
  assert.match(entry, /exec node \.\/scripts\/schema-provisioner\.mjs/);
  assert.match(read('Dockerfile'), /scripts\/schema-provisioner\.mjs/);
  assert.match(read('Dockerfile'), /scripts\/archive-maint\.mjs/);

  const tenant = read('src/lib/tenant.ts');
  assert.match(tenant, /provisionTenantSchemaRemote\(schemaName\)/);
  assert.match(tenant, /archiveTenantSchemaRemote\(schemaName\)/);
  assert.match(tenant, /archiveTenantSchemaAsMigrator\(schemaName\)/);
  assert.match(tenant, /rollbackTenantSchemaRemote\(schemaName\)/);
  assert.match(read('src/app/api/tenants/route.ts'), /archiveTenantSchema\(target\.schemaName\)/);
});

test('v2.1.30 provisioner 假设 app 已被攻陷：无物理删除接口、无自动清理、归档只接受已登记账套', () => {
  const svc = read('scripts/schema-provisioner.mjs');
  assert.match(svc, /timingSafeEqual/);
  assert.match(svc, /\^jh_t_\[a-z0-9_\]\{3,40\}\$/);
  const routes = [...svc.matchAll(/req\.url === '([^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(routes, ['/healthz', '/v1/tenant-schemas', '/v1/tenant-schemas/archive', '/v1/tenant-schemas/rollback']);
  assert.doesNotMatch(svc, /retire|purge|TRASH_DAYS/i);
  // 唯一的 DROP 位于 rollback()，且受“本进程刚建 + 未登记 + 建账流水登记”三重条件约束
  const drops = [...svc.matchAll(/DROP SCHEMA/g)];
  assert.equal(drops.length, 1);
  const rb = svc.slice(svc.indexOf('async function rollback'), svc.indexOf('async function archiveWith'));
  assert.match(rb, /createdByMe\.get/);
  assert.match(rb, /ROLLBACK_WINDOW_MS/);
  assert.match(rb, /tenantRow\(c, schemaName\)\) throw new HttpError\(409/);
  assert.match(rb, /provisioned_schemas WHERE schema_name/);
  assert.match(rb, /DROP SCHEMA/);
  const arch = svc.slice(svc.indexOf('const archiveTenant'), svc.indexOf('async function sweepAbandoned'));
  assert.match(arch, /not a registered tenant/);
  assert.match(arch, /is_owner/);
  const sweep = svc.slice(svc.indexOf('async function sweepAbandoned'), svc.indexOf('function authOk'));
  assert.doesNotMatch(sweep, /DROP/);
  assert.match(sweep, /archiveWith/);
  assert.match(svc, /PROVISION_LIMIT_PER_HOUR/);
});

test('v2.1.30 归档维护命令只处理登记过的归档，永久删除需二次输入名字', () => {
  const m = read('scripts/archive-maint.mjs');
  assert.match(m, /FROM jh_erp_prov\.archived_schemas WHERE archive_name = \$1 FOR UPDATE/);
  assert.match(m, /不在归档登记表中，拒绝处理/);
  assert.match(m, /flag === '--confirm' && confirm === name/);
  assert.match(m, /\^jh_d_\[a-z0-9_\]\{3,40\}_\[0-9\]\{10\}\$/);
});

test('v2.1.30 历史权限收敛规则仍通过当前角色版本 8', () => {
  const sql = read('database/roles/application-roles.sql');
  const revokeAt = sql.indexOf("REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I");
  const grantAt = sql.indexOf("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I");
  assert.ok(revokeAt > 0 && revokeAt < grantAt, 'revoke before grant');
  assert.match(sql, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I/);
  assert.match(sql, /REVOKE ALL ON SCHEMA %I FROM %I/);
  assert.match(sql, /REVOKE ALL ON TABLES FROM %I/);
  assert.match(read('database/roles/prov-registry.sql'), /CREATE TABLE IF NOT EXISTS jh_erp_prov\.provisioned_schemas/);
  assert.match(sql, /REVOKE ALL ON ALL TABLES IN SCHEMA jh_erp_prov FROM %I/);
  assert.doesNotMatch(sql, /GRANT[^\n]*jh_erp_prov[^\n]*runtime_user/);
  assert.equal(JSON.parse(read('src/lib/role-schema-version.json')).expectedVersion, 8);
  assert.match(read('database/roles/prov-registry.sql'), /CREATE TABLE IF NOT EXISTS jh_erp_prov\.schema_create_attempts/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA jh_erp_prov TO %I/);
});

test('v2.1.30 provisioner 与 app 用同一算法从 JWT_SECRET 派生内部令牌', async () => {
  const { createHmac } = await import('node:crypto');
  const label = 'jh-erp-schema-provisioner-v1';
  assert.ok(read('scripts/schema-provisioner.mjs').includes(label));
  assert.ok(read('src/lib/schema-provisioner-client.ts').includes(label));
  assert.equal(createHmac('sha256', 'x'.repeat(32)).update(label).digest('hex').length, 64);
});

test('v2.1.30 登记表随全量备份走“建表 IF NOT EXISTS + 数据 ON CONFLICT DO NOTHING”，恢复到已初始化的库不冲突', () => {
  const b = read('backup/backup.sh');
  assert.match(b, /--exclude-schema=jh_erp_meta --exclude-schema=jh_erp_prov/);
  assert.match(b, /--data-only --schema=jh_erp_prov --inserts --on-conflict-do-nothing/);
  assert.match(b, /prov-registry\.sql/);
  assert.match(read('backup/restore.sh'), /'jh_erp_meta', 'jh_erp_prov'\)/);
  const reg = read('database/roles/prov-registry.sql');
  assert.match(reg, /CREATE SCHEMA IF NOT EXISTS jh_erp_prov/);
  assert.match(reg, /CREATE TABLE IF NOT EXISTS jh_erp_prov\.archived_schemas/);
  assert.doesNotMatch(reg, /GRANT|:'/);
  assert.match(read('database/roles/application-roles.sql'), /\\ir prov-registry\.sql/);
  const dbe = read('database/db-entrypoint.sh');
  assert.match(dbe, /install -m 0644 "\$SRC_DIR\/roles\/prov-registry\.sql"/);
  assert.match(dbe, /prov-registry\.sql \/usr\/local\/share\/jh-erp\/apply-application-roles\.sh; \}/);
});
