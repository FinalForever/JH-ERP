import crypto from 'crypto';
import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { pipeline } from 'stream/promises';
import { createGzip, gunzipSync } from 'zlib';
import { Client } from 'pg';
import { Prisma } from '@/generated/prisma/client';
import { deriveSubKey } from '@/lib/crypto-field';
import { buildPgConnectionString, getPrismaForSchema, isValidTenantSchema, publicPrisma } from '@/lib/prisma';
import { getFallbackUploadDir, getUploadDir, isSafeUploadFilename } from '@/lib/upload';
import { invalidateSearchCache } from '@/lib/search-cache';
import { invalidateOrderSearchCache } from '@/lib/order-search-cache';

/**
 * v1.52：账套（租户 Schema）级全量备份与恢复，只有平台超级管理员可见可用。
 *
 * - 备份内容：该账套 Schema 内除审计日志/登录锁定/平台级表以外的全部表（含员工账号与角色），
 *   以数据库原值保存（加密字段仍是密文），加上该账套的全部附件。
 * - 备份文件：gzip 后用 AES-256-GCM 加密（密钥由 DATA_ENCRYPTION_KEY/JWT_SECRET 派生），带完整性校验。
 * - 附件按文件名去重存放在 <备份目录>/<schema>/files/，多份备份共用；删除备份后清理无人引用的附件。
 * - 只有 AUTO（定时）备份按份数轮换；初始化前/恢复前/导入前/删除前/手动备份不会被自动删除。
 */

export type TenantBackupKind = 'AUTO' | 'MANUAL' | 'PRE_INIT' | 'PRE_IMPORT' | 'PRE_RESTORE' | 'PRE_DELETE';

export const TENANT_BACKUP_KIND_LABELS: Record<TenantBackupKind, string> = {
  AUTO: '定时备份',
  MANUAL: '手动备份',
  PRE_INIT: '初始化前自动备份',
  PRE_IMPORT: '导入恢复前自动备份',
  PRE_RESTORE: '超管恢复前自动备份',
  PRE_DELETE: '删除账套前最终备份',
};

/** 不进入账套备份、恢复时也不触碰的表：审计与登录锁定保持连续，平台级表只属于平台 */
export const TENANT_BACKUP_EXCLUDED_TABLES = new Set([
  'audit_logs',
  'login_attempts',
  'tenants',
  'platform_settings',
  'platform_admins',
  'encryption_key_bindings',
  'registration_invites',
  'tenant_backup_policies',
  'tenant_backups',
  // v2.1.90：平台级会话/限流/告警 nonce 也绝不能进账套备份。
  // 混进来时：备份会把当前超管的平台会话写进去（恢复时清空在线会话或复活已撤销的历史会话），
  // 还会把限流计数与告警 nonce 覆盖成旧值（限流被绕过、重复告警或漏告警）。
  'platform_admin_sessions',
  'rate_limits',
  'backup_alert_nonces',
  // v2.1.97：账套内的设备会话（device_sessions）同样不能进备份。恢复时的整表清空+写回会把
  // 备份那一刻的设备会话复活——包括已经撤销/已过期、甚至已踢下线的手机与电脑会话，
  // 等于用一份旧备份把「设备管理」里撤销过的设备重新放回登录状态（绑定 token 的会话 id 一恢复就继续有效）。
  // 恢复后改为只把当前未撤销的会话全部置为撤销，强迫所有端重新登录（见 restoreTenantBackup 步骤 4）。
  'device_sessions',
  '_prisma_migrations',
]);

const MAGIC = Buffer.from('JHTBAK01', 'ascii');
const PAGE_SIZE = 2000;
const TX_TIMEOUT_MS = 30 * 60 * 1000;

export const POLICY_LIMITS = { minIntervalHours: 1, maxIntervalHours: 24 * 30, minKeep: 1, maxKeep: 100 };

/** 备注与审计里的时间统一按北京时间显示 */
export function formatBackupTime(d: Date): string {
  return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

export function getTenantBackupRoot(): string {
  return process.env.TENANT_BACKUP_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), 'tenant-backups');
}

function assertSchema(schema: string): void {
  if (schema !== 'public' && !isValidTenantSchema(schema)) throw new Error('无效的账套数据库空间');
}

function qi(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function schemaDir(schema: string): string {
  assertSchema(schema);
  return path.join(getTenantBackupRoot(), schema);
}

function backupFilePath(schema: string, fileName: string): string {
  if (!/^[a-z0-9]+\.jhbak$/.test(fileName)) throw new Error('无效的备份文件名');
  return path.join(schemaDir(schema), fileName);
}

function manifestPath(schema: string, fileName: string): string {
  return backupFilePath(schema, fileName).replace(/\.jhbak$/, '.files.json');
}

function attachmentStoreDir(schema: string): string {
  return path.join(schemaDir(schema), 'files');
}

// ---------- 同一账套的备份/恢复串行执行 ----------
/**
 * v2.1.93：备份/恢复/附件清理的互斥要跨进程生效。
 *
 * 旧实现只有模块级 `Map`：
 *   · Next.js 生产构建按路由拆 chunk，`src/lib/tenant-backup.ts` 会被打进多个 chunk，
 *     模块实例各持一份 `schemaLocks`，同一进程里也互斥不住（与 v2.1.79 的其它单例同一类问题）；
 *   · 多实例/多容器部署时，两个进程会同时对同一账套做定时备份与附件清理，交错写同一个备份目录。
 *
 * 现在两层：
 *   1. 进程内队列挂到 `globalThis`（同一进程只排一次队）；
 *   2. 数据库会话级咨询锁 `pg_try_advisory_lock(hashtext('jh-erp:tenant-backup:<schema>'))`，
 *      在独立连接上持有整段操作（连接断开锁自动释放，不会留下永久死锁）。
 * 定时任务用非阻塞模式取锁：拿不到就跳过，等下一个 tick（另一个实例正在做）。
 */
const backupLockGlobal = globalThis as unknown as {
  __jhErpTenantBackupLocks?: Map<string, Promise<unknown>>;
};
const schemaLocks: Map<string, Promise<unknown>> = (backupLockGlobal.__jhErpTenantBackupLocks ??= new Map());

const BACKUP_ADVISORY_LOCK_PREFIX = 'jh-erp:tenant-backup:';
const BACKUP_LOCK_WAIT_MS = 15 * 60_000;
const BACKUP_LOCK_POLL_MS = 1_000;

/** 持有中的备份锁：调用即释放；`assertLockAlive` 在关键步骤前后复查连接是否还在。 */
type TenantBackupDbLock = {
  (): Promise<void>;
  assertLockAlive: () => void;
};

/** 在独占连接上取该账套的会话级咨询锁；拿不到返回 null（等待超过 waitMs）。 */
async function acquireTenantBackupDbLock(schema: string, waitMs: number): Promise<TenantBackupDbLock | null> {
  // v2.2.13-fix：账套被删除后，它的账套 LOGIN 角色会被置为 `NOLOGIN PASSWORD NULL`（见
  // database/roles/application-roles.sql 的 retire 函数），用 `buildPgConnectionString(schema)` 派生的
  // 该账套角色去开锁连接必然 `password authentication failed`——于是「恢复/删除已删除账套的遗留备份」
  // 一律 500。咨询锁按数据库作用（键是 hashtext('jh-erp:tenant-backup:<schema>')），换共享运行账号取锁
  // 不改变互斥语义：另一个进程无论用哪个角色取同一把锁仍然互斥。
  const connectionString = buildPgConnectionString('public') || buildPgConnectionString(schema);
  if (!connectionString) throw new Error('无法连接数据库：DATABASE_URL 缺失');
  // v2.1.93：备份期间这条连接只“握着咨询锁”闲置，真正干活的是 Prisma 的连接池；
  // 空闲被防火墙/服务端断开时 `pg.Client` 会发 `error` 事件，没有监听器就变成
  // ERR_UNHANDLED_ERROR 把整个进程带走（正在跑的备份/恢复也一起死）。
  // 现在开 keepAlive、挂 error 监听，并把「锁可能已丢」位标出来供关键步骤前复查。
  const client = new Client({ connectionString, connectionTimeoutMillis: 20_000, statement_timeout: 30_000, keepAlive: true });
  let lockLostError: Error | null = null;
  // v2.1.94：连接被服务端/防火墙断开时 pg 会先发 `end`（`error` 不一定有）。只有我们自己主动关才置 `releasing`，
  // 其余情况说明会话级咨询锁已经随连接释放，必须标成「锁已丢」，否则后续步骤会在「以为还持锁」的前提下继续写。
  let releasing = false;
  const closeClient = async () => {
    releasing = true;
    await client.end().catch(() => undefined);
  };
  client.on('end', () => {
    if (releasing) return;
    lockLostError = lockLostError ?? new Error('备份锁连接已被对端关闭');
    console.warn('[ERP][TENANT-BACKUP] 备份锁连接已关闭（锁已释放）');
  });
  client.on('error', (error) => {
    lockLostError = error instanceof Error ? error : new Error(String(error));
    console.warn('[ERP][TENANT-BACKUP] 备份锁连接异常（锁可能已释放）：', lockLostError.message);
  });
  const assertLockAlive = () => {
    if (lockLostError) throw new Error(`备份锁连接已断开，无法确认锁仍持有，请重新执行：${lockLostError.message}`);
  };
  try {
    await client.connect();
  } catch (err) {
    await closeClient();
    throw err;
  }
  const key = `${BACKUP_ADVISORY_LOCK_PREFIX}${schema}`;
  const deadline = Date.now() + Math.max(0, waitMs);
  let acquired = false;
  try {
    for (;;) {
      assertLockAlive();
      const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [key]);
      if (result.rows[0]?.locked === true) { acquired = true; break; }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, BACKUP_LOCK_POLL_MS));
    }
  } catch (err) {
    await closeClient();
    throw err;
  }
  if (!acquired) {
    await closeClient();
    return null;
  }
  const release = async () => {
    try {
      if (!lockLostError) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    } finally {
      await closeClient();
    }
  };
  return Object.assign(release, { assertLockAlive });
}

type TenantBackupLockOutcome<T> = { acquired: true; value: T } | { acquired: false };

/** 统一成去重后按字典序排好的账套列表：固定取锁顺序，避免 A→B 与 B→A 互相等锁死锁 */
function normalizeLockSchemas(schemas: string | readonly string[]): string[] {
  const list = [...new Set((Array.isArray(schemas) ? schemas : [schemas as string]).filter(Boolean))].sort();
  if (list.length === 0) throw new Error('缺少账套标识');
  return list;
}

async function runWithTenantBackupLocks<T>(
  schemas: string | readonly string[],
  fn: () => Promise<T>,
  options: { waitMs: number; skipIfBusy: boolean },
): Promise<TenantBackupLockOutcome<T>> {
  const list = normalizeLockSchemas(schemas);
  for (const schema of list) assertSchema(schema);
  if (options.skipIfBusy && list.some((schema) => schemaLocks.has(schema))) return { acquired: false };
  // 进程内串行化：按排好序的账套列表整体排队（读旧队尾 + 写新队尾必须在同一个同步段内完成，
  // 中间不能 await，否则两个多账套操作可能各自拿到对方的队尾形成环）
  const prev = Promise.all(list.map((schema) => schemaLocks.get(schema) || Promise.resolve()));
  const run = prev.catch(() => undefined).then(async (): Promise<TenantBackupLockOutcome<T>> => {
    const deadline = Date.now() + Math.max(0, options.waitMs);
    const locks: TenantBackupDbLock[] = [];
    try {
      for (const schema of list) {
        // 多个账套共用同一个等待预算（不是每个都等满一个整窗口）
        const lock = await acquireTenantBackupDbLock(schema, Math.max(0, deadline - Date.now()));
        if (!lock) {
          if (options.skipIfBusy) return { acquired: false };
          throw new Error('该账套正在执行另一个备份或恢复操作，请稍后再试');
        }
        locks.push(lock);
      }
      // 锁握在闲置的独占连接上，连接可能在中途断掉。前后各查一次：
      // 断了就让本次操作以错误结束，不把「其实没有锁保护」的结果当成成功写回去。
      for (const lock of locks) lock.assertLockAlive();
      const value = await fn();
      for (const lock of locks) lock.assertLockAlive();
      return { acquired: true, value };
    } finally {
      for (const lock of [...locks].reverse()) {
        await lock().catch((err) => console.warn('[ERP][TENANT-BACKUP] 释放备份锁失败：', err instanceof Error ? err.message : err));
      }
    }
  });
  const tail = run.catch(() => undefined);
  for (const schema of list) schemaLocks.set(schema, tail);
  try {
    return await run;
  } finally {
    for (const schema of list) {
      if (schemaLocks.get(schema) === tail) schemaLocks.delete(schema);
    }
  }
}

export async function withTenantBackupLock<T>(schema: string, fn: () => Promise<T>): Promise<T> {
  const outcome = await runWithTenantBackupLocks(schema, fn, { waitMs: BACKUP_LOCK_WAIT_MS, skipIfBusy: false });
  if (!outcome.acquired) throw new Error('该账套正在执行另一个备份或恢复操作，请稍后再试');
  return outcome.value;
}

/**
 * 同时持有多个账套的锁（v2.1.94）：跨账套恢复要同时碰「源账套」与「目标账套」——
 * 源账套的附件要被拷出来，而删除备份/定时备份会 `garbageCollectAttachments` 删掉源账套目录里
 * 没被引用的附件；只锁目标账套时，边拷边删就会恢复出一份缺附件的账。取锁顺序固定为账套名
 * 字典序，A→B 与 B→A 同时发起也不会互相等成死锁。
 */
export async function withTenantBackupLocks<T>(schemas: readonly string[], fn: () => Promise<T>): Promise<T> {
  const outcome = await runWithTenantBackupLocks(schemas, fn, { waitMs: BACKUP_LOCK_WAIT_MS, skipIfBusy: false });
  if (!outcome.acquired) throw new Error('该账套正在执行另一个备份或恢复操作，请稍后再试');
  return outcome.value;
}

/** 非阻塞版本：该账套已被别的操作/实例占用时返回 null。定时备份用它，不排队等。 */
export async function tryWithTenantBackupLock<T>(schema: string, fn: () => Promise<T>): Promise<T | null> {
  const outcome = await runWithTenantBackupLocks(schema, fn, { waitMs: 0, skipIfBusy: true });
  return outcome.acquired ? outcome.value : null;
}

// ---------- 数据库结构读取 ----------
type Db = Prisma.TransactionClient | typeof publicPrisma;

async function listTables(db: Db, schema: string): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY c.relname`,
    schema,
  );
  return rows.map((r) => r.name);
}

async function listColumns(db: Db, schema: string, table: string): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT column_name AS name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND is_generated = 'NEVER' ORDER BY ordinal_position`,
    schema,
    table,
  );
  return rows.map((r) => r.name);
}

async function listPrimaryKey(db: Db, schema: string, table: string): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT a.attname AS name FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = ($1 || '.' || $2)::regclass AND i.indisprimary`,
    qi(schema),
    qi(table),
  );
  return rows.map((r) => r.name);
}

async function listForeignKeys(db: Db, schema: string): Promise<Array<{ child: string; parent: string }>> {
  return db.$queryRawUnsafe<Array<{ child: string; parent: string }>>(
    `SELECT src.relname AS child, tgt.relname AS parent FROM pg_constraint c
       JOIN pg_class src ON src.oid = c.conrelid
       JOIN pg_class tgt ON tgt.oid = c.confrelid
       JOIN pg_namespace n ON n.oid = src.relnamespace
       JOIN pg_namespace tn ON tn.oid = tgt.relnamespace
      WHERE c.contype = 'f' AND n.nspname = $1 AND tn.nspname = $1`,
    schema,
  );
}

/** 父表在前的拓扑顺序（忽略自引用） */
export function topoSortTables(tables: string[], fks: Array<{ child: string; parent: string }>): string[] {
  const set = new Set(tables);
  const indeg = new Map(tables.map((t) => [t, 0]));
  const children = new Map<string, string[]>(tables.map((t) => [t, []]));
  for (const { child, parent } of fks) {
    if (child === parent || !set.has(child) || !set.has(parent)) continue;
    children.get(parent)!.push(child);
    indeg.set(child, (indeg.get(child) || 0) + 1);
  }
  const queue = tables.filter((t) => indeg.get(t) === 0).sort();
  const out: string[] = [];
  while (queue.length) {
    const t = queue.shift()!;
    out.push(t);
    for (const c of children.get(t) || []) {
      indeg.set(c, (indeg.get(c) || 0) - 1);
      if (indeg.get(c) === 0) queue.push(c);
    }
  }
  // 存在环时把剩余表按名字追加（当前库结构无环）
  for (const t of tables) if (!out.includes(t)) out.push(t);
  return out;
}

/** 被排除表（审计日志等）引用的表及其上游：恢复时只能按主键覆盖，不能整表清空 */
export function computeUpsertTables(
  restoreTables: string[],
  fks: Array<{ child: string; parent: string }>,
  excluded: Set<string> = TENANT_BACKUP_EXCLUDED_TABLES,
): Set<string> {
  const restoreSet = new Set(restoreTables);
  const result = new Set<string>();
  const stack: string[] = [];
  for (const { child, parent } of fks) {
    if (excluded.has(child) && restoreSet.has(parent)) stack.push(parent);
  }
  while (stack.length) {
    const t = stack.pop()!;
    if (result.has(t)) continue;
    result.add(t);
    for (const { child, parent } of fks) {
      if (child === t && parent !== t && restoreSet.has(parent)) stack.push(parent);
    }
  }
  return result;
}

// ---------- 附件 ----------
async function listTenantAttachments(schema: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const dirs = [path.join(getUploadDir(), schema), path.join(getFallbackUploadDir(), schema)];
  if (schema === 'public') dirs.push(getUploadDir(), getFallbackUploadDir());
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!isSafeUploadFilename(name) || found.has(name)) continue;
      const full = path.join(dir, name);
      try {
        if ((await fs.stat(full)).isFile()) found.set(name, full);
      } catch {
        // 文件在扫描期间被删除，跳过
      }
    }
  }
  return found;
}

async function linkOrCopy(src: string, dst: string): Promise<void> {
  try {
    await fs.access(dst);
    return;
  } catch {
    // 目标不存在，继续
  }
  try {
    await fs.link(src, dst);
  } catch {
    await fs.copyFile(src, dst);
  }
}

// ---------- 加密文件 ----------
function backupKey(): Buffer {
  return deriveSubKey('tenant-backup-v1');
}

function decryptBackupBuffer(buf: Buffer): string {
  if (buf.length < MAGIC.length + 12 + 16 || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('备份文件格式不正确');
  }
  const iv = buf.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = buf.subarray(buf.length - 16);
  const body = buf.subarray(MAGIC.length + 12, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', backupKey(), iv);
  decipher.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error('备份文件校验失败：文件已损坏，或当前加密密钥与备份时不一致');
  }
  // v2.2.73：限制解压输出上限（512 MiB），防止恶意/损坏高压缩比载荷耗尽内存
  const MAX_BACKUP_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
  try {
    return gunzipSync(plain, { maxOutputLength: MAX_BACKUP_UNCOMPRESSED_BYTES }).toString('utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('备份文件解压后超出 512 MiB 安全上限，已中止恢复');
    }
    throw err;
  }
}

export interface BackupMeta {
  format: 'jh-erp-tenant-backup';
  version: 1;
  schemaName: string;
  accountCode: string;
  shopName: string;
  createdAt: string;
  tables: Array<{ name: string; rows: number; columns: string[] }>;
  attachments: string[];
}

// ---------- 备份 ----------
export interface TenantRef {
  id: string | null;
  schemaName: string;
  accountCode: string;
  shopName: string;
}

export async function createTenantBackup(
  tenant: TenantRef,
  opts: { kind: TenantBackupKind; createdBy: string; note?: string },
) {
  assertSchema(tenant.schemaName);
  return withTenantBackupLock(tenant.schemaName, () => createTenantBackupUnlocked(tenant, opts));
}

async function createTenantBackupUnlocked(
  tenant: TenantRef,
  opts: { kind: TenantBackupKind; createdBy: string; note?: string },
) {
  const schema = tenant.schemaName;
  const dir = schemaDir(schema);
  await fs.mkdir(attachmentStoreDir(schema), { recursive: true, mode: 0o700 });

  const id = crypto.randomBytes(12).toString('hex');
  const fileName = `${Date.now().toString(36)}${id}.jhbak`;
  const finalPath = backupFilePath(schema, fileName);
  const tmpPath = `${finalPath}.tmp`;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKey(), iv);
  const gzip = createGzip({ level: 6 });
  await fs.writeFile(tmpPath, Buffer.concat([MAGIC, iv]), { mode: 0o600 });
  const out = createWriteStream(tmpPath, { flags: 'a' });
  const done = pipeline(gzip, cipher, out);
  done.catch(() => undefined);

  const write = (text: string) =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        gzip.off('drain', onDrain);
        gzip.off('error', onError);
        gzip.off('close', onClose);
      };
      const onDrain = () => {
        if (!settled) { settled = true; cleanup(); resolve(); }
      };
      const onError = (err: Error) => {
        if (!settled) { settled = true; cleanup(); reject(err); }
      };
      const onClose = () => {
        if (!settled) { settled = true; cleanup(); reject(new Error('备份写入流异常关闭')); }
      };
      const ok = gzip.write(text, (err) => { if (err) onError(err); });
      if (ok) {
        if (!settled) { settled = true; resolve(); }
        return;
      }
      gzip.once('drain', onDrain);
      gzip.once('error', onError);
      gzip.once('close', onClose);
    });

  const attachmentsMap = await listTenantAttachments(schema);
  const attachments = [...attachmentsMap.keys()].sort();
  const counts: Record<string, number> = {};
  let rowCount = 0;

  try {
    // v2.1.56：账套数据只能经该数据库内按 schema 派生的独立 LOGIN 连接池读取；运行账号本身无权访问账套 schema。
    await getPrismaForSchema(schema).$transaction(
      async (tx) => {
        const tables = (await listTables(tx, schema)).filter((t) => !TENANT_BACKUP_EXCLUDED_TABLES.has(t));
        const tableMeta: BackupMeta['tables'] = [];
        for (const t of tables) {
          const [{ n }] = await tx.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${qi(schema)}.${qi(t)}`);
          tableMeta.push({ name: t, rows: n, columns: await listColumns(tx, schema, t) });
          counts[t] = n;
          rowCount += n;
        }
        const meta: BackupMeta = {
          format: 'jh-erp-tenant-backup',
          version: 1,
          schemaName: schema,
          accountCode: tenant.accountCode,
          shopName: tenant.shopName,
          createdAt: new Date().toISOString(),
          tables: tableMeta,
          attachments,
        };
        await write(`M\t${JSON.stringify(meta)}\n`);
        for (const t of tableMeta) {
          let lastCtid: string | null = null;
          while (true) {
            const queryParams: string[] = lastCtid === null ? [] : [lastCtid];
            const pageRows: Array<{ j: string; last_ctid: string | null; cnt: number }> = await tx.$queryRawUnsafe(
              lastCtid === null
                ? `WITH page AS (
                     SELECT ctid, to_jsonb(t) AS row_json
                       FROM ${qi(schema)}.${qi(t.name)} t
                      ORDER BY ctid
                      LIMIT ${PAGE_SIZE}
                   )
                   SELECT coalesce(jsonb_agg(row_json ORDER BY ctid), '[]'::jsonb)::text AS j,
                          (SELECT ctid::text FROM page ORDER BY ctid DESC LIMIT 1) AS last_ctid,
                          count(*)::int AS cnt
                     FROM page`
                : `WITH page AS (
                     SELECT ctid, to_jsonb(t) AS row_json
                       FROM ${qi(schema)}.${qi(t.name)} t
                      WHERE ctid > $1::tid
                      ORDER BY ctid
                      LIMIT ${PAGE_SIZE}
                   )
                   SELECT coalesce(jsonb_agg(row_json ORDER BY ctid), '[]'::jsonb)::text AS j,
                          (SELECT ctid::text FROM page ORDER BY ctid DESC LIMIT 1) AS last_ctid,
                          count(*)::int AS cnt
                     FROM page`,
              ...queryParams,
            );
            const row = pageRows[0];
            if (!row || !row.cnt || !row.last_ctid) break;
            await write(`D\t${t.name}\t${row.j}\n`);
            if (row.cnt < PAGE_SIZE) break;
            lastCtid = row.last_ctid;
          }
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: TX_TIMEOUT_MS, maxWait: 60_000 },
    );
    gzip.end();
    await done;
    await fs.appendFile(tmpPath, cipher.getAuthTag());

    for (const name of attachments) {
      await linkOrCopy(attachmentsMap.get(name)!, path.join(attachmentStoreDir(schema), name));
    }
    await fs.writeFile(manifestPath(schema, fileName), JSON.stringify(attachments), { mode: 0o600 });
    await fs.rename(tmpPath, finalPath);
  } catch (err) {
    gzip.destroy();
    await done.catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    await fs.unlink(manifestPath(schema, fileName)).catch(() => undefined);
    throw err;
  }

  const stat = await fs.stat(finalPath);
  void dir;
  return publicPrisma.tenantBackup.create({
    data: {
      tenantId: tenant.id,
      schemaName: schema,
      accountCode: tenant.accountCode,
      shopName: tenant.shopName,
      kind: opts.kind,
      fileName,
      sizeBytes: BigInt(stat.size),
      rowCount,
      attachmentCount: attachments.length,
      summary: {
        products: counts.products || 0,
        customers: counts.customers || 0,
        suppliers: counts.suppliers || 0,
        salesOrders: counts.sales_orders || 0,
        purchaseOrders: counts.purchase_orders || 0,
        users: counts.users || 0,
      },
      note: (opts.note || '').slice(0, 200),
      createdBy: opts.createdBy,
    },
  });
}

/** 业务侧危险操作前调用（已持锁版本）：供调用方把保护性备份与后续删表重建合并到同一租户备份锁临界区 */
export async function createProtectiveBackupForSchemaUnlocked(schema: string, kind: TenantBackupKind, createdBy: string, note = '') {
  const tenant = await publicPrisma.tenant.findFirst({ where: { schemaName: schema } });
  return createTenantBackupUnlocked(
    {
      id: tenant?.id ?? null,
      schemaName: schema,
      accountCode: tenant?.accountCode ?? schema,
      shopName: tenant?.shopName ?? '',
    },
    { kind, createdBy, note },
  );
}

/** 业务侧危险操作前调用：按 schema 找到账套登记信息并做一份保护性备份 */
export async function createProtectiveBackupForSchema(schema: string, kind: TenantBackupKind, createdBy: string, note = '') {
  return withTenantBackupLock(schema, () => createProtectiveBackupForSchemaUnlocked(schema, kind, createdBy, note));
}

// ---------- 删除与轮换 ----------
async function garbageCollectAttachments(schema: string): Promise<void> {
  const remaining = await publicPrisma.tenantBackup.findMany({ where: { schemaName: schema }, select: { fileName: true } });
  const keep = new Set<string>();
  for (const b of remaining) {
    try {
      const names = JSON.parse(await fs.readFile(manifestPath(schema, b.fileName), 'utf8')) as string[];
      names.forEach((n) => keep.add(n));
    } catch {
      // 清单缺失时保守处理：不删除任何附件
      return;
    }
  }
  let files: string[] = [];
  try {
    files = await fs.readdir(attachmentStoreDir(schema));
  } catch {
    return;
  }
  for (const f of files) {
    if (!keep.has(f) && isSafeUploadFilename(f)) await fs.unlink(path.join(attachmentStoreDir(schema), f)).catch(() => undefined);
  }
}

export async function deleteTenantBackup(id: string): Promise<{ schemaName: string; fileName: string } | null> {
  const backup = await publicPrisma.tenantBackup.findUnique({ where: { id } });
  if (!backup) return null;
  return withTenantBackupLock(backup.schemaName, async () => {
    // v2.1.96：锁内改用 deleteMany 并看 count。旧代码 `delete({ where: { id } })` 在另一实例/另一个请求
    // 刚删过同一行时抛 P2025，整个操作变成 500；而 rotateAutoBackups 又把「抛错」和「删成功」都算进
    // 返回值，日志上的「已轮换 N 份」与实际不符。
    const removed = await publicPrisma.tenantBackup.deleteMany({ where: { id } });
    if (removed.count === 0) return null;
    await fs.unlink(backupFilePath(backup.schemaName, backup.fileName)).catch(() => undefined);
    await fs.unlink(manifestPath(backup.schemaName, backup.fileName)).catch(() => undefined);
    await garbageCollectAttachments(backup.schemaName);
    return { schemaName: backup.schemaName, fileName: backup.fileName };
  });
}

/** 定时备份超过保留份数时，从最早的开始删除（只处理 AUTO） */
export async function rotateAutoBackups(schema: string, keepCount: number): Promise<number> {
  const autos = await publicPrisma.tenantBackup.findMany({
    where: { schemaName: schema, kind: 'AUTO' },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  const extra = autos.slice(Math.max(1, keepCount));
  // v2.1.96：只统计真的删掉的（锁内被别的请求先删时 deleteTenantBackup 返回 null），
  // 旧写法把 null 也计入，日志与实际删除数对不上。
  let removed = 0;
  for (const b of extra) {
    if (await deleteTenantBackup(b.id)) removed += 1;
  }
  return removed;
}

// ---------- 恢复 ----------
export async function readBackupContent(schema: string, fileName: string): Promise<{ meta: BackupMeta; chunks: Map<string, string[]> }> {
  const text = decryptBackupBuffer(await fs.readFile(backupFilePath(schema, fileName)));
  const lines = text.split('\n');
  let meta: BackupMeta | null = null;
  const chunks = new Map<string, string[]>();
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('M\t')) {
      try {
        meta = JSON.parse(line.slice(2)) as BackupMeta;
      } catch {
        throw new Error('备份文件元数据格式损坏');
      }
      continue;
    }
    if (line.startsWith('D\t')) {
      const sep = line.indexOf('\t', 2);
      if (sep < 0) throw new Error('备份文件数据行格式损坏');
      const table = line.slice(2, sep);
      const json = line.slice(sep + 1);
      if (!chunks.has(table)) chunks.set(table, []);
      chunks.get(table)!.push(json);
    }
  }
  if (!meta || meta.format !== 'jh-erp-tenant-backup' || meta.version !== 1) throw new Error('备份文件内容不完整或版本不受支持');
  return { meta, chunks };
}

function mergeJsonArrays(chunks: string[]): string {
  const parts = chunks.map((c) => c.trim().slice(1, -1).trim()).filter(Boolean);
  return `[${parts.join(',')}]`;
}

export async function restoreTenantBackup(opts: {
  backupId: string;
  target: TenantRef;
  createdBy: string;
}): Promise<{ preRestoreBackupId: string; rowCount: number; attachmentsRestored: number }> {
  const targetSchema = opts.target.schemaName;
  assertSchema(targetSchema);

  // v2.1.94：锁外只读 schemaName，用来算「要锁哪几张账套」（旧代码在这里就把整条备份记录与 .jhbak 文件都读了）。
  // TOCTOU：从这次读到取到锁之间，deleteTenantBackup 或定时备份轮转可能已经把记录与文件删了，
  // 旧代码会拿一条已经不存在的备份去覆盖目标库，或读到被并发删除写了一半的文件。
  const source = await publicPrisma.tenantBackup.findUnique({ where: { id: opts.backupId }, select: { schemaName: true } });
  if (!source) throw new Error('备份不存在');

  // v2.1.94：跨账套恢复同时持「源账套 + 目标账套」的锁（内部按账套名字典序取，不会与反向恢复互相死锁）。
  // 只锁目标账套时，这期间对源账套删备份/定时备份的 `garbageCollectAttachments` 会把下面正要拷的
  // 附件删掉；同账套恢复就是一个锁，行为不变。
  const lockSchemas = source.schemaName === targetSchema ? [targetSchema] : [targetSchema, source.schemaName];
  return withTenantBackupLocks(lockSchemas, async () => {
    // 锁内重读：记录还在不在、文件还能不能完整解密，都以锁内的状态为准；不在就直接报错，不再往下走清库。
    const backup = await publicPrisma.tenantBackup.findUnique({ where: { id: opts.backupId } });
    if (!backup) throw new Error('备份不存在或已被删除');
    if (backup.schemaName !== source.schemaName) throw new Error('备份所属账套已变化，请刷新后重试');

    // 先完整解密校验，避免对一个坏文件开始覆盖数据
    const { meta, chunks } = await readBackupContent(backup.schemaName, backup.fileName);

    const pre = await createTenantBackupUnlocked(opts.target, {
      kind: 'PRE_RESTORE',
      createdBy: opts.createdBy,
      note: `恢复「${backup.accountCode} ${formatBackupTime(backup.createdAt)}」的备份之前的数据`,
    });

    let rowCount = 0;
    // v2.1.56：恢复写入同样只经目标数据库与 schema 派生的账套 LOGIN 连接池。
    await getPrismaForSchema(targetSchema).$transaction(
      async (tx) => {
        // v2.1.97：步骤 4 要判断 device_sessions 在不在，但它是被排除的全量表——
        // 只看过滤后的 `current` 永远拿不到它，所以原始表列表单独留一份。
        const allTables = await listTables(tx, targetSchema);
        const current = allTables.filter((t) => !TENANT_BACKUP_EXCLUDED_TABLES.has(t));
        const fks = await listForeignKeys(tx, targetSchema);
        const order = topoSortTables(current, fks);
        const upsert = computeUpsertTables(current, fks);
        const backupTables = new Map(meta.tables.map((t) => [t.name, t]));

        // 1) 普通表：子表在前整表清空
        for (const t of [...order].reverse()) {
          if (upsert.has(t)) continue;
          await tx.$executeRawUnsafe(`DELETE FROM ${qi(targetSchema)}.${qi(t)}`);
        }
        // 2) 被审计日志引用的表（员工、角色）：删除备份里没有的行，保留其余行的主键以免审计记录断链
        for (const t of [...order].reverse()) {
          if (!upsert.has(t)) continue;
          const pk = await listPrimaryKey(tx, targetSchema, t);
          const rows = backupTables.has(t) ? mergeJsonArrays(chunks.get(t) || []) : '[]';
          if (!pk.length) {
            await tx.$executeRawUnsafe(`DELETE FROM ${qi(targetSchema)}.${qi(t)}`);
            continue;
          }
          const cond = pk.map((c) => `b.${qi(c)} = x.${qi(c)}`).join(' AND ');
          await tx.$executeRawUnsafe(
            `DELETE FROM ${qi(targetSchema)}.${qi(t)} x WHERE NOT EXISTS (
               SELECT 1 FROM jsonb_populate_recordset(NULL::${qi(targetSchema)}.${qi(t)}, $1::jsonb) b WHERE ${cond})`,
            rows,
          );
        }
        // 3) 父表在前写回备份数据（只写两边都有的列；新版本新增的列取默认值）
        for (const t of order) {
          const info = backupTables.get(t);
          const parts = chunks.get(t) || [];
          if (!info || !parts.length) continue;
          const currentCols = new Set(await listColumns(tx, targetSchema, t));
          const cols = info.columns.filter((c) => currentCols.has(c));
          if (!cols.length) continue;
          const colSql = cols.map(qi).join(', ');
          let conflict = '';
          if (upsert.has(t)) {
            const pk = await listPrimaryKey(tx, targetSchema, t);
            const updates = cols.filter((c) => !pk.includes(c)).map((c) => `${qi(c)} = EXCLUDED.${qi(c)}`);
            conflict = pk.length
              ? ` ON CONFLICT (${pk.map(qi).join(', ')}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`
              : '';
          }
          for (const json of parts) {
            rowCount += await tx.$executeRawUnsafe(
              `INSERT INTO ${qi(targetSchema)}.${qi(t)} (${colSql})
               SELECT ${colSql} FROM jsonb_populate_recordset(NULL::${qi(targetSchema)}.${qi(t)}, $1::jsonb)${conflict}`,
              json,
            );
          }
        }
        // 4) 恢复后所有员工必须重新登录
        if (current.includes('users')) {
          const userCols = await listColumns(tx, targetSchema, 'users');
          if (userCols.includes('session_version')) {
            await tx.$executeRawUnsafe(`UPDATE ${qi(targetSchema)}."users" SET "session_version" = "session_version" + 1`);
          }
        }
        // v2.1.97：设备会话不在备份里（见 TENANT_BACKUP_EXCLUDED_TABLES），恢复只做「全部撤销」。
        // 判存在性用未过滤的 allTables：device_sessions 本身就在排除名单里。
        if (allTables.includes('device_sessions')) {
          const deviceCols = await listColumns(tx, targetSchema, 'device_sessions');
          if (deviceCols.includes('revoked_at')) {
            await tx.$executeRawUnsafe(
              `UPDATE ${qi(targetSchema)}."device_sessions" SET "revoked_at" = NOW() WHERE "revoked_at" IS NULL`,
            );
          }
        }
      },
      { timeout: TX_TIMEOUT_MS, maxWait: 60_000 },
    );

    // 恢复到另一个账套时，账套登录标识以目标账套为准
    if (backup.schemaName !== targetSchema) {
      const target = await publicPrisma.tenant.findFirst({ where: { schemaName: targetSchema } });
      if (target) {
        await getPrismaForSchema(targetSchema)
          .systemSetting.updateMany({ data: { orgAccount: target.accountCode, orgEmail: target.email || '' } })
          .catch(() => undefined);
      }
    }

    // 附件：把备份引用的文件放回目标账套的附件目录（已存在的不覆盖）
    let attachmentsRestored = 0;
    const uploadDir = path.join(getUploadDir(), targetSchema);
    await fs.mkdir(uploadDir, { recursive: true });
    for (const name of meta.attachments) {
      if (!isSafeUploadFilename(name)) continue;
      const src = path.join(attachmentStoreDir(backup.schemaName), name);
      const dst = path.join(uploadDir, name);
      try {
        await fs.access(dst);
        continue;
      } catch {
        // 不存在才复制
      }
      try {
        await fs.copyFile(src, dst);
        attachmentsRestored += 1;
      } catch (err) {
        console.warn(`[ERP][TENANT-BACKUP] 附件 ${name} 未能恢复：${err instanceof Error ? err.message : err}`);
      }
    }
    invalidateSearchCache(targetSchema);
    // 备份恢复是整表覆盖：内存里的单据解密索引（备注/快递单号/规格/货号/条码/行备注）
    // 已经与恢复后的数据完全不一致，必须整体丢弃，下一次查询重新全量加载。
    invalidateOrderSearchCache(targetSchema);
    return { preRestoreBackupId: pre.id, rowCount, attachmentsRestored };
  });
}

// ---------- 定时任务 ----------
export function isBackupDue(policy: { enabled: boolean; intervalHours: number; lastRunAt: Date | null }, now = new Date()): boolean {
  if (!policy.enabled) return false;
  if (!policy.lastRunAt) return true;
  return now.getTime() - policy.lastRunAt.getTime() >= policy.intervalHours * 3600_000;
}

const RETRY_AFTER_FAILURE_MS = 30 * 60 * 1000;

export async function runDueTenantBackups(now = new Date()): Promise<number> {
  const policies = await publicPrisma.tenantBackupPolicy.findMany({ where: { enabled: true } });
  let ran = 0;
  for (const policy of policies) {
    if (!isBackupDue(policy, now)) continue;
    const tenant = await publicPrisma.tenant.findUnique({ where: { id: policy.tenantId } });
    if (!tenant || !tenant.isActive) continue;
    // v2.1.93：先取该账套的跨进程锁（拿不到说明另一个实例/另一次备份正在做，直接跳过），
    // 拿到锁之后**重查**「是否仍然到期」：另一个实例可能刚备份完并推进了 lastRunAt，
    // 按锁前快照继续会重复备份、重复轮换，还会把 lastRunAt 写成两份不同的时间。
    const backup = await tryWithTenantBackupLock(tenant.schemaName, async () => {
      const fresh = await publicPrisma.tenantBackupPolicy.findUnique({ where: { tenantId: tenant.id } });
      if (!fresh || !isBackupDue(fresh, now)) return null;
      try {
        const created = await createTenantBackupUnlocked(
          { id: tenant.id, schemaName: tenant.schemaName, accountCode: tenant.accountCode, shopName: tenant.shopName },
          { kind: 'AUTO', createdBy: 'system' },
        );
        await publicPrisma.tenantBackupPolicy.update({ where: { tenantId: tenant.id }, data: { lastRunAt: new Date(), lastError: null } });
        return { created, keepCount: fresh.keepCount };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[ERP][TENANT-BACKUP] 账套 ${tenant.accountCode} 定时备份失败：${message}`);
        // 失败后 30 分钟再试，不等一整个周期
        const retryAt = new Date(Date.now() - fresh.intervalHours * 3600_000 + RETRY_AFTER_FAILURE_MS);
        await publicPrisma.tenantBackupPolicy
          .update({ where: { tenantId: tenant.id }, data: { lastRunAt: retryAt, lastError: message.slice(0, 300) } })
          .catch(() => undefined);
        return null;
      }
    });
    if (!backup) continue;
    // 轮换放在锁外：删除单份备份会各自取该账套的锁，嵌套取锁会卡住进程内队列。
    // v2.1.96：轮换失败不能拖垮「这一轮所有账套的备份」——旧代码没有 try/catch，一个账套的删除抛错
    // （锁被占满、磁盘只读…）就直接冲出 for 循环，后面的账套这一轮备份也不做了，`ran` 还少记。
    try {
      const rotated = await rotateAutoBackups(tenant.schemaName, backup.keepCount);
      if (rotated > 0) console.log(`[ERP][TENANT-BACKUP] 账套 ${tenant.accountCode} 轮换删除 ${rotated} 份定时备份`);
    } catch (err) {
      console.error(`[ERP][TENANT-BACKUP] 账套 ${tenant.accountCode} 定时备份轮换失败：${err instanceof Error ? err.message : String(err)}`);
    }
    ran += 1;
  }
  return ran;
}

const SCHEDULER_KEY = Symbol.for('jh-erp.tenant-backup-scheduler');

export function startTenantBackupScheduler(): void {
  if ((process.env.TENANT_BACKUP_SCHEDULER || '').toLowerCase() === 'off') return;
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[SCHEDULER_KEY]) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runDueTenantBackups();
    } catch (err) {
      console.error('[ERP][TENANT-BACKUP] 定时检查失败：', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  const intervalMs = Math.max(30_000, Number(process.env.TENANT_BACKUP_CHECK_INTERVAL_MS) || 5 * 60_000);
  const first = setTimeout(tick, Math.min(60_000, intervalMs));
  const timer = setInterval(tick, intervalMs);
  first.unref?.();
  timer.unref?.();
  g[SCHEDULER_KEY] = timer;
  console.info(`[ERP][TENANT-BACKUP] 账套定时备份已启动，每 ${Math.round(intervalMs / 1000)} 秒检查一次，备份目录 ${getTenantBackupRoot()}`);
}
