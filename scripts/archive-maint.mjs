// v2.1.30：已归档账套的维护命令。只能由维护人员在受信主机上、在 provisioner 容器终端里运行：
//   node scripts/archive-maint.mjs list
//   node scripts/archive-maint.mjs restore <归档名>                 恢复为正式账套（schema 改回原名、恢复运行账号权限、重新登记）
//   node scripts/archive-maint.mjs purge <归档名> --confirm <归档名> 永久删除（不可恢复）
// 只处理 jh_erp_prov.archived_schemas 中登记过的归档；名字对不上、未登记的 schema 一律拒绝。
import { createRequire } from 'node:module';
import { tenantDatabaseNameFromUrl, tenantLoginCredentials, tenantRoleName } from '../src/lib/tenant-login-credentials.mjs';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const ARCHIVE_RE = /^jh_d_[a-z0-9_]{3,40}_[0-9]{10}$/;
const PRISMA_ONLY_PARAMS = ['schema', 'connection_limit', 'pool_timeout', 'connect_timeout', 'pgbouncer', 'statement_cache_size'];
const qi = (v) => `"${String(v).replace(/"/g, '""')}"`;
async function schemaTypes(c, schemaName) {
  return (await c.query(
    `SELECT t.typname
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1
        AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
        AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
      ORDER BY t.typname`,
    [schemaName],
  )).rows;
}
function die(msg, code = 1) { console.error(`[归档维护] ${msg}`); process.exit(code); }
let raw = process.env.DATABASE_MIGRATOR_URL || '';
if (!raw && process.env.ERP_MIGRATOR_USER && process.env.ERP_MIGRATOR_PASSWORD) {
  const host = process.env.POSTGRES_HOST || 'db';
  const port = process.env.POSTGRES_PORT || '5432';
  const db = process.env.POSTGRES_DB || 'jh_erp';
  raw = `postgresql://${encodeURIComponent(process.env.ERP_MIGRATOR_USER)}:${encodeURIComponent(process.env.ERP_MIGRATOR_PASSWORD)}@${host}:${port}/${encodeURIComponent(db)}`;
}
if (!raw) die('请在 provisioner 容器内运行（需要迁移账号环境变量）');
const url = new URL(raw);
const tenantDatabaseName = tenantDatabaseNameFromUrl(url.toString());
for (const k of PRISMA_ONLY_PARAMS) url.searchParams.delete(k);
const runtimeRole = (process.env.ERP_RUNTIME_USER || '').trim();

const [cmd, name, flag, confirm] = process.argv.slice(2);
const c = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
await c.connect();
try {
  if (cmd === 'list' || !cmd) {
    const rows = (await c.query(
      `SELECT a.archive_name, a.original_schema, a.reason, a.archived_at,
              a.tenant_row->>'account_code' AS account_code, a.tenant_row->>'shop_name' AS shop_name,
              EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = a.archive_name) AS present
         FROM jh_erp_prov.archived_schemas a ORDER BY a.archived_at`,
    )).rows;
    if (!rows.length) console.log('没有已归档的账套。');
    for (const r of rows) {
      console.log(`${r.archive_name}  原账套=${r.account_code || '-'}（${r.shop_name || '-'}）  原空间=${r.original_schema}  原因=${r.reason}  归档时间=${r.archived_at.toISOString()}${r.present ? '' : '  [schema 已不存在]'}`);
    }
  } else if (cmd === 'restore' || cmd === 'purge') {
    if (!ARCHIVE_RE.test(name || '')) die('归档名格式不正确（应为 jh_d_..._时间戳，可先执行 list 查看）');
    if (cmd === 'purge' && !(flag === '--confirm' && confirm === name)) die(`永久删除需要再次输入归档名：purge ${name} --confirm ${name}`);
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', name]);
    const a = (await c.query('SELECT * FROM jh_erp_prov.archived_schemas WHERE archive_name = $1 FOR UPDATE', [name])).rows[0];
    if (!a) { await c.query('ROLLBACK'); die('该名字不在归档登记表中，拒绝处理（不会删除未登记的 schema）'); }
    const present = (await c.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [name])).rowCount > 0;
    if (cmd === 'purge') {
      await c.query('LOCK TABLE public.tenants IN SHARE ROW EXCLUSIVE MODE');
      if (present) await c.query(`DROP SCHEMA ${qi(name)} CASCADE`);
      await c.query('DELETE FROM jh_erp_prov.archived_schemas WHERE archive_name = $1', [name]);
      await c.query('COMMIT');
      console.log(`已永久删除归档 ${name}。`);
    } else {
      if (!present) { await c.query('ROLLBACK'); die('归档 schema 已不存在，无法恢复'); }
      if (!runtimeRole) { await c.query('ROLLBACK'); die('ERP_RUNTIME_USER 未设置'); }
      const target = a.original_schema;
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', target]);
      await c.query('LOCK TABLE public.tenants IN SHARE ROW EXCLUSIVE MODE');
      if ((await c.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [target])).rowCount) { await c.query('ROLLBACK'); die(`原空间名 ${target} 已被占用，无法恢复`); }
      const row = a.tenant_row;
      let keepRow = false;
      if (!row) { await c.query('ROLLBACK'); die('这是建账半途失败留下的空壳（没有账套登记信息），不能恢复为账套；确认无用后可 purge'); }
      {
        const clash = (await c.query('SELECT id, schema_name FROM public.tenants WHERE id = $1 OR account_code = $2 OR schema_name = $3 OR (email IS NOT NULL AND email = $4)', [row.id, row.account_code, target, row.email])).rows;
        // 登记行还在（只有 schema 被归档）时直接沿用；被别的账套占用则拒绝。
        keepRow = clash.length === 1 && clash[0].id === row.id && clash[0].schema_name === target;
        if (clash.length && !keepRow) { await c.query('ROLLBACK'); die(`主账号标识 ${row.account_code} 或邮箱已被其他账套使用，无法自动恢复`); }
      }
      const role = qi(runtimeRole);
      await c.query(`ALTER SCHEMA ${qi(name)} RENAME TO ${qi(target)}`);
      const typeRows = await schemaTypes(c, target);
      // Per-object manual ACLs are not a supported configuration: restore converges to the canonical ERP grants.
      await c.query(`REVOKE ALL ON SCHEMA ${qi(target)} FROM PUBLIC, ${role}`);
      await c.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${qi(target)} FROM PUBLIC, ${role}`);
      await c.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${qi(target)} FROM PUBLIC, ${role}`);
      await c.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${qi(target)} FROM PUBLIC, ${role}`);
      for (const { typname } of typeRows) {
        await c.query(`REVOKE USAGE ON TYPE ${qi(target)}.${qi(typname)} FROM PUBLIC, ${role}`);
      }
      await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${qi(target)} REVOKE ALL ON TABLES FROM PUBLIC, ${role}`);
      await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${qi(target)} REVOKE ALL ON SEQUENCES FROM PUBLIC, ${role}`);
      await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${qi(target)} REVOKE ALL ON FUNCTIONS FROM PUBLIC, ${role}`);
      await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${qi(target)} REVOKE ALL ON TYPES FROM PUBLIC, ${role}`);
      if (!keepRow) {
        await c.query('INSERT INTO public.tenants SELECT * FROM jsonb_populate_record(NULL::public.tenants, $1::jsonb)', [JSON.stringify({ ...row, is_active: true })]);
      }
      // v2.1.56：恢复登记行后，以当前租户密钥启用该账套独立 LOGIN 角色并重新授权。
      const { password } = tenantLoginCredentials(target, undefined, tenantDatabaseName);
      const ensured = await c.query('SELECT jh_erp_meta.ensure_tenant_role($1, $2) AS role', [target, password]);
      if (ensured.rows[0]?.role !== tenantRoleName(target, tenantDatabaseName)) throw new Error('账套角色名称不一致');
      await c.query('DELETE FROM jh_erp_prov.archived_schemas WHERE archive_name = $1', [name]);
      await c.query('COMMIT');
      console.log(`已恢复账套 ${row.account_code}（${target}）。请在项目界面依次重启 provisioner 和 app（同步表结构并刷新连接）；账套备份策略需在超管后台重新设置。`);
    }
  } else if (cmd === 'orphan-roles') {
    // v2.1.58：恢复演练库被删除后，其 v8 账套 LOGIN 角色（角色是全集群共享的）仍可登录；
    // 只禁用「标记中的数据库已不存在」的角色（NOLOGIN + 清空口令），在线库和其他现存库的角色不受影响。
    const r = await c.query('SELECT jh_erp_meta.disable_orphan_tenant_roles() AS n');
    console.log(`已禁用 ${r.rows[0]?.n ?? 0} 个所属数据库已不存在的账套登录角色。`);
  } else {
    die('用法：list | restore <归档名> | purge <归档名> --confirm <归档名> | orphan-roles', 2);
  }
} catch (e) {
  await c.query('ROLLBACK').catch(() => {});
  die(e?.message || String(e));
} finally {
  await c.end().catch(() => {});
}
