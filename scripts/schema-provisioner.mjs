// v2.1.30：数据库结构服务（provisioner）。
// 唯一持有迁移账号（ERP_MIGRATOR_*）口令的常驻容器；常驻 app 只有运行账号（只能增删改查）。
//
// 安全模型（重要）：app 能算出调用令牌，所以必须假设“app 被攻陷 = 攻击者能调用这里的每个接口”。
// 因此这里的接口全部设计成“即使被恶意调用也不会造成数据永久丢失”：
//   POST /v1/tenant-schemas           新建账套 schema（限速；只会新增空 schema）
//   POST /v1/tenant-schemas/rollback  只删除本进程 30 分钟内创建、已记流水、未登记且没有任何对象的空 schema；其余一律 409
//   POST /v1/tenant-schemas/archive   删除账套 = 归档：只接受 public.tenants 中已登记的非主账套；schema 改名为 jh_d_*、收回运行账号权限、
//                                     把租户登记行快照写入 jh_erp_prov.archived_schemas。数据完整保留。
// rollback 是唯一 HTTP 物理删除动作，严格限于本进程 30 分钟内创建、未登记且有流水记录的 schema；无归档永久删除 API。自动任务只归档，不删除。归档的物理删除/恢复只能由维护人员在受信主机上执行
//   scripts/archive-maint.mjs（在 provisioner 容器终端里运行），且只处理 archived_schemas 中登记过的对象。
// 唯一的后台任务：把“由本服务创建、超过 1 小时仍未登记”的 schema 归档（不删除），避免半途失败的账套阻塞下次授权。
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { isTemporaryDatabaseUnavailable } from './schema-provisioner-errors.mjs';
import { ensureOrderSearchIndexes, ensureOrderUpdatedAtIndexes, ensureTrgmExtension } from '../prisma/order-search-indexes.mjs';
import { ensureDefaultUniqueIndexes } from '../prisma/order-search-indexes.mjs';
import { tenantDatabaseNameFromUrl, tenantLoginCredentials, tenantRoleName } from '../src/lib/tenant-login-credentials.mjs';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const execFileAsync = promisify(execFile);

const TENANT_SCHEMA_RE = /^jh_t_[a-z0-9_]{3,40}$/;
const PORT = Number(process.env.PROVISIONER_PORT || 3001);
const ROLLBACK_WINDOW_MS = 30 * 60 * 1000;
const ABANDONED_AFTER_MS = Math.max(60_000, Number(process.env.PROVISIONER_ABANDONED_AFTER_MS || 3600_000) || 3600_000);
const SWEEP_INTERVAL_MS = Math.max(60_000, Number(process.env.PROVISIONER_SWEEP_INTERVAL_MS || 900_000) || 900_000);
const PROVISION_LIMIT_PER_HOUR = Math.max(1, Number(process.env.PROVISIONER_MAX_CREATES_PER_HOUR || 20) || 20);
const PROVISION_WINDOW_MS = 3600_000;
const PRISMA_ONLY_PARAMS = ['schema', 'connection_limit', 'pool_timeout', 'connect_timeout', 'pgbouncer', 'statement_cache_size'];

function fail(msg) {
  console.error(`[ERP][PROVISIONER][ERROR] ${msg}`);
  process.exit(1);
}

const migratorRaw = process.env.DATABASE_MIGRATOR_URL || '';
const runtimeRole = (process.env.ERP_RUNTIME_USER || '').trim();
const jwtSecret = process.env.JWT_SECRET || '';
const tenantLoginSecret = process.env.ERP_TENANT_LOGIN_SECRET || '';
if (!migratorRaw) fail('DATABASE_MIGRATOR_URL 未设置');
const tenantDatabaseName = tenantDatabaseNameFromUrl(migratorRaw);
if (!runtimeRole) fail('ERP_RUNTIME_USER 未设置');
if (jwtSecret.length < 32) fail('JWT_SECRET 未设置或过短');
if (!/^[a-fA-F0-9]{64}$/.test(tenantLoginSecret)) fail('ERP_TENANT_LOGIN_SECRET 必须是 64 位十六进制随机密钥');
// 令牌只用于挡住“非 app 的其他容器/网络来源”；它不是抵御 app 被攻陷的边界（见文件头）。
const expectedToken = Buffer.from(crypto.createHmac('sha256', jwtSecret).update('jh-erp-schema-provisioner-v1').digest('hex'));

const qi = (v) => `"${String(v).replace(/"/g, '""')}"`;

function connString() {
  const url = new URL(migratorRaw);
  for (const k of PRISMA_ONLY_PARAMS) url.searchParams.delete(k);
  return url.toString();
}
function schemaUrl(schemaName) {
  const url = new URL(migratorRaw);
  url.searchParams.set('schema', schemaName);
  if (!url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', '5');
  return url.toString();
}
async function withClient(fn) {
  // v2.1.94：与 src/lib/prisma-migrator.ts 的 withMigratorClient 同口径。
  // `pg.Client` 是 EventEmitter：空闲期被服务端/网络断开时只发 `error` 事件，没有监听器就升级成
  // ERR_UNHANDLED_ERROR 直接结束整个 provisioner 进程（分析层接不住，正在处理的其他建账请求全丢）。
  const c = new Client({ connectionString: connString(), connectionTimeoutMillis: 10_000, keepAlive: true });
  let connectionError = null;
  c.on('error', (error) => {
    connectionError = error instanceof Error ? error : new Error(String(error));
    console.warn('[ERP][PROVISIONER] 数据库连接异常：', connectionError.message);
  });
  const assertConnected = () => {
    if (connectionError) throw new Error(`数据库连接已断开：${connectionError.message}`);
  };
  await c.connect();
  try {
    assertConnected();
    const value = await fn(c);
    // 断连时事务可能已回滚但 fn 返回了成功；前后各校验一次，不把「其实没做成」当成功写回
    assertConnected();
    return value;
  } finally {
    await c.end().catch(() => {});
  }
}
async function tx(c, fn) {
  await c.query('BEGIN');
  try { const r = await fn(); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Quota reservations persist across restarts and serialize every provisioner instance.
// Reserve before DDL so interrupted/failed admitted attempts still count, as before.
async function reserveProvisionQuota(schemaName) {
  await withClient((c) => tx(c, async () => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', ['jh-erp-provisioner-quota', 'schema-create']);
    const clock = await c.query('SELECT clock_timestamp() AS now');
    const now = clock.rows[0]?.now;
    if (!now) throw new Error('database clock unavailable for provisioning quota');
    await c.query(
      `DELETE FROM jh_erp_prov.schema_create_attempts
        WHERE created_at < $1::timestamptz - ($2::int * interval '1 millisecond')`,
      [now, PROVISION_WINDOW_MS],
    );
    const result = await c.query(
      `SELECT count(*) AS count FROM jh_erp_prov.schema_create_attempts
        WHERE created_at >= $1::timestamptz - ($2::int * interval '1 millisecond')`,
      [now, PROVISION_WINDOW_MS],
    );
    if (Number(result.rows[0]?.count || 0) >= PROVISION_LIMIT_PER_HOUR) {
      throw new HttpError(429, 'too many tenant schemas created in the last hour');
    }
    await c.query(
      'INSERT INTO jh_erp_prov.schema_create_attempts (schema_name, created_at) VALUES ($1, $2)',
      [schemaName, now],
    );
  }));
}

// 串行执行：账套创建/归档很少发生，串行可避免并发 DDL 互相等待，也让检查与改名之间没有竞态。
let chain = Promise.resolve();
const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

const createdByMe = new Map(); // schemaName -> createdAt(ms)，只在本进程内有效

const schemaExists = async (c, name) => (await c.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [name])).rowCount > 0;
const tenantRow = async (c, name) => (await c.query('SELECT to_jsonb(t) AS row, t.is_owner FROM public.tenants t WHERE t.schema_name = $1 LIMIT 1', [name])).rows[0] || null;

async function revokeSchemaTypeUsage(c, schemaName, roleName) {
  const types = await c.query(
    `SELECT t.typname
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1
        AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
        AND (t.typrelid = 0 OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
      ORDER BY t.typname`,
    [schemaName],
  );
  for (const { typname } of types.rows) {
    await c.query(`REVOKE USAGE ON TYPE ${qi(schemaName)}.${qi(typname)} FROM PUBLIC, ${qi(roleName)}`);
  }
}

// v2.1.56：账套 schema 只授权给该账套自己的 LOGIN 角色（jh_tr_*）；运行账号不是任何账套角色的成员。
// 角色由 db 启动时安装的 SECURITY DEFINER 函数 jh_erp_meta.ensure_tenant_role() 创建/收敛，
// 迁移账号只有该函数的 EXECUTE 权限（没有 CREATEROLE）。
const tenantRoleOf = (schemaName) => tenantRoleName(schemaName, tenantDatabaseName);
async function ensureTenantRole(c, schemaName) {
  const { password } = tenantLoginCredentials(schemaName, tenantLoginSecret, tenantDatabaseName);
  const r = await c.query('SELECT jh_erp_meta.ensure_tenant_role($1, $2) AS role', [schemaName, password]);
  if (r.rows[0]?.role !== tenantRoleOf(schemaName)) throw new Error('tenant role name mismatch');
}
async function disableTenantRole(c, schemaName) {
  await c.query('SELECT jh_erp_meta.disable_tenant_role($1)', [schemaName]);
}

async function provision(schemaName) {
  await reserveProvisionQuota(schemaName);
  const schema = qi(schemaName);
  await withClient((c) => tx(c, async () => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', schemaName]);
    await c.query(`CREATE SCHEMA ${schema}`);
    await c.query('INSERT INTO jh_erp_prov.provisioned_schemas (schema_name) VALUES ($1) ON CONFLICT (schema_name) DO UPDATE SET created_at = now()', [schemaName]);
    await c.query(`REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC`);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON TABLES FROM PUBLIC`);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON SEQUENCES FROM PUBLIC`);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON FUNCTIONS FROM PUBLIC`);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON TYPES FROM PUBLIC`);
    // 同一事务内建账套 LOGIN 角色并为迁移账号后续建的表设置默认权限（只给账套角色）。
    await ensureTenantRole(c, schemaName);
  }));
  createdByMe.set(schemaName, Date.now());
  try {
    const appDir = process.cwd();
    // v2.2.78（M3）：新建空 schema 不需要 accept-data-loss 参数，彻底去掉它。
    await execFileAsync(
      process.execPath,
      [path.join(appDir, 'node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--config', path.join(appDir, 'prisma.config.ts'), '--schema', path.join(appDir, 'prisma', 'schema.prisma')],
      { cwd: appDir, env: { ...process.env, CI: 'true', DATABASE_URL: schemaUrl(schemaName), DATABASE_MIGRATOR_URL: schemaUrl(schemaName) }, timeout: 120_000 },
    );
    // 建表后再收敛一次（覆盖默认权限之外的对象，如枚举类型）。
    await withClient((c) => ensureTenantRole(c, schemaName));
    // v2.1.76：新账套立即建立单据号模糊搜索索引；失败只告警，不把开通擦除。
    await withClient(async (c) => {
      const trgmReady = await ensureTrgmExtension(c);
      const result = await ensureOrderSearchIndexes(c, schemaName, { trgmReady });
      for (const warning of result.warnings) console.warn('[ERP][PROVISIONER][WARN]', warning);
      // v2.1.77：解密检索索引的 max(updated_at) 指纹需要 updated_at 索引
      const updatedAt = await ensureOrderUpdatedAtIndexes(c, schemaName);
      const defaultUnique = await ensureDefaultUniqueIndexes(c, schemaName);
      for (const w of defaultUnique.warnings) console.warn(`[schema-provisioner] ${w}`);
      for (const warning of updatedAt.warnings) console.warn('[ERP][PROVISIONER][WARN]', warning);
    }).catch((err) => console.warn('[ERP][PROVISIONER][WARN] 单据号模糊搜索索引未建立（不影响开通）：', err?.message || err));
  } catch (e) {
    await rollback(schemaName).catch((err) => console.error('[ERP][PROVISIONER][ERROR] 建表失败后回滚也失败：', err?.message || err));
    throw e;
  }
}

async function rollback(schemaName) {
  const created = createdByMe.get(schemaName);
  if (!created || Date.now() - created > ROLLBACK_WINDOW_MS) throw new HttpError(409, 'only a schema this service just created can be rolled back');
  return withClient((c) => tx(c, async () => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', schemaName]);
    await c.query('LOCK TABLE public.tenants IN SHARE MODE');
    if (!(await schemaExists(c, schemaName))) { createdByMe.delete(schemaName); return 'absent'; }
    if (await tenantRow(c, schemaName)) throw new HttpError(409, 'schema is registered as a tenant; refusing to roll back');
    const ledger = await c.query('SELECT 1 FROM jh_erp_prov.provisioned_schemas WHERE schema_name = $1', [schemaName]);
    if (!ledger.rowCount) throw new HttpError(409, 'schema is not in the provisioning ledger');
    const objects = await c.query(
      `SELECT EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1))
         OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1))
         OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)) AS has_objects`,
      [schemaName],
    );
    if (objects.rows[0]?.has_objects) throw new HttpError(409, 'schema is not empty; refusing physical deletion, it will be archived by the maintenance sweep');
    await disableTenantRole(c, schemaName);
    await c.query(`DROP SCHEMA ${qi(schemaName)}`);
    await c.query('DELETE FROM jh_erp_prov.provisioned_schemas WHERE schema_name = $1', [schemaName]);
    createdByMe.delete(schemaName);
    return 'dropped';
  }));
}

async function archiveWith(c, schemaName, reason, row) {
  const base = schemaName.slice('jh_t_'.length);
  const archive = `jh_d_${base}_${Math.floor(Date.now() / 1000)}`;
  await disableTenantRole(c, schemaName);
  await c.query(`ALTER SCHEMA ${qi(schemaName)} RENAME TO ${qi(archive)}`);
  await c.query(`REVOKE ALL ON SCHEMA ${qi(archive)} FROM ${qi(runtimeRole)}`);
  await c.query(`REVOKE ALL ON SCHEMA ${qi(archive)} FROM PUBLIC`);
  await c.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${qi(archive)} FROM PUBLIC, ${qi(runtimeRole)}`);
  await c.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${qi(archive)} FROM PUBLIC, ${qi(runtimeRole)}`);
  await c.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${qi(archive)} FROM PUBLIC, ${qi(runtimeRole)}`);
  await revokeSchemaTypeUsage(c, archive, runtimeRole);
  for (const objectType of ['TABLES', 'SEQUENCES', 'FUNCTIONS', 'TYPES']) {
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${qi(archive)} REVOKE ALL ON ${objectType} FROM PUBLIC, ${qi(runtimeRole)}`);
  }
  // v2.1.56：归档后立即禁用租户 LOGIN 角色，并收回旧 schema 权限；恢复时再用当前密钥启用。
  const tenantRole = tenantRoleOf(schemaName);
  if ((await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [tenantRole])).rowCount) {
    await c.query(`REVOKE ALL ON SCHEMA ${qi(archive)} FROM ${qi(tenantRole)}`);
    await c.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${qi(archive)} FROM ${qi(tenantRole)}`);
    await c.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${qi(archive)} FROM ${qi(tenantRole)}`);
    await c.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${qi(archive)} FROM ${qi(tenantRole)}`);
    await revokeSchemaTypeUsage(c, archive, tenantRole);
    for (const objectType of ['TABLES', 'SEQUENCES', 'FUNCTIONS', 'TYPES']) {
      await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${qi(archive)} REVOKE ALL ON ${objectType} FROM ${qi(tenantRole)}`);
    }
  }
  await c.query('INSERT INTO jh_erp_prov.archived_schemas (archive_name, original_schema, tenant_row, reason) VALUES ($1, $2, $3, $4)', [archive, schemaName, row, reason]);
  await c.query('DELETE FROM jh_erp_prov.provisioned_schemas WHERE schema_name = $1', [schemaName]);
  createdByMe.delete(schemaName);
  console.log(`[ERP][PROVISIONER] 账套空间 ${schemaName} 已归档为 ${archive}（${reason}），数据完整保留；物理删除需维护人员执行 archive-maint.mjs`);
  return archive;
}

const archiveTenant = (schemaName) => withClient((c) => tx(c, async () => {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', schemaName]);
  await c.query('LOCK TABLE public.tenants IN SHARE ROW EXCLUSIVE MODE');
  const t = await tenantRow(c, schemaName);
  if (!t) throw new HttpError(409, 'schema is not a registered tenant');
  if (t.is_owner) throw new HttpError(409, 'refusing to archive the owner tenant');
  if (!(await schemaExists(c, schemaName))) throw new HttpError(409, 'registered tenant schema is missing');
  const archive = await archiveWith(c, schemaName, 'tenant-delete', t.row);
  const deleted = await c.query('DELETE FROM public.tenants WHERE id = $1 AND schema_name = $2', [t.row.id, schemaName]);
  if (deleted.rowCount !== 1) throw new Error('tenant registry changed during archive; transaction rolled back');
  return archive;
}));

// 后台：由本服务创建、超过 1 小时仍未登记的 schema（建账套半途失败、或被滥用接口留下的空壳）→ 归档，不删除。
async function sweepAbandoned() {
  const candidates = await withClient(async (c) => (await c.query(
    `SELECT p.schema_name FROM jh_erp_prov.provisioned_schemas p
      WHERE p.created_at < now() - ($1::int * interval '1 millisecond')
        AND EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = p.schema_name)
        AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.schema_name = p.schema_name)`,
    [ABANDONED_AFTER_MS],
  )).rows.map((r) => r.schema_name));

  // Match the registration/rollback lock order exactly: schema advisory lock first,
  // then tenants table lock. Recheck all predicates after acquiring both locks.
  for (const schemaName of candidates) {
    if (!TENANT_SCHEMA_RE.test(schemaName)) continue;
    await withClient((c) => tx(c, async () => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ['jh-erp-tenant-lifecycle', schemaName]);
      await c.query('LOCK TABLE public.tenants IN SHARE MODE');
      const ledger = await c.query(
        `SELECT 1 FROM jh_erp_prov.provisioned_schemas
          WHERE schema_name = $1 AND created_at < now() - ($2::int * interval '1 millisecond')`,
        [schemaName, ABANDONED_AFTER_MS],
      );
      if (!ledger.rowCount) return;
      if (await tenantRow(c, schemaName)) {
        await c.query('DELETE FROM jh_erp_prov.provisioned_schemas WHERE schema_name = $1', [schemaName]);
        return;
      }
      if (await schemaExists(c, schemaName)) await archiveWith(c, schemaName, 'abandoned-provisioning', null);
      else await c.query('DELETE FROM jh_erp_prov.provisioned_schemas WHERE schema_name = $1', [schemaName]);
    }));
  }
}

function authOk(req) {
  const got = Buffer.from(String(req.headers['x-jh-provisioner-token'] || ''));
  return got.length === expectedToken.length && crypto.timingSafeEqual(got, expectedToken);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (d) => { size += d.length; if (size > 4096) { reject(new Error('too large')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    try {
      await withClient((c) => c.query('SELECT 1'));
      return send(res, 200, { ok: true });
    } catch (e) {
      if (isTemporaryDatabaseUnavailable(e)) return send(res, 503, { ok: false, error: 'database not ready' });
      console.error('[ERP][PROVISIONER][ERROR] healthz database check failed:', e?.message || e);
      return send(res, 500, { ok: false, error: 'database health check failed' });
    }
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method' });
  if (!authOk(req)) return send(res, 403, { error: 'forbidden' });
  let body;
  try { body = await readJson(req); } catch { return send(res, 400, { error: 'bad body' }); }
  const schemaName = String(body?.schemaName || '');
  if (!TENANT_SCHEMA_RE.test(schemaName)) return send(res, 400, { error: 'bad schema' });
  try {
    if (req.url === '/v1/tenant-schemas') { await serial(() => provision(schemaName)); return send(res, 201, { ok: true }); }
    if (req.url === '/v1/tenant-schemas/rollback') return send(res, 200, { ok: true, result: await serial(() => rollback(schemaName)) });
    if (req.url === '/v1/tenant-schemas/archive') return send(res, 200, { ok: true, archive: await serial(() => archiveTenant(schemaName)) });
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    if (isTemporaryDatabaseUnavailable(e)) return send(res, 503, { error: 'database temporarily unavailable' });
    console.error(`[ERP][PROVISIONER][ERROR] ${req.url} ${schemaName}：`, e?.message || e);
    return send(res, 500, { error: 'provisioner failed' });
  }
});

server.requestTimeout = 180_000;
server.listen(PORT, '0.0.0.0', () => console.log(`[ERP][PROVISIONER] 数据库结构服务已就绪（内部端口 ${PORT}；回滚只可删除受限的未登记新 schema，归档永久删除需维护人员处理）`));
const sweep = () => serial(sweepAbandoned).catch((e) => console.error('[ERP][PROVISIONER][ERROR] 半成品账套归档失败：', e?.message || e));
setTimeout(sweep, 60_000).unref();
setInterval(sweep, SWEEP_INTERVAL_MS).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
