import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Client } from 'pg';

export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
export const MAX_FILES_PER_ENTITY = 5;
/** v2.2.78（L8）：单账套附件总容量配额（MB，可通过 TENANT_UPLOAD_QUOTA_MB 调整，默认 2048MB）。 */
export const DEFAULT_TENANT_UPLOAD_QUOTA_MB = 2048;

/** v2.2.78（L8）：上传接口可选声明的基础实体/用途白名单（未传时保持兼容）。 */
export const ALLOWED_UPLOAD_ENTITIES = [
  'product', 'variant', 'print-template', 'setting', 'sales-order', 'purchase-order', 'fund-flow', 'other',
] as const;

export class UploadQuotaExceededError extends Error {}

/** 第三轮审查 A-03：附件目录/文件状态无法读取时 fail-closed（拒传），不再按 0 用量放行。 */
export class UploadStorageReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadStorageReadError';
  }
}

/** 第三轮审查 A-03：跨进程配额锁不可用时拒传（fail-closed）。 */
export class UploadQuotaLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadQuotaLockError';
  }
}

export function getTenantUploadQuotaBytes(): number {
  const raw = process.env.TENANT_UPLOAD_QUOTA_MB;
  const parsed = raw != null && raw.trim() !== '' ? Number(raw) : NaN;
  const quotaMb = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TENANT_UPLOAD_QUOTA_MB;
  return Math.floor(quotaMb * 1024 * 1024);
}

function storageReadError(err: unknown, dir: string, phase: string): UploadStorageReadError {
  const code = (err as NodeJS.ErrnoException)?.code || 'ERROR';
  console.error(`[ERP][UPLOAD] ${phase}失败（${code}）：${dir}，已按 fail-closed 拒传`);
  return new UploadStorageReadError(`附件存储目录无法读取（${code}），已拒传上传以保护容量配额，请联系管理员检查附件目录权限`);
}

async function directoryFileBytes(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    // 只有目录不存在（尚未有任何上传）才是 0；权限、IO 等错误必须 fail-closed，
    // 否则扫描失败会把已用量当成 0，配额检查形同虚设。
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw storageReadError(err, dir, '读取附件目录');
  }
  for (const entry of entries) {
    if (entry.name === '.upload-auth') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directoryFileBytes(full);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      total += (await fs.stat(full)).size;
    } catch (err) {
      // 并发删除导致的 ENOENT 可以忽略；其余 stat 异常同样 fail-closed。
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw storageReadError(err, full, '读取附件文件状态');
    }
  }
  return total;
}

/** 统计某账套（schema）当前已占用的附件字节数（不含 .upload-auth 元数据）。 */
export async function getTenantUploadUsageBytes(schema: string): Promise<number> {
  const tenant = safeSchema(schema);
  const primary = await directoryFileBytes(path.join(getUploadDir(), tenant));
  const fallback = await directoryFileBytes(path.join(getFallbackUploadDir(), tenant));
  return primary + fallback;
}

/** v2.2.78（L8）：上传前校验账套附件总容量配额，超限抛 UploadQuotaExceededError。
 * v2.2.78（P4）：可选传入已扫描的预检查用量 precomputedUsageBytes，避免同一请求重复全目录扫描。 */
export async function assertTenantUploadQuota(schema: string, additionalBytes: number, precomputedUsageBytes?: number): Promise<void> {
  if (!Number.isFinite(additionalBytes) || additionalBytes <= 0) return;
  const quotaBytes = getTenantUploadQuotaBytes();
  const usedBytes = precomputedUsageBytes !== undefined && Number.isFinite(precomputedUsageBytes) && precomputedUsageBytes >= 0
    ? precomputedUsageBytes
    : await getTenantUploadUsageBytes(schema);
  if (usedBytes + additionalBytes > quotaBytes) {
    const quotaMb = Math.max(1, Math.round(quotaBytes / (1024 * 1024)));
    const usedMb = (usedBytes / (1024 * 1024)).toFixed(1);
    const needMb = (additionalBytes / (1024 * 1024)).toFixed(1);
    throw new UploadQuotaExceededError(
      `账套附件总容量已超出配额（限额 ${quotaMb} MB，已用 ${usedMb} MB，本次需 ${needMb} MB）；请清理历史附件，或在 .env 中调大 TENANT_UPLOAD_QUOTA_MB 后重新部署 app`
    );
  }
}

export function getUploadDir(): string {
  return process.env.UPLOAD_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), 'uploads');
}

export function getFallbackUploadDir(): string {
  return path.join(os.tmpdir(), 'jh-erp-uploads');
}

function safeSchema(schema: string): string {
  if (typeof schema !== 'string' || !/^(public|jh_t_[a-z0-9_]{3,40})$/.test(schema)) {
    throw new Error('JH-ERP: 拒绝使用缺失或非法的上传账套 schema');
  }
  return schema;
}

/**
 * 第三轮审查 A-03：租户附件配额「扫描已用量 → 配额校验 → 写盘」必须原子化，否则两个并发上传
 * 各自扫到旧用量后会一起通过校验，双双落盘后总量突破配额（TOCTOU）。
 *
 * 两层互斥：
 *   1. 进程内按账套排队（挂在 globalThis，避免 Next.js 按路由拆 chunk 后各持一份 Map）；
 *   2. 配置了 DATABASE_URL 时再用独立连接的会话级咨询锁 `pg_advisory_lock(hashtext('jh-erp:upload-quota:<schema>'))`
 *      跨进程串行。锁只在扫描 + 写盘这段短窗口内持有（专用连接，不占 Prisma 连接池），
 *      连接断开时 PostgreSQL 自动释放锁；无 DATABASE_URL（如本地纯单测）只走进程内队列。
 */
const UPLOAD_QUOTA_LOCK_PREFIX = 'jh-erp:upload-quota:';
const UPLOAD_QUOTA_LOCK_WAIT_TIMEOUT_MS = 30_000;

const uploadQuotaLockGlobal = globalThis as unknown as {
  __jhErpUploadQuotaQueue?: Map<string, Promise<void>>;
};

function uploadQuotaQueues(): Map<string, Promise<void>> {
  return (uploadQuotaLockGlobal.__jhErpUploadQuotaQueue ??= new Map());
}

async function acquireInProcessUploadQuotaMutex(tenant: string): Promise<() => void> {
  const queues = uploadQuotaQueues();
  const previous = queues.get(tenant) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const tail = previous.catch(() => undefined).then(() => gate);
  queues.set(tenant, tail);
  await previous.catch(() => undefined);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    void tail.then(() => {
      if (queues.get(tenant) === tail) queues.delete(tenant);
    });
  };
}

function uploadQuotaLockConnectionString(): string | null {
  const raw = process.env.DATABASE_URL;
  if (!raw || !raw.trim()) return null;
  try {
    const url = new URL(raw);
    for (const key of ['schema', 'connection_limit', 'pool_timeout', 'connect_timeout', 'pgbouncer', 'statement_cache_size']) {
      url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return raw;
  }
}

async function acquireDbUploadQuotaLock(tenant: string): Promise<(() => Promise<void>) | null> {
  const connectionString = uploadQuotaLockConnectionString();
  if (!connectionString) return null;
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    statement_timeout: UPLOAD_QUOTA_LOCK_WAIT_TIMEOUT_MS,
    keepAlive: true,
  });
  const state = { lost: false };
  client.on('error', (error) => {
    state.lost = true;
    console.error(`[ERP][UPLOAD] 配额锁数据库连接异常（锁可能已释放）：${error instanceof Error ? error.message : String(error)}`);
  });
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    console.error(`[ERP][UPLOAD] 配额锁数据库连接失败：${error instanceof Error ? error.message : String(error)}`);
    throw new UploadQuotaLockError('附件上传配额协调服务暂时不可用，请稍后重试');
  }
  const key = `${UPLOAD_QUOTA_LOCK_PREFIX}${tenant}`;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
  } catch (error) {
    await client.end().catch(() => undefined);
    console.error(`[ERP][UPLOAD] 获取附件配额跨进程锁失败：${error instanceof Error ? error.message : String(error)}`);
    throw new UploadQuotaLockError('附件上传配额协调服务暂时不可用，请稍后重试');
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      if (!state.lost) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    } catch (error) {
      console.warn(`[ERP][UPLOAD] 释放附件配额跨进程锁失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await client.end().catch(() => undefined);
    }
  };
}

export interface TenantUploadQuotaLease {
  /** 释放租约（幂等）：先解数据库会话锁，再放行进程内队列的下一个请求。 */
  release: () => Promise<void>;
}

/** 获取某账套的上传配额租约：租约期内该账套的用量扫描、校验与写盘不会被其它上传插队。 */
export async function acquireTenantUploadQuotaLease(schema: string): Promise<TenantUploadQuotaLease> {
  const tenant = safeSchema(schema);
  const releaseMutex = await acquireInProcessUploadQuotaMutex(tenant);
  let releaseDb: (() => Promise<void>) | null = null;
  try {
    releaseDb = await acquireDbUploadQuotaLock(tenant);
  } catch (error) {
    releaseMutex();
    throw error instanceof UploadQuotaLockError ? error : new UploadQuotaLockError('附件上传配额协调服务暂时不可用，请稍后重试');
  }
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      try {
        await releaseDb?.();
      } finally {
        releaseMutex();
      }
    },
  };
}

export async function withTenantUploadQuotaLease<T>(schema: string, fn: () => Promise<T>): Promise<T> {
  const lease = await acquireTenantUploadQuotaLease(schema);
  try {
    return await fn();
  } finally {
    await lease.release();
  }
}

/**
 * 第四轮审查 A-06：附件上传在读取请求体（readFormDataWithLimit）之前的轻量级进程内并发槽位。
 *
 * 背景：单个上传请求体最大 5 × 10MB，慢速上传在 readFormDataWithLimit 缓冲请求体期间会持续占用内存。
 * 这里在缓冲前按「单用户 / 单账套 / 全局」三层上限占槽（挂在 globalThis，跨 Next.js 路由 chunk 共享），
 * 超限由路由直接返回 429；不提前占用 PostgreSQL 配额租约，避免慢速上传长时间占住 DB 连接。
 * 槽位带安全超时（TTL）自动清理防泄漏；release() 幂等，路由在 finally 中释放。
 * 第五轮审查 A-07：读请求体有明确硬超时（UPLOAD_BODY_READ_TIMEOUT_MS，默认 2 分钟，远小于槽位 TTL 5 分钟），
 * 读体完成后（进入配额租约/写盘阶段）路由调用 pin() 取消占位超时，与 A-01 的 pin() 同口径，
 * 活跃上传不会在 5 分钟后被 prune 提前回收槽位；仍由 finally 的 release() 显式幂等释放。
 */
export const UPLOAD_MAX_CONCURRENT_PER_USER = 3;
export const UPLOAD_MAX_CONCURRENT_PER_TENANT = 6;
export const UPLOAD_MAX_CONCURRENT_GLOBAL = 16;
export const UPLOAD_CONCURRENCY_SLOT_TTL_MS = 5 * 60 * 1000;
/** 上传请求体读取硬超时（默认 2 分钟，必须不晚于并发槽位 TTL），可用 UPLOAD_BODY_READ_TIMEOUT_MS 调短（用于测试/慢网络）。 */
export const UPLOAD_BODY_READ_TIMEOUT_MS = 2 * 60 * 1000;
/** 读取上传接口读体超时；环境变量覆盖值被钳制在 1ms–UPLOAD_CONCURRENCY_SLOT_TTL_MS，绝不大于槽位 TTL。 */
export function getUploadBodyReadTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.UPLOAD_BODY_READ_TIMEOUT_MS;
  const parsed = raw != null && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return UPLOAD_BODY_READ_TIMEOUT_MS;
  return Math.max(1, Math.min(UPLOAD_CONCURRENCY_SLOT_TTL_MS, Math.floor(parsed)));
}

interface UploadConcurrencySlot {
  tenantSchema: string;
  userId: string;
  /** 超过该时间戳即被 prune；pin() 后置为 Infinity，不再按 TTL 回收。 */
  expiresAtMs: number;
}

const UPLOAD_CONCURRENCY_STORE_KEY = Symbol.for('jh-erp.upload-concurrency-slots');

function uploadConcurrencySlots(): Map<string, UploadConcurrencySlot> {
  const holder = globalThis as typeof globalThis & { [UPLOAD_CONCURRENCY_STORE_KEY]?: Map<string, UploadConcurrencySlot> };
  if (!holder[UPLOAD_CONCURRENCY_STORE_KEY]) holder[UPLOAD_CONCURRENCY_STORE_KEY] = new Map();
  return holder[UPLOAD_CONCURRENCY_STORE_KEY];
}

function pruneUploadConcurrencySlots(slots: Map<string, UploadConcurrencySlot>, nowMs: number): void {
  for (const [token, slot] of slots) {
    if (nowMs >= slot.expiresAtMs) slots.delete(token);
  }
}

export type UploadConcurrencySlotResult =
  | { allowed: true; release: () => void; pin: () => void }
  | { allowed: false; scope: 'user' | 'tenant' | 'global'; error: string };

/** 申请一个上传并发槽位：按用户（3）/ 账套（6）/ 全局（16）依次判定，超限返回中文错误提示。 */
export function acquireUploadConcurrencySlot(
  tenantSchema: string,
  userId: string,
  nowMs = Date.now(),
): UploadConcurrencySlotResult {
  const tenant = safeSchema(tenantSchema);
  const user = typeof userId === 'string' && userId ? userId : '<unknown>';
  const slots = uploadConcurrencySlots();
  pruneUploadConcurrencySlots(slots, nowMs);
  let userActive = 0;
  let tenantActive = 0;
  for (const slot of slots.values()) {
    if (slot.tenantSchema !== tenant) continue;
    tenantActive += 1;
    if (slot.userId === user) userActive += 1;
  }
  if (userActive >= UPLOAD_MAX_CONCURRENT_PER_USER) {
    return {
      allowed: false,
      scope: 'user',
      error: `当前账号同时进行的上传已达上限（最多 ${UPLOAD_MAX_CONCURRENT_PER_USER} 个），请等待上一个上传完成后再试`,
    };
  }
  if (tenantActive >= UPLOAD_MAX_CONCURRENT_PER_TENANT) {
    return {
      allowed: false,
      scope: 'tenant',
      error: `当前账套同时进行的上传过多（最多 ${UPLOAD_MAX_CONCURRENT_PER_TENANT} 个），请稍后再试`,
    };
  }
  if (slots.size >= UPLOAD_MAX_CONCURRENT_GLOBAL) {
    return {
      allowed: false,
      scope: 'global',
      error: '系统当前上传并发繁忙，请稍后再试',
    };
  }
  const token = crypto.randomUUID();
  const slot: UploadConcurrencySlot = { tenantSchema: tenant, userId: user, expiresAtMs: nowMs + UPLOAD_CONCURRENCY_SLOT_TTL_MS };
  slots.set(token, slot);
  let released = false;
  return {
    allowed: true,
    release: () => {
      if (released) return;
      released = true;
      slots.delete(token);
    },
    pin: () => {
      if (!released) slot.expiresAtMs = Number.POSITIVE_INFINITY;
    },
  };
}

/** 给测试用：清空上传并发槽位表。 */
export function resetUploadConcurrencySlotsForTests(): void {
  uploadConcurrencySlots().clear();
}
const UPLOAD_PREVIEW_TTL_MS = 12 * 60 * 60 * 1000;

export async function isRecentUploadOwner(filename: string, schema: string, userId: string): Promise<boolean> {
  if (!isSafeUploadFilename(filename)) return false;
  const tenant = safeSchema(schema);
  const metadataPaths = [
    path.join(getUploadDir(), tenant, '.upload-auth', `${filename}.json`),
    path.join(getFallbackUploadDir(), tenant, '.upload-auth', `${filename}.json`),
  ];
  for (const metadataPath of metadataPaths) {
    try {
      const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8')) as { userId?: unknown; uploadedAt?: unknown };
      const uploadedAt = typeof metadata.uploadedAt === 'number' ? metadata.uploadedAt : 0;
      const age = Date.now() - uploadedAt;
      if (metadata.userId === userId && age >= 0 && age <= UPLOAD_PREVIEW_TTL_MS) return true;
    } catch {
      // Missing or malformed metadata is a deny, not a broader fallback.
    }
  }
  return false;
}

export async function readUploadedFile(filename: string, schema: string): Promise<Buffer> {
  if (!isSafeUploadFilename(filename)) {
    throw new Error('非法文件名');
  }
  const tenant = safeSchema(schema);
  const candidates = [path.join(getUploadDir(), tenant, filename), path.join(getFallbackUploadDir(), tenant, filename), ...(tenant === 'public' ? [path.join(getUploadDir(), filename), path.join(getFallbackUploadDir(), filename)] : [])];
  for (const p of candidates) {
    try {
      return await fs.readFile(p);
    } catch {
      // try next
    }
  }
  throw new Error('文件不存在');
}

export interface DetectedFileType {
  ext: 'jpg' | 'png' | 'webp' | 'pdf';
  mime: string;
}

/**
 * 严格校验文件真实 Magic Bytes，不信任客户端 Content-Type 与扩展名
 */
export function detectMagicBytes(buffer: Buffer): DetectedFileType | null {
  if (buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  // WEBP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }

  // PDF: %PDF- (25 50 44 46 2D)
  if (
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return { ext: 'pdf', mime: 'application/pdf' };
  }

  return null;
}

export interface SavedUpload {
  filename: string;
  url: string;
  mime: string;
  size: number;
}

/**
 * v2.2.77 F-02：账套备份期间对上传目录的轻量 per-schema 协调守卫。
 *
 * 同一进程（包括 Next.js 不同路由 chunk）里：备份从扫描/哈希附件到把附件写入备份库期间持有守卫；
 * 孤儿清理入口看到守卫生效就跳过该账套（跨进程则由 product-image-orphan-cleanup 的
 * 备份咨询锁 `pg_try_advisory_xact_lock(hashtext('jh-erp:tenant-backup:<schema>'))` 协调）。
 * 状态挂在 globalThis 上，避免构建拆分 chunk 后各持一份 Map 互不可见。
 */
const uploadGuardGlobal = globalThis as unknown as {
  __jhErpUploadBackupGuards?: Map<string, number>;
};

function uploadBackupGuards(): Map<string, number> {
  return (uploadGuardGlobal.__jhErpUploadBackupGuards ??= new Map());
}

export function beginUploadBackupGuard(schema: string): () => void {
  const tenant = safeSchema(schema);
  const guards = uploadBackupGuards();
  guards.set(tenant, (guards.get(tenant) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (guards.get(tenant) ?? 1) - 1;
    if (next <= 0) guards.delete(tenant);
    else guards.set(tenant, next);
  };
}

export function isUploadBackupActive(schema: string): boolean {
  return (uploadBackupGuards().get(schema) ?? 0) > 0;
}

/** 删除本批次已落盘的上传文件及其 .upload-auth 元数据（F-03 批次回滚用）。 */
export async function removeSavedUpload(schema: string, filename: string): Promise<void> {
  if (!isSafeUploadFilename(filename)) return;
  const tenant = safeSchema(schema);
  const roots = [path.join(getUploadDir(), tenant), path.join(getFallbackUploadDir(), tenant)];
  if (tenant === 'public') roots.push(getUploadDir(), getFallbackUploadDir());
  for (const root of roots) {
    for (const target of [path.join(root, filename), path.join(root, '.upload-auth', `${filename}.json`)]) {
      try {
        await fs.unlink(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.error(`[ERP][UPLOAD] 回滚删除上传文件失败：${err instanceof Error ? err.message : err}`);
        }
      }
    }
  }
}

export async function saveValidatedUpload(buffer: Buffer, schema: string, uploadedBy?: string): Promise<SavedUpload> {
  if (buffer.length === 0) {
    throw new Error('上传文件不能为空');
  }
  if (buffer.length > MAX_FILE_SIZE) {
    throw new Error('单文件大小不能超过 10MB');
  }

  const detected = detectMagicBytes(buffer);
  if (!detected) {
    throw new Error('不支持的文件格式：仅允许真实 JPG、PNG、WEBP 或 PDF 文件');
  }

  const filename = `${crypto.randomUUID()}.${detected.ext}`;
  const tenant = safeSchema(schema);
  const primaryDir = path.join(getUploadDir(), tenant);
  let storageDir = primaryDir;
  try {
    await fs.mkdir(primaryDir, { recursive: true });
    await fs.writeFile(path.join(primaryDir, filename), buffer);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const allowTmpFallback = process.env.NODE_ENV !== 'production' || process.env.UPLOAD_ALLOW_TMP_FALLBACK === '1';
    if ((code === 'EACCES' || code === 'EPERM' || code === 'EROFS') && !allowTmpFallback) {
      // v1.51.2：生产环境不再静默写到容器临时目录（重建容器即丢失、也不在备份里），直接报出原因
      console.error(`[ERP][UPLOAD] 附件目录 ${primaryDir} 无写入权限（${code}）`);
      throw new Error("服务器附件目录没有写入权限，请管理员在宿主机执行 chown -R 1001:1001 ./uploads 后重试");
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      const fallbackDir = path.join(getFallbackUploadDir(), tenant);
      await fs.mkdir(fallbackDir, { recursive: true });
      await fs.writeFile(path.join(fallbackDir, filename), buffer);
      storageDir = fallbackDir;
    } else {
      throw err;
    }
  }

  if (uploadedBy) {
    const metadataDir = path.join(storageDir, '.upload-auth');
    try {
      await fs.mkdir(metadataDir, { recursive: true });
      await fs.writeFile(
        path.join(metadataDir, `${filename}.json`),
        JSON.stringify({ userId: uploadedBy, uploadedAt: Date.now() }),
        { mode: 0o600 }
      );
    } catch (err) {
      await fs.unlink(path.join(storageDir, filename)).catch(() => {});
      await fs.unlink(path.join(storageDir, '.upload-auth', `${filename}.json`)).catch(() => {});
      throw err;
    }
  }

  return {
    filename,
    url: `/api/uploads/${filename}`,
    mime: detected.mime,
    size: buffer.length,
  };
}

/**
 * v2.2.77 F-03：顺序保存整批上传文件；其中任一个校验或落盘失败时，
 * 先清理本批次此前已写入的文件与 `.upload-auth` 元数据，再把原始错误抛给调用方，
 * 不在磁盘上留下调用方拿不到文件名的孤儿文件。
 */
export interface SaveValidatedUploadBatchOptions {
  /** 路由在读取文件内容前已调用 getTenantUploadUsageBytes() 得到的用量；传入后本函数不再重复扫目录。 */
  precomputedUsageBytes?: number;
}

export async function saveValidatedUploadBatch(
  buffers: readonly Buffer[],
  schema: string,
  uploadedBy?: string,
  options?: SaveValidatedUploadBatchOptions,
): Promise<SavedUpload[]> {
  // v2.2.78（L8）：整批落盘前先校验租户附件总容量配额（默认 2048MB，TENANT_UPLOAD_QUOTA_MB 可调）
  // 第三轮审查 A-03：默认路径把「扫描已用量 → 配额校验 → 写盘 → 失败回滚」整段放在租户租约内，
  // 消除并发上传各自读到旧用量的 TOCTOU；写盘失败也不会把锁留到请求结束。
  const totalBytes = buffers.reduce((sum, buf) => sum + buf.length, 0);
  const writeBatch = async (): Promise<SavedUpload[]> => {
    const saved: SavedUpload[] = [];
    try {
      for (const buffer of buffers) {
        saved.push(await saveValidatedUpload(buffer, schema, uploadedBy));
      }
      return saved;
    } catch (err) {
      for (const item of saved) {
        await removeSavedUpload(schema, item.filename);
      }
      throw err;
    }
  };
  const precomputedUsageBytes = options?.precomputedUsageBytes;
  if (precomputedUsageBytes !== undefined && Number.isFinite(precomputedUsageBytes) && precomputedUsageBytes >= 0) {
    // v2.2.78（P4）：调用方（上传路由）已在 acquireTenantUploadQuotaLease 租约内扫描过用量，
    // 这里只做算术校验与写盘，不重复扫目录；未持租约的直接调用方请走下方默认原子路径。
    await assertTenantUploadQuota(schema, totalBytes, precomputedUsageBytes);
    return writeBatch();
  }
  return withTenantUploadQuotaLease(schema, async () => {
    const usedBytes = await getTenantUploadUsageBytes(schema);
    await assertTenantUploadQuota(schema, totalBytes, usedBytes);
    return writeBatch();
  });
}

export function isSafeUploadFilename(filename: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf)$/i.test(
    filename
  );
}
